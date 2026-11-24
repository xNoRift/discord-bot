'use strict';

const db = require('../db');
const buttonEmojis = require('../../utils/buttonEmojis');
const logEvents = require('../../utils/logEvents');

/**
 * Einstellungen der neuen Module (Guild Protection, Belohnungen, Clubs, …).
 * Pro Server und Modul ein JSON-Objekt. Nur Felder aus dem SCHEMA werden gespeichert
 * und typgeprüft; fehlende Felder fallen auf den Standardwert zurück.
 *
 * Feldtypen: bool | int:min:max | text:maxLen | enum:a|b|c
 */

const SCHEMAS = {
  protection: {
    enabled: [false, 'bool'],
    minAccountAgeDays: [0, 'int:0:365'],
    accountAgeAction: ['kick', 'enum:kick|timeout'],
    raidEnabled: [false, 'bool'],
    raidJoins: [5, 'int:2:50'],
    raidSeconds: [10, 'int:3:120'],
    raidAction: ['kick', 'enum:kick|timeout'],
    blockInvites: [false, 'bool'],
    blockLinks: [false, 'bool'],
    linkWhitelist: ['', 'text:500'],
    spamEnabled: [false, 'bool'],
    spamMessages: [6, 'int:3:30'],
    spamSeconds: [5, 'int:2:60'],
    spamTimeoutMinutes: [10, 'int:1:1440'],
    exemptRoleIds: ['', 'text:400'],
    logChannelId: ['', 'text:32'],
  },
  levels: {
    enabled: [false, 'bool'],
    xpMin: [15, 'int:1:200'],
    xpMax: [25, 'int:1:400'],
    cooldownSec: [60, 'int:0:3600'],
    voiceXp: [false, 'bool'],
    voiceXpPerMinute: [5, 'int:1:100'],
    announceChannelId: ['', 'text:32'],
    announceMessage: ['🎉 {user} ist jetzt **Level {level}**!', 'text:300'],
    noXpChannelIds: ['', 'text:400'],
    tagRewardEnabled: [false, 'bool'],
    tagRoleId: ['', 'text:32'],
  },
  moderation: {
    enabled: [false, 'bool'],
    muteRoleIds: ['', 'text:600'],
    warnRoleIds: ['', 'text:600'],
    kickRoleIds: ['', 'text:600'],
    banRoleIds: ['', 'text:600'],
    ignoredRoleIds: ['', 'text:600'],
    dmOnAction: [true, 'bool'],
    warnLimitEnabled: [false, 'bool'],
    warnLimit: [3, 'int:1:50'],
    warnLimitAction: ['timeout', 'enum:timeout|kick|ban'],
    warnLimitTimeoutMinutes: [60, 'int:1:40320'],
    // Ban-System
    banDeleteSeconds: [0, 'int:0:604800'],   // Standard: Nachrichten der letzten X Sekunden löschen (max. 7 Tage)
    banRequireReason: [false, 'bool'],
    banDefaultDuration: ['', 'text:20'],     // leer = dauerhaft, z. B. "7d"
    banAppealText: ['', 'text:500'],         // Hinweis/Link zum Entbannungsantrag in der Bann-DM
    banTrackExternal: [true, 'bool'],        // Banns über Discord direkt mitprotokollieren
    unbanRoleIds: ['', 'text:600'],          // leer = wie Ban-Berechtigung
  },
  welcome: {
    joinTitle: ['', 'text:256'],
    joinFooter: ['', 'text:256'],
    joinImageUrl: ['', 'text:500'],
    joinThumbnail: [true, 'bool'],
    joinAuthor: [true, 'bool'],
    joinTimestamp: [true, 'bool'],
    leaveEmbed: [false, 'bool'],
    leaveTitle: ['', 'text:256'],
    leaveFooter: ['', 'text:256'],
    leaveColor: ['', 'text:7'],
    leaveThumbnail: [true, 'bool'],
    leaveTimestamp: [true, 'bool'],
  },
  stats: {
    enabled: [false, 'bool'],
    categoryId: ['', 'text:32'],
    showMembers: [true, 'bool'],
    showBoosts: [false, 'bool'],
    showBots: [false, 'bool'],
    showRoles: [false, 'bool'],
    membersChannelId: ['', 'text:32'],
    boostsChannelId: ['', 'text:32'],
    botsChannelId: ['', 'text:32'],
    rolesChannelId: ['', 'text:32'],
  },
  verification: {
    enabled: [false, 'bool'],
    channelId: ['', 'text:32'],
    roleId: ['', 'text:32'],
    removeRoleId: ['', 'text:32'],
    title: ['✅ Verifizierung', 'text:256'],
    message: ['Klicke auf den Button, um dich zu verifizieren und Zugriff auf den Server zu erhalten.', 'text:1500'],
    buttonLabel: ['Verifizieren', 'text:40'],
    messageId: ['', 'text:32'],
  },
  rules: {
    enabled: [false, 'bool'],
    channelId: ['', 'text:32'],
    title: ['📜 Server-Regeln', 'text:256'],
    intro: ['Willkommen auf dem Server! Damit alles reibungslos und angenehm bleibt, haben wir ein paar einfache Regeln. Klicke unten auf einen Bereich, um die passenden Regeln zu lesen.', 'text:2000'],
    color: ['', 'text:7'],
    imageUrl: ['', 'text:500'],
    footer: ['', 'text:256'],
    noticeTitle: ['Hinweis des Teams', 'text:256'],
    noticeText: ['Das Serverteam hat das letzte Wort. Maßnahmen wie Stummschaltungen oder Sperren können auch bei nicht aufgeführten Fällen verhängt werden.', 'text:1000'],
    messageId: ['', 'text:32'],
    messageChannelId: ['', 'text:32'],
  },
  voicesupport: {
    enabled: [false, 'bool'],
    waitingChannelId: ['', 'text:32'],
    notifyChannelId: ['', 'text:32'],
    roleId: ['', 'text:32'],
  },
  clubs: {
    enabled: [false, 'bool'],
    createRole: [true, 'bool'],
    createChannel: [true, 'bool'],
    categoryId: ['', 'text:32'],
    maxClubsPerUser: [1, 'int:1:10'],
  },
  twitchsubs: {
    enabled: [false, 'bool'],
    tier1RoleId: ['', 'text:32'],
    tier2RoleId: ['', 'text:32'],
    tier3RoleId: ['', 'text:32'],
    anyRoleId: ['', 'text:32'],
    stackRoles: [false, 'bool'],
    channelId: ['', 'text:32'],
    title: ['💜 Twitch-Sub-Rollen', 'text:256'],
    message: ['Verknüpfe dein Twitch-Konto, um automatisch deine Sub-Rolle zu bekommen. Die Rolle wird regelmäßig geprüft und bei Ablauf des Abos wieder entfernt.', 'text:1500'],
    buttonLabel: ['Twitch verknüpfen', 'text:40'],
    messageId: ['', 'text:32'],
  },
  // Eigene Emojis für die fest eingebauten Bot-Buttons (siehe utils/buttonEmojis.js)
  buttonEmojis: buttonEmojis.schema(),
  // Log-System: pro Ereignis an/aus (e_<typ>) und eigener Kanal (c_<typ>), Gruppen-Kanäle (g_<gruppe>)
  logs: logEvents.schema(),
};

function defaults(module) {
  const out = {};
  for (const [k, [def]] of Object.entries(SCHEMAS[module] || {})) out[k] = def;
  return out;
}

function coerce(spec, value) {
  const [def, type] = spec;
  if (type === 'bool') return value === true || value === 1 || value === 'true' || value === '1';
  if (type.startsWith('int:')) {
    const [, min, max] = type.split(':').map(Number);
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  }
  if (type.startsWith('enum:')) {
    return type.slice(5).split('|').includes(String(value)) ? String(value) : def;
  }
  if (type.startsWith('text:')) {
    return String(value ?? '').trim().slice(0, Number(type.split(':')[1]));
  }
  return def;
}

function get(guildId, module) {
  const row = db.prepare('SELECT data FROM module_settings WHERE guild_id = ? AND module = ?').get(guildId, module);
  let stored = {};
  try { stored = row ? JSON.parse(row.data) : {}; } catch { stored = {}; }
  const out = defaults(module);
  for (const [k, spec] of Object.entries(SCHEMAS[module] || {})) {
    if (k in stored) out[k] = coerce(spec, stored[k]);
  }
  return out;
}

function update(guildId, module, patch) {
  const schema = SCHEMAS[module];
  if (!schema) throw new Error('Unbekanntes Modul.');
  const current = get(guildId, module);
  for (const [k, spec] of Object.entries(schema)) {
    if (patch && k in patch) current[k] = coerce(spec, patch[k]);
  }
  db.prepare(
    `INSERT INTO module_settings (guild_id, module, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(guild_id, module) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).run(guildId, module, JSON.stringify(current), Date.now());
  return current;
}

module.exports = { get, update, defaults, SCHEMAS };
