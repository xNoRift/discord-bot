'use strict';

const { PermissionFlagsBits, EmbedBuilder, AuditLogEvent } = require('discord.js');
const client = require('../core/client');
const config = require('../../config/config');
const modBans = require('../database/models/modBans');
const moduleSettings = require('../database/models/moduleSettings');
const logService = require('./logService');
const logger = require('../utils/logger');
const i18n = require('../utils/i18n');
const { L } = require('../utils/i18n');
const { parseDuration, formatDuration } = require('../utils/time');

/**
 * Ban-System:
 *  - Bann (dauerhaft oder auf Zeit) mit Grund, Nachrichten-Löschung und DM an den Nutzer
 *  - Softban (bannen + sofort entbannen → löscht nur die Nachrichten)
 *  - Entbannen, Ban-Liste, Verlauf pro Nutzer
 *  - Zeitbanns werden vom Scheduler (sweep) automatisch aufgehoben – neustart-sicher, weil
 *    der Ablauf in der DB steht
 *  - Banns/Entbannungen direkt über Discord werden mitprotokolliert (guildBanAdd/Remove)
 */

const MAX_DELETE_SECONDS = 7 * 24 * 60 * 60; // Discord-Limit
const MAX_DURATION_MS = 3650 * 24 * 60 * 60 * 1000; // 10 Jahre
const ID_RE = /^\d{5,25}$/;

/** Eigene Aktionen merken, damit die Gateway-Events sie nicht als „extern“ doppelt erfassen. */
const pending = new Map(); // `${guildId}:${userId}` -> Zeitstempel
function markPending(guildId, userId) {
  const key = `${guildId}:${userId}`;
  pending.set(key, Date.now());
  setTimeout(() => pending.delete(key), 30_000).unref?.();
}
const isPending = (guildId, userId) => pending.has(`${guildId}:${userId}`);

const idList = (str) => String(str || '').split(',').map((x) => x.trim()).filter(Boolean);
const clampDelete = (s) => Math.max(0, Math.min(MAX_DELETE_SECONDS, Number.parseInt(s, 10) || 0));

function mod() {
  // spät laden (moderationService lädt banService ebenfalls)
  return require('./moderationService');
}

/** "7d", "12h", 0/""/"perm" → Millisekunden oder null (dauerhaft). Ungültig → Fehler. */
function resolveDuration(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return input > 0 ? Math.min(input, MAX_DURATION_MS) : null;
  const str = String(input).trim().toLowerCase();
  if (!str || ['0', 'perm', 'permanent', 'dauerhaft', 'never', 'nie', '-'].includes(str)) return null;
  const ms = parseDuration(str);
  if (!ms) throw new Error(L('Ungültige Dauer „{d}“. Beispiele: 30m, 12h, 7d, 2w – leer = dauerhaft.', 'Invalid duration “{d}”. Examples: 30m, 12h, 7d, 2w – empty = permanent.', { d: input }));
  if (ms < 60_000) throw new Error(L('Ein Zeitbann muss mindestens 1 Minute dauern.', 'A temporary ban must last at least 1 minute.'));
  return Math.min(ms, MAX_DURATION_MS);
}

const durationText = (ms) => (ms ? formatDuration(ms) : L('Dauerhaft', 'Permanent'));
const ts = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;

/** Darf `actor` (GuildMember) `target` (GuildMember) moderieren? (Rollen-Hierarchie) */
function assertActorAbove(actor, target) {
  if (!actor || !target) return;
  if (actor.id === actor.guild.ownerId) return;
  if (target.id === actor.id) throw new Error(L('Du kannst dich nicht selbst bannen.', 'You cannot ban yourself.'));
  if (target.roles.highest.comparePositionTo(actor.roles.highest) >= 0) {
    throw new Error(L('Die höchste Rolle des Mitglieds steht über (oder gleich) deiner eigenen.', 'The member\'s highest role is above (or equal to) your own.'));
  }
}

async function me(guild) {
  return guild.members.me ?? guild.members.fetchMe();
}

async function sendBanDm(guild, user, { reason, durationMs, soft, cfg }) {
  const embed = new EmbedBuilder()
    .setColor(config.branding.danger)
    .setTitle(soft
      ? L('👢 Du wurdest von {guild} entfernt', '👢 You have been removed from {guild}', { guild: guild.name })
      : L('🔨 Du wurdest von {guild} gebannt', '🔨 You have been banned from {guild}', { guild: guild.name }))
    .addFields({ name: L('Grund', 'Reason'), value: reason.slice(0, 1024) })
    .setTimestamp();
  if (!soft) {
    embed.addFields({
      name: L('Dauer', 'Duration'),
      value: durationMs
        ? `${durationText(durationMs)} – ${L('endet', 'ends')} ${ts(Date.now() + durationMs, 'R')}`
        : L('Dauerhaft', 'Permanent'),
    });
    if (cfg.banAppealText) embed.addFields({ name: L('Entbannungsantrag', 'Ban appeal'), value: cfg.banAppealText.slice(0, 1024) });
  } else {
    embed.setDescription(L('Deine Nachrichten wurden gelöscht. Du kannst dem Server mit einer neuen Einladung wieder beitreten.', 'Your messages were deleted. You can rejoin the server with a new invite.'));
  }
  if (guild.iconURL()) embed.setThumbnail(guild.iconURL());
  return user.send({ embeds: [embed] }).then(() => true).catch(() => false);
}

async function log(guild, type, title, fields, targetId, color = config.branding.danger) {
  await logService.log({ guildId: guild.id, category: 'moderation', type, title, color, fields, targetId }).catch(() => null);
}

/**
 * Bannt einen Nutzer (auch wenn er nicht auf dem Server ist).
 * @param {import('discord.js').Guild} guild
 * @param {object} o
 * @param {string} o.userId
 * @param {string} [o.reason]
 * @param {string|number|null} [o.duration]  "7d" / Millisekunden / leer = dauerhaft
 * @param {number} [o.deleteSeconds]          Nachrichten der letzten X Sekunden löschen (Standard: Einstellung)
 * @param {{id?:string, tag?:string, member?:import('discord.js').GuildMember}} [o.actor]
 * @param {'command'|'dashboard'|'warnlimit'} [o.source]
 * @param {boolean} [o.soft]                  Softban: sofort wieder entbannen
 * @returns {Promise<{summary:string, ban:object|null, dmSent:boolean, updated:boolean}>}
 */
async function ban(guild, o) {
  const userId = String(o.userId || '');
  if (!ID_RE.test(userId)) throw new Error(L('Bitte eine gültige Discord-User-ID angeben.', 'Please provide a valid Discord user ID.'));
  const cfg = moduleSettings.get(guild.id, 'moderation');
  const actor = o.actor || {};
  const soft = Boolean(o.soft);
  const why = String(o.reason || '').trim().slice(0, 400);
  if (!why && cfg.banRequireReason && o.source !== 'warnlimit') {
    throw new Error(L('Für einen Bann muss ein Grund angegeben werden.', 'A reason is required for a ban.'));
  }
  const reason = why || L('Kein Grund angegeben', 'No reason given');
  const durationMs = soft ? null : resolveDuration(o.duration === undefined ? cfg.banDefaultDuration : o.duration);
  const deleteSeconds = clampDelete(o.deleteSeconds === undefined || o.deleteSeconds === null || o.deleteSeconds === ''
    ? (soft ? MAX_DELETE_SECONDS : cfg.banDeleteSeconds)
    : o.deleteSeconds);

  const bot = await me(guild);
  if (!bot.permissions.has(PermissionFlagsBits.BanMembers)) {
    throw new Error(L('Dem Bot fehlt die Berechtigung „{perm}“.', 'The bot is missing the “{perm}” permission.', { perm: L('Mitglieder bannen', 'Ban Members') }));
  }
  if (userId === client.user?.id) throw new Error(L('Ich kann mich nicht selbst bannen.', 'I cannot ban myself.'));

  const member = await guild.members.fetch(userId).catch(() => null);
  const user = member?.user ?? (await client.users.fetch(userId).catch(() => null));
  if (!user) throw new Error(L('Diesen Discord-Nutzer gibt es nicht.', 'This Discord user does not exist.'));
  if (member) {
    const m = mod();
    m.assertHierarchy(bot, member);
    m.assertNotIgnored(cfg, member);
    assertActorAbove(actor.member, member);
  }

  const existing = modBans.findActive(guild.id, userId);
  const discordBan = await guild.bans.fetch({ user: userId, force: true }).catch(() => null);
  if (soft && discordBan) throw new Error(L('Dieser Nutzer ist bereits gebannt.', 'This user is already banned.'));

  let dmSent = false;
  if (cfg.dmOnAction && member && !discordBan) dmSent = await sendBanDm(guild, user, { reason, durationMs, soft, cfg });

  const via = o.source === 'dashboard' ? 'Dashboard' : o.source === 'warnlimit' ? L('Warnlimit', 'Warning limit') : 'Bot';
  const auditReason = `${reason} — ${soft ? 'Softban' : durationMs ? `${L('Zeitbann', 'Temp ban')} ${durationText(durationMs)}` : 'Ban'} via ${via}${actor.tag ? ` (${actor.tag})` : ''}`.slice(0, 512);

  markPending(guild.id, userId);
  await guild.bans.create(userId, { reason: auditReason, deleteMessageSeconds: deleteSeconds });

  const now = Date.now();
  const base = {
    user_tag: user.tag ?? user.username,
    moderator_id: actor.id ?? null,
    moderator_tag: actor.tag ?? null,
    reason,
    source: o.source || 'command',
    delete_seconds: deleteSeconds,
    expires_at: durationMs ? now + durationMs : null,
  };

  let record = null;
  let updated = false;
  if (soft) {
    markPending(guild.id, userId);
    await guild.bans.remove(userId, `Softban — ${reason}`.slice(0, 512)).catch((err) => logger.warn(`[ban] Softban-Entbannung fehlgeschlagen: ${err.message}`));
    record = modBans.create({ ...base, guild_id: guild.id, user_id: userId, soft: 1, active: 0, expires_at: null });
    modBans.revoke(guild.id, userId, { by: 'softban' });
  } else if (existing) {
    record = modBans.update(existing.id, base);
    updated = true;
  } else {
    record = modBans.create({ ...base, guild_id: guild.id, user_id: userId });
  }

  const label = user.tag ?? userId;
  const summary = soft
    ? L('{user} gesoftbannt (Nachrichten gelöscht)', '{user} softbanned (messages deleted)', { user: label })
    : updated
      ? L('Bann von {user} aktualisiert – {d}', 'Ban of {user} updated – {d}', { user: label, d: durationText(durationMs) })
      : durationMs
        ? L('{user} für {d} gebannt', '{user} banned for {d}', { user: label, d: durationText(durationMs) })
        : L('{user} dauerhaft gebannt', '{user} permanently banned', { user: label });

  await log(guild, soft ? 'mod_softban' : 'mod_ban', soft ? '👢 Softban' : updated ? L('🔨 Bann geändert', '🔨 Ban changed') : durationMs ? L('⏳ Zeitbann', '⏳ Temporary ban') : L('🔨 Bann', '🔨 Ban'), [
    { name: L('Nutzer', 'User'), value: `<@${userId}> (${label})`, inline: false },
    { name: L('Grund', 'Reason'), value: reason, inline: false },
    ...(soft ? [] : [{ name: L('Dauer', 'Duration'), value: durationMs ? `${durationText(durationMs)}\n${L('endet', 'ends')} ${ts(now + durationMs, 'R')}` : L('Dauerhaft', 'Permanent'), inline: true }]),
    { name: L('Nachrichten gelöscht', 'Messages deleted'), value: deleteSeconds ? formatDuration(deleteSeconds * 1000) : L('Keine', 'None'), inline: true },
    { name: L('Von', 'From'), value: actor.tag || via, inline: true },
    ...(member && cfg.dmOnAction ? [{ name: 'DM', value: dmSent ? '✅' : L('❌ nicht zustellbar', '❌ could not be delivered'), inline: true }] : []),
    ...(record ? [{ name: 'Case', value: `#${record.id}`, inline: true }] : []),
  ], userId);

  return { summary, ban: record, dmSent, updated };
}

/**
 * Hebt einen Bann auf.
 * @returns {Promise<{summary:string}>}
 */
async function unban(guild, { userId, reason, actor = {}, source = 'command', expired = false } = {}) {
  userId = String(userId || '');
  if (!ID_RE.test(userId)) throw new Error(L('Bitte eine gültige Discord-User-ID angeben.', 'Please provide a valid Discord user ID.'));
  const bot = await me(guild);
  if (!bot.permissions.has(PermissionFlagsBits.BanMembers)) {
    throw new Error(L('Dem Bot fehlt die Berechtigung „{perm}“.', 'The bot is missing the “{perm}” permission.', { perm: L('Mitglieder bannen', 'Ban Members') }));
  }
  const why = String(reason || '').trim().slice(0, 400) || (expired ? L('Zeitbann abgelaufen', 'Temporary ban expired') : L('Kein Grund angegeben', 'No reason given'));
  const record = modBans.findActive(guild.id, userId);
  const discordBan = await guild.bans.fetch({ user: userId, force: true }).catch(() => null);

  if (!discordBan) {
    // Schon in Discord entbannt → nur DB aufräumen
    if (record) {
      modBans.revoke(guild.id, userId, { by: expired ? 'expired' : actor.tag || 'external', reason: why });
      if (!expired) return { summary: L('{user} war nicht mehr gebannt – Eintrag geschlossen.', '{user} was no longer banned – record closed.', { user: record.user_tag || userId }) };
      return { summary: '' };
    }
    throw new Error(L('Dieser Nutzer ist nicht gebannt.', 'This user is not banned.'));
  }

  const via = source === 'dashboard' ? 'Dashboard' : 'Bot';
  markPending(guild.id, userId);
  await guild.bans.remove(userId, `${why} — via ${expired ? L('Zeitbann-Ablauf', 'temp ban expiry') : via}${actor.tag ? ` (${actor.tag})` : ''}`.slice(0, 512));
  modBans.revoke(guild.id, userId, { by: expired ? 'expired' : actor.tag || via, reason: why });

  const label = discordBan.user?.tag || record?.user_tag || userId;
  await log(guild, expired ? 'mod_ban_expired' : 'mod_unban', expired ? L('⌛ Zeitbann abgelaufen', '⌛ Temporary ban expired') : L('🔓 Entbannung', '🔓 Unban'), [
    { name: L('Nutzer', 'User'), value: `<@${userId}> (${label})`, inline: false },
    { name: L('Grund', 'Reason'), value: why, inline: true },
    ...(record ? [{ name: L('Gebannt seit', 'Banned since'), value: ts(record.created_at, 'R'), inline: true }, { name: 'Case', value: `#${record.id}`, inline: true }] : []),
    ...(!expired ? [{ name: L('Von', 'From'), value: actor.tag || via, inline: true }] : []),
  ], userId, config.branding.success);

  return { summary: L('Bann für {user} aufgehoben', 'Ban lifted for {user}', { user: label }) };
}

/**
 * Ändert nur die Dauer eines aktiven Banns (ab jetzt). Grund und Moderator bleiben.
 * @returns {{summary:string, ban:object}}
 */
async function setDuration(guild, { userId, duration, actor = {} }) {
  const record = modBans.findActive(guild.id, String(userId || ''));
  if (!record) throw new Error(L('Für diesen Nutzer gibt es keinen aktiven Bann.', 'There is no active ban for this user.'));
  const durationMs = resolveDuration(duration);
  const updated = modBans.update(record.id, { expires_at: durationMs ? Date.now() + durationMs : null });
  const label = record.user_tag || record.user_id;
  await log(guild, 'mod_ban', L('🔨 Bann-Dauer geändert', '🔨 Ban duration changed'), [
    { name: L('Nutzer', 'User'), value: `<@${record.user_id}> (${label})`, inline: false },
    { name: L('Neue Dauer', 'New duration'), value: durationMs ? `${durationText(durationMs)}\n${L('endet', 'ends')} ${ts(updated.expires_at, 'R')}` : L('Dauerhaft', 'Permanent'), inline: true },
    { name: L('Von', 'From'), value: actor.tag || 'Dashboard', inline: true },
    { name: 'Case', value: `#${record.id}`, inline: true },
  ], record.user_id);
  return {
    summary: durationMs
      ? L('Bann von {user} läuft jetzt noch {d}', 'Ban of {user} now runs for {d}', { user: label, d: durationText(durationMs) })
      : L('Bann von {user} ist jetzt dauerhaft', 'Ban of {user} is now permanent', { user: label }),
    ban: updated,
  };
}

/** Abgelaufene Zeitbanns aufheben (läuft jede Minute). */
async function sweep() {
  for (const row of modBans.listExpired()) {
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild) continue; // Bot nicht (mehr) auf dem Server – beim nächsten Mal erneut
    await i18n.runFor(guild.id, () => unban(guild, { userId: row.user_id, expired: true }))
      .catch((err) => {
        logger.error(`[ban] Zeitbann #${row.id} (${row.user_id}) konnte nicht aufgehoben werden: ${err.message}`);
        // Fehlt die Berechtigung dauerhaft, nicht jede Minute neu versuchen: um 10 Min. verschieben
        modBans.update(row.id, { expires_at: Date.now() + 10 * 60_000 });
      });
  }
}

/** Wer hat gebannt/entbannt? (nur mit „Audit-Log anzeigen“) */
async function auditEntry(guild, type, userId) {
  const bot = await me(guild).catch(() => null);
  if (!bot?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
  await new Promise((r) => setTimeout(r, 1500)); // Audit-Log ist etwas verzögert
  const logs = await guild.fetchAuditLogs({ type, limit: 5 }).catch(() => null);
  return logs?.entries.find((e) => e.target?.id === userId && Date.now() - e.createdTimestamp < 30_000) || null;
}

/** Gateway: Bann über Discord direkt (Rechtsklick → Bannen, anderer Bot …). */
async function onGuildBanAdd(guildBan) {
  const { guild, user } = guildBan;
  if (isPending(guild.id, user.id)) return;
  const cfg = moduleSettings.get(guild.id, 'moderation');
  if (!cfg.banTrackExternal) return;
  if (modBans.findActive(guild.id, user.id)) return;
  const entry = await auditEntry(guild, AuditLogEvent.MemberBanAdd, user.id);
  if (entry?.executorId === client.user?.id) return;
  const reason = entry?.reason || guildBan.reason || L('Kein Grund angegeben', 'No reason given');
  const record = modBans.create({
    guild_id: guild.id,
    user_id: user.id,
    user_tag: user.tag ?? user.username,
    moderator_id: entry?.executorId ?? null,
    moderator_tag: entry?.executor?.tag ?? null,
    reason,
    source: 'external',
  });
  await log(guild, 'mod_ban', L('🔨 Bann (über Discord)', '🔨 Ban (via Discord)'), [
    { name: L('Nutzer', 'User'), value: `<@${user.id}> (${user.tag ?? user.username})`, inline: false },
    { name: L('Grund', 'Reason'), value: reason, inline: false },
    { name: L('Von', 'From'), value: entry?.executor ? `<@${entry.executorId}>` : L('Unbekannt', 'Unknown'), inline: true },
    { name: 'Case', value: `#${record.id}`, inline: true },
  ], user.id);
}

/** Gateway: Entbannung über Discord direkt. */
async function onGuildBanRemove(guildBan) {
  const { guild, user } = guildBan;
  if (isPending(guild.id, user.id)) return;
  const record = modBans.findActive(guild.id, user.id);
  if (!record) return;
  const entry = await auditEntry(guild, AuditLogEvent.MemberBanRemove, user.id);
  modBans.revoke(guild.id, user.id, { by: entry?.executor?.tag || 'external', reason: entry?.reason || null });
  await log(guild, 'mod_unban', L('🔓 Entbannung (über Discord)', '🔓 Unban (via Discord)'), [
    { name: L('Nutzer', 'User'), value: `<@${user.id}> (${user.tag ?? user.username})`, inline: false },
    { name: L('Von', 'From'), value: entry?.executor ? `<@${entry.executorId}>` : L('Unbekannt', 'Unknown'), inline: true },
    { name: 'Case', value: `#${record.id}`, inline: true },
  ], user.id, config.branding.success);
}

/**
 * Übernimmt bestehende Discord-Banns in die Liste und schließt Einträge, die in Discord
 * schon aufgehoben sind.
 * @returns {Promise<{imported:number, closed:number, total:number}>}
 */
async function syncFromDiscord(guild) {
  const bot = await me(guild);
  if (!bot.permissions.has(PermissionFlagsBits.BanMembers)) {
    throw new Error(L('Dem Bot fehlt die Berechtigung „{perm}“.', 'The bot is missing the “{perm}” permission.', { perm: L('Mitglieder bannen', 'Ban Members') }));
  }
  const all = new Map();
  let after;
  for (let i = 0; i < 50; i++) { // max. 50 000 Banns
    const page = await guild.bans.fetch({ limit: 1000, ...(after ? { after } : {}), cache: false });
    for (const [id, b] of page) all.set(id, b);
    if (page.size < 1000) break;
    after = [...page.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).pop();
  }
  let imported = 0;
  for (const [id, b] of all) {
    if (modBans.findActive(guild.id, id)) continue;
    modBans.create({ guild_id: guild.id, user_id: id, user_tag: b.user?.tag ?? b.user?.username ?? null, reason: b.reason || null, source: 'import', created_at: Date.now() });
    imported++;
  }
  let closed = 0;
  for (const row of modBans.listActive(guild.id, { limit: 100000 })) {
    if (!all.has(row.user_id)) {
      modBans.revoke(guild.id, row.user_id, { by: 'external', reason: L('In Discord nicht mehr gebannt', 'No longer banned in Discord') });
      closed++;
    }
  }
  return { imported, closed, total: all.size };
}

/** Kurzinfo für /baninfo und das Dashboard. */
function info(guildId, userId) {
  return { active: modBans.findActive(guildId, userId) || null, history: modBans.listByUser(guildId, userId, 25) };
}

/** Darf das Mitglied entbannen? (eigene Rollen oder sonst wie Ban-Berechtigung) */
function canUnban(member, cfg) {
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const roles = idList(cfg.unbanRoleIds);
  if (roles.length) return roles.some((id) => member.roles.cache.has(id));
  return mod().canUse(member, 'ban', cfg);
}

module.exports = {
  ban,
  unban,
  setDuration,
  sweep,
  info,
  canUnban,
  syncFromDiscord,
  onGuildBanAdd,
  onGuildBanRemove,
  resolveDuration,
  durationText,
  MAX_DELETE_SECONDS,
};
