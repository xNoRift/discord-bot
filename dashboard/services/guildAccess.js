'use strict';

const { PermissionsBitField } = require('discord.js');
const config = require('../../config/config');
const client = require('../../src/core/client');
const dashboardUsers = require('../../src/database/models/dashboardUsers');
const oauth = require('./discordOAuth');
const logger = require('../../src/utils/logger');

/**
 * Ermittelt, welche Server ein Dashboard-Nutzer verwalten darf.
 *
 * Regel: Nutzer braucht auf dem Server "Administrator" ODER "Server verwalten"
 * (oder ist Server-Inhaber). Zusaetzlich muss der Bot auf dem Server sein,
 * damit tatsaechlich etwas konfiguriert werden kann.
 */

const MANAGE_GUILD = PermissionsBitField.Flags.ManageGuild; // 0x20
const ADMINISTRATOR = PermissionsBitField.Flags.Administrator; // 0x8
const CACHE_TTL = 5 * 60 * 1000;

function canManage(guild) {
  if (guild.owner) return true;
  let perms;
  try {
    perms = BigInt(guild.permissions ?? '0');
  } catch {
    return false;
  }
  return (perms & ADMINISTRATOR) === ADMINISTRATOR || (perms & MANAGE_GUILD) === MANAGE_GUILD;
}

/**
 * Ist Discord gerade nicht erreichbar, gilt die letzte Liste noch eine Stunde – aber nicht ewig: Sonst behielte jemand
 * seine alten Rechte, sobald er der App in Discord den Zugriff entzieht (dann schlägt jede Abfrage fehl).
 */
const MAX_STALE = 60 * 60 * 1000;
const usable = (cached) => (cached && Date.now() - cached.cachedAt < MAX_STALE ? cached.guilds : []);

async function getUserGuilds(userId, { force = false } = {}) {
  const cached = dashboardUsers.getGuildCache(userId);
  if (!force && cached && Date.now() - cached.cachedAt < CACHE_TTL) {
    return cached.guilds;
  }

  const token = await oauth.getValidAccessToken(userId);
  if (!token) return usable(cached);

  try {
    const guilds = await oauth.fetchUserGuilds(token);
    dashboardUsers.saveGuildCache(userId, guilds);
    return guilds;
  } catch (err) {
    if (err.message === 'rate_limited') {
      logger.warn('[guildAccess] Discord rate limit, nutze Cache.');
      return usable(cached);
    }
    logger.warn(`[guildAccess] Guilds laden fehlgeschlagen: ${err.message}`);
    return usable(cached);
  }
}

/**
 * Liefert { managed: [...], invitable: [...] }
 *  managed   -> Bot ist da UND Nutzer darf verwalten
 *  invitable -> Nutzer darf verwalten, aber Bot fehlt
 */
async function getManageableGuilds(userId, opts = {}) {
  const userGuilds = await getUserGuilds(userId, opts);
  const isBotOwner = config.ownerIds.includes(String(userId));

  const managed = [];
  const invitable = [];

  for (const g of userGuilds) {
    const allowed = isBotOwner || canManage(g);
    if (!allowed) continue;

    const botGuild = client.guilds.cache.get(g.id);
    const entry = {
      id: g.id,
      name: g.name,
      icon: g.icon,
      owner: Boolean(g.owner),
      botPresent: Boolean(botGuild),
      memberCount: botGuild?.memberCount ?? null,
    };
    if (botGuild) managed.push(entry);
    else invitable.push(entry);
  }

  // Bot-Owner: auch Server anzeigen, auf denen der Owner evtl. nicht ist
  if (isBotOwner) {
    const known = new Set(managed.map((m) => m.id));
    for (const bg of client.guilds.cache.values()) {
      if (!known.has(bg.id)) {
        managed.push({
          id: bg.id,
          name: bg.name,
          icon: bg.icon,
          owner: false,
          botPresent: true,
          memberCount: bg.memberCount,
        });
      }
    }
  }

  managed.sort((a, b) => a.name.localeCompare(b.name));
  invitable.sort((a, b) => a.name.localeCompare(b.name));
  return { managed, invitable };
}

const checks = new Map(); // "user:guild" -> { at, ok }
const CHECK_TTL = 60 * 1000;
setInterval(() => {
  for (const [k, c] of checks) if (Date.now() - c.at > CHECK_TTL) checks.delete(k);
}, CHECK_TTL).unref();

/** Darf der Nutzer diesen Server verwalten? Fragt den Bot selbst – so wirkt ein Rechte-Entzug nach höchstens 1 Minute. */
async function userCanManageGuild(userId, guildId) {
  if (config.ownerIds.includes(String(userId))) return client.guilds.cache.has(guildId);
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return false;
  if (guild.ownerId === userId) return true;
  const key = `${userId}:${guildId}`;
  const hit = checks.get(key);
  if (hit && Date.now() - hit.at < CHECK_TTL) return hit.ok;
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    const ok = member.permissions.has(MANAGE_GUILD); // Administrator zählt automatisch mit
    checks.set(key, { at: Date.now(), ok });
    return ok;
  } catch (err) {
    if (err.code === 10007 || err.code === 10013) {
      checks.set(key, { at: Date.now(), ok: false });
      return false;
    }
    logger.warn(`[guildAccess] Mitglied nicht ladbar (${err.message}) – nutze die Serverliste.`);
  }
  const { managed } = await getManageableGuilds(userId);
  return managed.some((g) => g.id === guildId);
}

module.exports = { getManageableGuilds, userCanManageGuild, getUserGuilds, canManage };
