'use strict';

const i18n = require('../utils/i18n');
const { D } = i18n;
const { fillTokens } = require('../utils/template');

const moduleSettings = require('../database/models/moduleSettings');
const levels = require('../database/models/levels');
const logger = require('../utils/logger');

/**
 * Beteiligungs-Belohnungen: XP für Nachrichten (mit Cooldown) und Sprachzeit,
 * Level-Aufstiegs-Nachricht und Rollen-Belohnungen.
 */

const cooldowns = new Map(); // guild:user -> timestamp
const voiceJoined = new Map(); // guild:user -> timestamp

function csv(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

async function applyRewards(guild, member, level) {
  const rewards = levels.listRewards(guild.id).filter((r) => r.level <= level);
  let failed = 0;
  for (const r of rewards) {
    if (member.roles.cache.has(r.role_id)) continue;
    await member.roles.add(r.role_id, `Level ${r.level} erreicht`).catch((err) => {
      failed++;
      logger.warn(`[levels] Rolle ${r.role_id} nicht vergeben: ${err.message}`);
    });
  }
  return failed;
}

/** Entzieht die Rollen der Level (newLevel, oldLevel], die kein niedrigeres Level ebenfalls vergibt. */
async function revokeRewards(guild, member, oldLevel, newLevel) {
  const all = levels.listRewards(guild.id);
  const keep = new Set(all.filter((r) => r.level <= newLevel).map((r) => r.role_id));
  let failed = 0;
  for (const r of all) {
    if (r.level <= newLevel || r.level > oldLevel || keep.has(r.role_id)) continue;
    if (!member.roles.cache.has(r.role_id)) continue;
    await member.roles.remove(r.role_id, `Unter Level ${r.level} gefallen`).catch((err) => {
      failed++;
      logger.warn(`[levels] Rolle ${r.role_id} nicht entzogen: ${err.message}`);
    });
  }
  return failed;
}

/**
 * Manuelle XP-Verwaltung aus dem Dashboard: mode = add | remove | set.
 * Passt Level und Belohnungs-Rollen an (Level-Verlust entzieht die Rollen der verlorenen Level).
 * @returns {Promise<{previousXp:number, xp:number, level:number, oldLevel:number, roleFailures:number}>}
 */
async function adjustXp(guild, member, mode, amount) {
  const previousXp = levels.get(guild.id, member.id)?.xp ?? 0;
  const target = mode === 'add' ? previousXp + amount : mode === 'remove' ? previousXp - amount : amount;
  const res = levels.setXp(guild.id, member.id, target);
  const roleFailures = res.level >= res.oldLevel
    ? await applyRewards(guild, member, res.level)
    : await revokeRewards(guild, member, res.oldLevel, res.level);
  return { previousXp, xp: res.xp, level: res.level, oldLevel: res.oldLevel, roleFailures };
}

async function handleLevelUp(guild, member, res, cfg, fallbackChannel) {
  await applyRewards(guild, member, res.level);
  const text = fillTokens(D(cfg.announceMessage), {
    '{user}': `<@${member.id}>`,
    '{username}': member.user.username,
    '{level}': res.level,
  });
  const channel = (cfg.announceChannelId && guild.channels.cache.get(cfg.announceChannelId)) || fallbackChannel;
  if (channel?.isTextBased?.()) {
    await channel.send({ content: text, allowedMentions: { users: [member.id] } }).catch(() => null);
  }
}

async function onMessage(message) {
  if (!message.guild || message.author.bot || !message.member) return;
  const cfg = moduleSettings.get(message.guild.id, 'levels');
  if (!cfg.enabled) return;
  if (csv(cfg.noXpChannelIds).includes(message.channelId)) return;

  const key = `${message.guild.id}:${message.author.id}`;
  const now = Date.now();
  if (now - (cooldowns.get(key) || 0) < cfg.cooldownSec * 1000) return;
  cooldowns.set(key, now);

  const lo = Math.min(cfg.xpMin, cfg.xpMax);
  const hi = Math.max(cfg.xpMin, cfg.xpMax);
  const amount = lo + Math.floor(Math.random() * (hi - lo + 1));
  const res = levels.addXp(message.guild.id, message.author.id, amount, { messages: 1 });
  if (res.leveledUp) await handleLevelUp(message.guild, message.member, res, cfg, message.channel);
}

async function onVoice(oldState, newState) {
  const guild = newState.guild || oldState.guild;
  const member = newState.member || oldState.member;
  if (!guild || !member || member.user.bot) return;
  const cfg = moduleSettings.get(guild.id, 'levels');
  const key = `${guild.id}:${member.id}`;

  if (!cfg.enabled || !cfg.voiceXp) {
    voiceJoined.delete(key);
    return;
  }

  const wasIn = oldState.channelId && oldState.channelId !== guild.afkChannelId;
  const isIn = newState.channelId && newState.channelId !== guild.afkChannelId;

  if (!wasIn && isIn) voiceJoined.set(key, Date.now());
  if (wasIn && !isIn) {
    await creditVoice(guild, member, cfg);
    voiceJoined.delete(key);
  }
}

/** Volle Minuten seit dem letzten Stand gutschreiben (der Rest zählt weiter). */
async function creditVoice(guild, member, cfg) {
  const key = `${guild.id}:${member.id}`;
  const since = voiceJoined.get(key);
  if (!since) return;
  const minutes = Math.floor((Date.now() - since) / 60000);
  if (minutes < 1) return;
  voiceJoined.set(key, since + minutes * 60000);
  const res = levels.addXp(guild.id, member.id, minutes * cfg.voiceXpPerMinute, { voiceMinutes: minutes });
  if (res.leveledUp) await handleLevelUp(guild, member, res, cfg, null);
}

/**
 * Alle 10 Minuten (und beim Start): Sprachzeit zwischendurch gutschreiben und Mitglieder erfassen, die schon
 * im Kanal saßen. Sonst ginge bei jedem Neustart die ganze Sprachzeit der laufenden Gespräche verloren.
 */
async function voiceSweep(client) {
  for (const guild of client.guilds.cache.values()) {
    const cfg = moduleSettings.get(guild.id, 'levels');
    if (!cfg.enabled || !cfg.voiceXp) continue;
    for (const state of guild.voiceStates.cache.values()) {
      if (!state.channelId || state.channelId === guild.afkChannelId) continue;
      const key = `${guild.id}:${state.id}`;
      if (!voiceJoined.has(key)) {
        voiceJoined.set(key, Date.now());
        continue;
      }
      const member = state.member ?? (await guild.members.fetch(state.id).catch(() => null));
      if (!member || member.user.bot) continue;
      await i18n.runFor(guild.id, () => creditVoice(guild, member, cfg)).catch((err) => logger.warn(`[levels] Sprachzeit: ${err.message}`));
    }
  }
}

setInterval(() => {
  const cutoff = Date.now() - 3600_000;
  for (const [k, t] of cooldowns) if (t < cutoff) cooldowns.delete(k);
}, 600_000).unref?.();

module.exports = { onMessage, onVoice, voiceSweep, adjustXp };
