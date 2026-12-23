'use strict';

const { PermissionFlagsBits } = require('discord.js');
const moduleSettings = require('../database/models/moduleSettings');
const logService = require('./logService');
const config = require('../../config/config');
const logger = require('../utils/logger');
const { L } = require('../utils/i18n');

/**
 * Guild Protection: Mindest-Kontoalter, Raid-Erkennung, Einladungs-/Link-Filter, Spam-Schutz.
 * Alles pro Server im Dashboard einstellbar (Modul "protection"). Zustand für Raid/Spam
 * liegt nur im Arbeitsspeicher (bewusst: keine Nachrichteninhalte werden gespeichert).
 */

const joinLog = new Map(); // guildId -> [timestamps]
const msgLog = new Map(); // guildId:userId -> [timestamps]

const INVITE_RE = /(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg)\/[\w-]+/i;
const LINK_RE = /https?:\/\/[^\s<>]+/gi;

/**
 * Hostname eines Links so, wie ihn auch der Browser versteht. Ein einfaches „alles bis zum /“ ließe sich
 * umgehen: https://böse.de?x=.youtube.com oder https://youtube.com@böse.de
 */
function hostOf(link) {
  try {
    return new URL(link).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return link.replace(/^https?:\/\//i, '').split(/[/?#]/)[0].toLowerCase() || '?';
  }
}

/** Whitelist-Eintrag: "youtube.com", "www.youtube.com" oder "https://youtube.com/…" */
const allowedHost = (d) => d.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/:?#]/)[0];

function csv(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

async function report(guild, cfg, title, description) {
  await logService
    .log({
      guildId: guild.id,
      category: 'moderation',
      type: 'protection',
      title: `🛡️ ${title}`,
      description,
      color: config.branding.warning,
    })
    .catch(() => null);
}

async function punish(member, action, reason, minutes = 60) {
  if (action === 'timeout') {
    await member.timeout(minutes * 60 * 1000, reason);
  } else {
    await member.kick(reason);
  }
}

/** Beitritt: Mindest-Kontoalter + Raid-Erkennung. Liefert true, wenn das Mitglied gekickt wurde (dann keine Rollen/Begrüßung). */
async function onMemberJoin(member) {
  if (member.user.bot) return false;
  const cfg = moduleSettings.get(member.guild.id, 'protection');
  if (!cfg.enabled) return false;

  try {
    if (cfg.minAccountAgeDays > 0) {
      const ageDays = (Date.now() - member.user.createdTimestamp) / 86_400_000;
      if (ageDays < cfg.minAccountAgeDays) {
        await punish(member, cfg.accountAgeAction, L('Guild Protection: Konto jünger als {d} Tage', 'Guild Protection: account younger than {d} days', { d: cfg.minAccountAgeDays }), 60 * 24);
        await report(member.guild, cfg, L('Konto zu neu', 'Account too new'), L('{user} – Konto {d} Tage alt → {action}.', '{user} – account {d} days old → {action}.', { user: `${member.user.tag} (<@${member.id}>)`, d: Math.floor(ageDays), action: cfg.accountAgeAction === 'kick' ? L('gekickt', 'kicked') : L('stummgeschaltet', 'muted') }));
        return cfg.accountAgeAction === 'kick';
      }
    }

    if (cfg.raidEnabled) {
      const now = Date.now();
      const list = (joinLog.get(member.guild.id) || []).filter((t) => now - t < cfg.raidSeconds * 1000);
      list.push(now);
      joinLog.set(member.guild.id, list);
      if (list.length >= cfg.raidJoins) {
        await punish(member, cfg.raidAction, 'Guild Protection: Raid-Erkennung', 30);
        await report(member.guild, cfg, L('Raid erkannt', 'Raid detected'), L('{n} Beitritte in {s}s – {user} → {action}.', '{n} joins in {s}s – {user} → {action}.', { n: list.length, s: cfg.raidSeconds, user: `${member.user.tag} (<@${member.id}>)`, action: cfg.raidAction === 'kick' ? L('gekickt', 'kicked') : L('stummgeschaltet', 'muted') }));
        return cfg.raidAction === 'kick';
      }
    }
  } catch (err) {
    logger.warn(`[protection] Aktion bei Beitritt fehlgeschlagen: ${err.message}`);
  }
  return false;
}

function isExempt(message, cfg) {
  const m = message.member;
  if (!m) return true;
  if (m.permissions.has(PermissionFlagsBits.ManageMessages) || m.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const exempt = csv(cfg.exemptRoleIds);
  return exempt.some((id) => m.roles.cache.has(id));
}

/** Sind Einladungs- oder Link-Filter auf diesem Server an? */
function filtersActive(guildId) {
  const cfg = moduleSettings.get(guildId, 'protection');
  return Boolean(cfg.enabled && (cfg.blockInvites || cfg.blockLinks));
}

/**
 * Nachrichten: Einladungs-/Link-Filter + Spam. Bearbeitete Nachrichten zählen nicht als Spam.
 * @returns {Promise<boolean>} true = Nachricht wurde entfernt/geahndet und darf nicht weiter verarbeitet werden (XP, Zähl-Spiel …)
 */
async function onMessage(message, { edited = false } = {}) {
  if (!message.guild || message.author.bot) return false;
  const cfg = moduleSettings.get(message.guild.id, 'protection');
  if (!cfg.enabled) return false;
  if (!(cfg.blockInvites || cfg.blockLinks || cfg.spamEnabled)) return false;
  if (isExempt(message, cfg)) return false;

  try {
    const text = message.content || '';

    if (cfg.blockInvites && INVITE_RE.test(text)) {
      await message.delete().catch(() => null);
      const note = await message.channel.send(L('⛔ {user}, Einladungslinks sind hier nicht erlaubt.', '⛔ {user}, invite links are not allowed here.', { user: `<@${message.author.id}>` })).catch(() => null);
      setTimeout(() => note?.delete().catch(() => null), 6000);
      await report(message.guild, cfg, L('Einladungslink entfernt', 'Invite link removed'), `<@${message.author.id}> in <#${message.channelId}>.`);
      return true;
    }

    if (cfg.blockLinks) {
      const allowed = csv(cfg.linkWhitelist).map(allowedHost).filter(Boolean);
      const hosts = [...text.matchAll(LINK_RE)].map((m) => hostOf(m[0]));
      const bad = hosts.filter((h) => !allowed.some((a) => h === a || h.endsWith(`.${a}`)));
      if (bad.length) {
        await message.delete().catch(() => null);
        const note = await message.channel.send(L('⛔ {user}, Links sind hier nicht erlaubt.', '⛔ {user}, links are not allowed here.', { user: `<@${message.author.id}>` })).catch(() => null);
        setTimeout(() => note?.delete().catch(() => null), 6000);
        await report(message.guild, cfg, L('Link entfernt', 'Link removed'), `<@${message.author.id}> in <#${message.channelId}> (${bad[0]}).`);
        return true;
      }
    }

    if (cfg.spamEnabled && !edited) {
      const key = `${message.guild.id}:${message.author.id}`;
      const now = Date.now();
      const list = (msgLog.get(key) || []).filter((t) => now - t < cfg.spamSeconds * 1000);
      list.push(now);
      msgLog.set(key, list);
      if (list.length >= cfg.spamMessages) {
        msgLog.delete(key);
        await message.member.timeout(cfg.spamTimeoutMinutes * 60 * 1000, 'Guild Protection: Spam').catch(() => null);
        await report(message.guild, cfg, L('Spam erkannt', 'Spam detected'), L('{user} → {m} Min. stummgeschaltet.', '{user} → muted for {m} min.', { user: `<@${message.author.id}>`, m: cfg.spamTimeoutMinutes }));
        return true;
      }
    }
  } catch (err) {
    logger.warn(`[protection] Nachrichten-Prüfung fehlgeschlagen: ${err.message}`);
  }
  return false;
}

// Speicher aufräumen
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of msgLog) if (!v.length || now - v[v.length - 1] > 120_000) msgLog.delete(k);
  for (const [k, v] of joinLog) if (!v.length || now - v[v.length - 1] > 300_000) joinLog.delete(k);
}, 60_000).unref?.();

module.exports = { onMemberJoin, onMessage, filtersActive, hostOf };
