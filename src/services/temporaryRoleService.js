'use strict';

const i18n = require('../utils/i18n');

const client = require('../core/client');
const tempRoles = require('../database/models/temporaryRoles');
const settingsModel = require('../database/models/settings');
const { botCanManageRole } = require('../utils/permissions');
const { formatDuration, discordTimestamp } = require('../utils/time');
const embeds = require('../utils/embeds');
const logService = require('./logService');
const logger = require('../utils/logger');
const { L } = require('../utils/i18n');

/**
 * Verwaltung temporaerer Rollen (Giveaway-Gewinnerrolle).
 *
 * Wichtige Eigenschaften:
 *  - Der Ablaufzeitpunkt (expires_at) steht in der DB. Nach einem Neustart
 *    stellt restoreAll() alle offenen Timer wieder her.
 *  - Gewinnt ein Nutzer mehrere Giveaways, wird KEIN zweiter Timer auf dieselbe
 *    Rolle gesetzt, sondern der bestehende Eintrag auf die spaetere Ablaufzeit
 *    verlaengert. Die Rolle wird erst entfernt, wenn KEIN aktiver Eintrag mehr
 *    existiert.
 *  - Bei Ablauf mehrerer paralleler Eintraege entfernt nur der letzte die Rolle.
 */

// id (temporary_roles.id) -> NodeJS.Timeout
const timers = new Map();

const MAX_TIMEOUT = 2_147_483_000; // ~24.8 Tage (setTimeout-Limit)

function clearTimer(id) {
  const t = timers.get(id);
  if (t) {
    clearTimeout(t);
    timers.delete(id);
  }
}

function schedule(row) {
  clearTimer(row.id);
  const delay = Math.max(0, row.expires_at - Date.now());

  if (delay > MAX_TIMEOUT) {
    // Zu weit in der Zukunft -> in Etappen planen. Der Sweep uebernimmt zusaetzlich.
    const t = setTimeout(() => schedule(tempRoles.get(row.id)), MAX_TIMEOUT);
    timers.set(row.id, t);
    return;
  }

  const t = setTimeout(() => {
    removeExpired(row.id).catch((err) =>
      logger.error(`[tempRole] Entfernen von #${row.id} fehlgeschlagen:`, err.message),
    );
  }, delay);
  timers.set(row.id, t);
}

/**
 * Vergibt die Giveaway-Gewinnerrolle an einen Nutzer (falls konfiguriert).
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {object} options
 * @param {number} [options.giveawayId]
 * @param {string} [options.roleId]         ueberschreibt die Server-Einstellung
 * @param {number} [options.durationMs]     ueberschreibt die Server-Einstellung
 * @returns {Promise<{ok: boolean, reason?: string, expiresAt?: number, extended?: boolean}>}
 */
async function grantGiveawayRole(guild, userId, options = {}) {
  const settings = settingsModel.get(guild.id);
  const roleId = options.roleId || settings.giveaway_winner_role_id;
  const durationMs =
    options.durationMs ||
    settings.giveaway_winner_role_duration_ms ||
    24 * 60 * 60 * 1000;

  if (!roleId) return { ok: false, reason: L('Keine Giveaway-Gewinnerrolle konfiguriert.', 'No giveaway winner role configured.') };

  const role = guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
  if (!role) return { ok: false, reason: L('Die konfigurierte Gewinnerrolle existiert nicht mehr.', 'The configured winner role no longer exists.') };

  const can = botCanManageRole(guild, role);
  if (!can.ok) return { ok: false, reason: can.reason };

  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return { ok: false, reason: L('Mitglied nicht auf dem Server gefunden.', 'Member not found on the server.') };

  await member.roles.add(role, 'Giveaway-Gewinnerrolle').catch((err) => {
    throw new Error(`roles.add: ${err.message}`);
  });

  const now = Date.now();
  const newExpiry = now + durationMs;

  const existing = tempRoles.findActive(guild.id, userId, roleId);
  let rowId;
  let extended = false;
  let expiresAt = newExpiry;

  if (existing) {
    // Verlaengern auf den spaeteren Zeitpunkt.
    expiresAt = Math.max(existing.expires_at, newExpiry);
    tempRoles.extend(existing.id, expiresAt);
    rowId = existing.id;
    extended = true;
  } else {
    const row = tempRoles.create({
      userId,
      guildId: guild.id,
      roleId,
      giveawayId: options.giveawayId ?? null,
      durationMs,
    });
    rowId = row.id;
    expiresAt = row.expires_at;
  }

  schedule(tempRoles.get(rowId));

  // Nutzer informieren
  await member
    .send({
      embeds: [
        embeds
          .success(
            L('🏆 Giveaway Gewinnerrolle erhalten', '🏆 Giveaway winner role received'),
            L('Du hast auf **{guild}** die Rolle **{role}** erhalten.\nSie wird automatisch entfernt: {at} ({rel}).', 'You received the role **{role}** on **{guild}**.\nIt will be removed automatically: {at} ({rel}).', {
              guild: guild.name, role: role.name, at: discordTimestamp(expiresAt, 'F'), rel: discordTimestamp(expiresAt, 'R'),
            }),
          ),
      ],
    })
    .catch(() => null);

  await logService.log({
    guildId: guild.id,
    category: 'giveaway',
    type: 'giveaway_role_granted',
    title: L('🎉 Gewinnerrolle vergeben', '🎉 Winner role given'),
    color: require('../../config/config').branding.success,
    fields: [
      { name: L('Nutzer', 'User'), value: `<@${userId}>`, inline: true },
      { name: L('Rolle', 'Role'), value: `<@&${roleId}>`, inline: true },
      { name: L('Dauer', 'Duration'), value: formatDuration(durationMs), inline: true },
      { name: L('Entfernt am', 'Removed on'), value: discordTimestamp(expiresAt, 'F'), inline: false },
    ],
    targetId: userId,
    meta: { roleId, expiresAt, giveawayId: options.giveawayId ?? null, extended },
  });

  return { ok: true, expiresAt, extended };
}

/**
 * Entfernt eine abgelaufene temporaere Rolle (sofern zulaessig).
 * @param {number} id  temporary_roles.id
 */
const removing = new Set(); // laufende Entfernungen
const RETRY_MS = 10 * 60 * 1000;
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

async function removeExpired(id) {
  if (removing.has(id)) return;
  removing.add(id);
  try {
    await removeExpiredInner(id);
  } finally {
    removing.delete(id);
  }
}

/** Entfernen ging gerade nicht (Discord-Fehler, fehlendes Recht): später erneut, nach 24 Std. aufgeben. */
function retryLater(row, why) {
  if (Date.now() - row.expires_at > GIVE_UP_MS) {
    logger.warn(`[tempRole] #${row.id} aufgegeben: ${why}`);
    tempRoles.markRemoved(row.id);
    return;
  }
  logger.warn(`[tempRole] #${row.id} nicht entfernt (${why}) – neuer Versuch in 10 Min.`);
  timers.set(
    row.id,
    setTimeout(() => removeExpired(row.id).catch((err) => logger.error(`[tempRole] Entfernen von #${row.id} fehlgeschlagen:`, err.message)), RETRY_MS),
  );
}

async function removeExpiredInner(id) {
  clearTimer(id);
  const row = tempRoles.get(id);
  if (!row || row.removed) return;

  // Falls (durch Verlaengerung) doch noch nicht abgelaufen -> neu planen.
  if (row.expires_at > Date.now() + 1000) {
    schedule(row);
    return;
  }

  const guild = client.guilds.cache.get(row.guild_id);
  if (!guild) {
    // Guild nicht verfuegbar (Bot entfernt?) -> Eintrag schliessen, damit er nicht ewig bleibt.
    tempRoles.markRemoved(id);
    return;
  }

  if (guild.available === false) return retryLater(row, 'Server nicht erreichbar');

  // Existiert noch ein anderer aktiver Eintrag fuer dieselbe Rolle? Dann Rolle behalten.
  const keepRole = tempRoles.otherActiveExists(id, row.guild_id, row.user_id, row.role_id);

  if (keepRole) {
    tempRoles.markRemoved(id);
    logger.info(
      `[tempRole] #${id} abgelaufen, Rolle bleibt (weiterer aktiver Eintrag vorhanden).`,
    );
    return;
  }

  const role = guild.roles.cache.get(row.role_id) ?? (await guild.roles.fetch(row.role_id).catch(() => null));
  let member = null;
  try {
    member = await guild.members.fetch(row.user_id);
  } catch (err) {
    // 10007/10013 = nicht (mehr) auf dem Server -> nichts zu entfernen; alles andere ist vorübergehend
    if (err.code !== 10007 && err.code !== 10013) return retryLater(row, err.message);
  }

  const hadRole = Boolean(role && member?.roles.cache.has(role.id));
  if (hadRole) {
    const can = botCanManageRole(guild, role);
    if (!can.ok) return retryLater(row, can.reason);
    try {
      await member.roles.remove(role, 'Giveaway-Gewinnerrolle abgelaufen');
    } catch (err) {
      return retryLater(row, err.message);
    }
  }
  // Erst jetzt abhaken – sonst behielte der Nutzer die Rolle bei einem Fehler für immer
  tempRoles.markRemoved(id);
  if (!hadRole) return; // Rolle wurde schon von Hand entfernt oder das Mitglied ist weg

  if (member) {
    await member
      .send({
        embeds: [
          embeds.info(
            L('⏰ Giveaway Gewinnerrolle entfernt', '⏰ Giveaway winner role removed'),
            L('Deine temporäre Rolle **{role}** auf **{guild}** ist abgelaufen und wurde entfernt.', 'Your temporary role **{role}** on **{guild}** has expired and was removed.', { role: role ? role.name : row.role_id, guild: guild.name }),
          ),
        ],
      })
      .catch(() => null);
  }

  await logService.log({
    guildId: row.guild_id,
    category: 'giveaway',
    type: 'giveaway_role_removed',
    title: L('⏰ Gewinnerrolle entfernt', '⏰ Winner role removed'),
    color: require('../../config/config').branding.warning,
    fields: [
      { name: L('Nutzer', 'User'), value: `<@${row.user_id}>`, inline: true },
      { name: L('Rolle', 'Role'), value: `<@&${row.role_id}>`, inline: true },
    ],
    targetId: row.user_id,
    meta: { roleId: row.role_id, giveawayId: row.giveaway_id },
  });
}

/**
 * Beim Bot-Start: alle aktiven Eintraege wiederherstellen.
 */
async function restoreAll() {
  const rows = tempRoles.listActive();
  logger.info(`[tempRole] ${rows.length} aktive temporäre Rolle(n) werden wiederhergestellt.`);
  for (const row of rows) {
    await i18n.runFor(row.guild_id, async () => {
      if (row.expires_at <= Date.now()) {
        await removeExpired(row.id).catch((err) =>
          logger.error(`[tempRole] restore/remove #${row.id}:`, err.message),
        );
      } else {
        schedule(row);
      }
    });
  }
}

/**
 * Sicherheitsnetz: regelmaessig nach abgelaufenen, aber nicht entfernten Eintraegen suchen.
 */
async function sweep() {
  const rows = tempRoles.listActive();
  for (const row of rows) {
    await i18n.runFor(row.guild_id, async () => {
      if (row.expires_at <= Date.now() && !timers.has(row.id)) {
        await removeExpired(row.id).catch(() => null);
      } else if (!timers.has(row.id)) {
        schedule(row);
      }
    });
  }
}

module.exports = { grantGiveawayRole, removeExpired, restoreAll, sweep, schedule };
