'use strict';

const i18n = require('../utils/i18n');

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const client = require('../core/client');
const moduleSettings = require('../database/models/moduleSettings');
const config = require('../../config/config');
const logger = require('../utils/logger');
const { L } = require('../utils/i18n');

/**
 * Server-Statistiken als Sprachkanäle ("👥 Mitglieder: 128"), die nur angezeigt und
 * nicht betreten werden können. Namen werden regelmäßig (alle 10 Min.) aktualisiert.
 */

const STATS = [
  { show: 'showMembers', id: 'membersChannelId', label: () => L('👥 Mitglieder', '👥 Members'), value: (g) => g.memberCount ?? 0 },
  { show: 'showBoosts', id: 'boostsChannelId', label: () => '🚀 Boosts', value: (g) => g.premiumSubscriptionCount ?? 0 },
  { show: 'showBots', id: 'botsChannelId', label: () => '🤖 Bots', value: (g) => g.members.cache.filter((m) => m.user.bot).size },
  { show: 'showRoles', id: 'rolesChannelId', label: () => L('🎭 Rollen', '🎭 Roles'), value: (g) => Math.max(0, g.roles.cache.size - 1) },
];

/** Bots zählen geht nur mit vollständiger Mitgliederliste (nach dem Start kennt der Bot nur einen Teil). */
const loadedAt = new Map(); // guildId -> Zeitpunkt
async function loadMembers(guild, cfg) {
  if (!cfg.showBots || !config.discord.intentGuildMembers) return;
  if (guild.members.cache.size >= guild.memberCount || Date.now() - (loadedAt.get(guild.id) || 0) < 3600_000) return;
  loadedAt.set(guild.id, Date.now());
  await guild.members.fetch().catch((err) => logger.warn(`[stats] Mitglieder laden: ${err.message}`));
}

const nameOf = (stat, guild) => `${stat.label()}: ${stat.value(guild)}`;

/** Legt fehlende Kanäle an, entfernt abgewählte und lässt vorhandene bestehen. */
async function create(guild) {
  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error('Dem Bot fehlt die Berechtigung „Kanäle verwalten".');
  }
  const cfg = moduleSettings.get(guild.id, 'stats');
  if (!STATS.some((s) => cfg[s.show])) throw new Error('Bitte mindestens eine Statistik aktivieren und speichern.');

  await loadMembers(guild, cfg);
  const patch = {};
  let created = 0;
  for (const stat of STATS) {
    const existing = cfg[stat.id] ? guild.channels.cache.get(cfg[stat.id]) : null;
    if (!cfg[stat.show]) {
      if (existing) await existing.delete('Statistik deaktiviert').catch(() => null);
      if (cfg[stat.id]) patch[stat.id] = '';
      continue;
    }
    if (existing) continue;
    const channel = await guild.channels.create({
      name: nameOf(stat, guild),
      type: ChannelType.GuildVoice,
      parent: cfg.categoryId || null,
      reason: 'Server-Statistiken',
      permissionOverwrites: [
        { id: guild.roles.everyone.id, allow: [PermissionFlagsBits.ViewChannel], deny: [PermissionFlagsBits.Connect] },
      ],
    });
    patch[stat.id] = channel.id;
    created++;
  }
  if (Object.keys(patch).length) moduleSettings.update(guild.id, 'stats', patch);
  return created;
}

/** Aktualisiert die Kanalnamen, wenn sich der Wert geändert hat. */
async function update(guild) {
  const cfg = moduleSettings.get(guild.id, 'stats');
  await loadMembers(guild, cfg);
  for (const stat of STATS) {
    if (!cfg[stat.show] || !cfg[stat.id]) continue;
    const channel = guild.channels.cache.get(cfg[stat.id]);
    if (!channel) continue;
    const name = nameOf(stat, guild);
    if (channel.name !== name) await channel.setName(name, 'Statistik aktualisiert').catch((e) => logger.warn(`[stats] ${e.message}`));
  }
}

async function sweep() {
  for (const guild of client.guilds.cache.values()) {
    if (!moduleSettings.get(guild.id, 'stats').enabled) continue;
    await i18n.runFor(guild.id, () => update(guild)).catch((err) => logger.warn(`[stats] ${guild.id}: ${err.message}`));
  }
}

module.exports = { create, update, sweep, STATS };
