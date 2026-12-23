'use strict';

/**
 * Testumgebung: MUSS vor allen anderen Modulen geladen werden.
 * Legt eine eigene, leere Datenbank im Temp-Ordner an (nie die echte) und liefert einfache Discord-Attrappen.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-test-'));
process.env.DATABASE_URL = path.join(dir, 'test.sqlite');
process.env.SESSION_SECRET = 'test-secret-nur-fuer-tests-0123456789abcdef';
process.env.DASHBOARD_URL = 'https://bot.example';
process.env.BOT_OWNER_IDS = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const logger = require('../src/utils/logger');
if (!process.env.TEST_LOG) for (const k of Object.keys(logger)) logger[k] = () => {};

const { Collection, PermissionsBitField } = require('discord.js');
const client = require('../src/core/client');
client.user = { id: '999', tag: 'Bot#0', username: 'Bot', displayAvatarURL: () => 'https://cdn.discordapp.com/a.png' };

let seq = 100000000000000000n;
const newId = () => String(++seq);

/** Discord-Fehler mit Code (10007 = Unknown Member …). */
const apiError = (code, message = `Fehler ${code}`) => Object.assign(new Error(message), { code });

function makeRole(guild, { id = newId(), name = 'Rolle', position = 1, managed = false } = {}) {
  const role = { id, name, position, managed, comparePositionTo: (o) => position - o.position };
  guild.roles.cache.set(id, role);
  return role;
}

function makeMember(guild, { id = newId(), username = `nutzer${id.slice(-4)}`, displayName, perms = [], roles = [], bot = false } = {}) {
  const calls = [];
  const cache = new Collection(roles.map((r) => [r.id, r]));
  const member = {
    id, guild, displayName: displayName ?? username, nickname: null, pending: false, displayAvatarURL: () => 'https://cdn.discordapp.com/a.png',
    user: { id, username, tag: username, bot, createdTimestamp: 0, displayAvatarURL: () => 'https://cdn.discordapp.com/a.png' },
    permissions: new PermissionsBitField(perms),
    voice: {},
    calls,
    roles: {
      cache,
      get highest() { return [...cache.values()].sort((a, b) => b.position - a.position)[0] ?? { position: 0, comparePositionTo: (o) => 0 - o.position }; },
      add: async (r) => { cache.set(r.id ?? r, guild.roles.cache.get(r.id ?? r)); },
      remove: async (r) => { cache.delete(r.id ?? r); },
    },
    send: async (p) => { calls.push(['dm', p]); },
    kick: async (r) => { calls.push(['kick', r]); },
    timeout: async (ms, r) => { calls.push(['timeout', ms, r]); },
  };
  guild.members.cache.set(id, member);
  return member;
}

function makeChannel(guild, { id = newId(), name = 'kanal', type = 0, parentId = null } = {}) {
  const messages = new Collection();
  const channel = {
    id, name, type, parentId, guild, client, messagesSent: [], renames: [], deleted: false, members: new Collection(), overwrites: [],
    isTextBased: () => type !== 4,
    permissionsFor: () => new PermissionsBitField([PermissionsBitField.Flags.Administrator]),
    send: async (payload) => {
      const msg = {
        id: newId(), channel, author: client.user, payload, edits: [], createdTimestamp: Date.now(), components: payload.components ?? [],
        edit: async (p) => { msg.edits.push(p); msg.payload = { ...msg.payload, ...p }; return msg; },
        delete: async () => { messages.delete(msg.id); },
        pin: async () => {},
      };
      messages.set(msg.id, msg);
      channel.messagesSent.push(payload);
      return msg;
    },
    messages: {
      cache: messages,
      fetch: async (q) => {
        if (typeof q === 'string') {
          if (!messages.has(q)) throw apiError(10008);
          return messages.get(q);
        }
        return messages;
      },
    },
    setName: async (n) => { channel.renames.push(n); channel.name = n; return channel; },
    setParent: async (p) => { channel.parentId = p; },
    delete: async () => { channel.deleted = true; guild.channels.cache.delete(id); },
    permissionOverwrites: {
      edit: async (...a) => { channel.overwrites.push(['edit', ...a]); },
      delete: async (...a) => { channel.overwrites.push(['delete', ...a]); },
    },
  };
  guild.channels.cache.set(id, channel);
  return channel;
}

/** Server mit Bot-Mitglied (Administrator, höchste Rolle). */
function makeGuild({ id = newId(), name = 'Testserver', ownerId = newId() } = {}) {
  const guild = {
    id, name, ownerId, available: true, memberCount: 10, client,
    roles: { cache: new Collection(), fetch: async () => null },
    members: {
      cache: new Collection(),
      fetch: async (q) => {
        const uid = q?.user ?? q;
        if (uid === undefined) return guild.members.cache;
        if (!guild.members.cache.has(uid)) throw apiError(10007);
        return guild.members.cache.get(uid);
      },
    },
    channels: {
      cache: new Collection(),
      fetch: async () => null,
      create: async (o) => makeChannel(guild, { name: o.name, type: o.type, parentId: o.parent }),
    },
    bans: { create: async (...a) => { guild.banned = a; }, remove: async () => {} },
  };
  guild.roles.everyone = { id };
  const top = makeRole(guild, { name: 'Bot', position: 100 });
  guild.members.me = makeMember(guild, { id: client.user.id, username: 'Bot', perms: [PermissionsBitField.Flags.Administrator], roles: [top], bot: true });
  client.guilds.cache.set(id, guild);
  // Fremdschlüssel: Server + Einstellungen anlegen
  require('../src/database/models/guilds').upsertFromGuild(guild);
  require('../src/database/models/settings').ensure(id);
  return guild;
}

const tick = (ms = 0) => new Promise((r) => { setTimeout(r, ms); });

module.exports = { makeGuild, makeMember, makeRole, makeChannel, newId, apiError, client, tick, dir };
