'use strict';
const { makeGuild, makeMember, makeRole, makeChannel, client } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const moduleSettings = require('../src/database/models/moduleSettings');
const settings = require('../src/database/models/settings');
const levels = require('../src/database/models/levels');
const protection = require('../src/services/protectionService');
const moderation = require('../src/services/moderationService');
const messageCreate = require('../src/events/messageCreate');
const messageUpdate = require('../src/events/messageUpdate');
const guildMemberAdd = require('../src/events/guildMemberAdd');


function message(guild, member, content, channel = makeChannel(guild)) {
  const m = {
    content, guild, guildId: guild.id, channel, channelId: channel.id, member, author: member.user, client, deleted: false,
    inGuild: () => true, delete: async () => { m.deleted = true; },
  };
  return m;
}
const setup = (cfg) => {
  const guild = makeGuild();
  moduleSettings.update(guild.id, 'protection', { enabled: true, ...cfg });
  return { guild, member: makeMember(guild) };
};

test('Link-Filter: Whitelist lässt sich nicht austricksen', async () => {
  const { guild, member } = setup({ blockLinks: true, linkWhitelist: 'youtube.com, https://www.twitch.tv/' });
  const blocked = async (t) => { const m = message(guild, member, t); await protection.onMessage(m); return m.deleted; };
  for (const t of ['https://evil.com', 'https://evil.com?x=.youtube.com', 'https://evil.com#.youtube.com', 'https://youtube.com@evil.com/a', 'https://notyoutube.com', 'ok https://youtube.com/a und http://evil.com']) {
    assert.equal(await blocked(t), true, t);
  }
  for (const t of ['https://youtube.com/watch?v=1', 'https://www.youtube.com', 'https://m.youtube.com:443/x', 'https://twitch.tv/abc', 'kein link']) {
    assert.equal(await blocked(t), false, t);
  }
});

test('gelöschte Nachrichten geben kein XP', async () => {
  const { guild, member } = setup({ blockInvites: true });
  moduleSettings.update(guild.id, 'levels', { enabled: true, cooldownSec: 0 });
  await messageCreate.execute(message(guild, member, 'discord.gg/abc'));
  assert.ok(!levels.get(guild.id, member.id)?.xp);
  await messageCreate.execute(message(guild, member, 'hallo'));
  assert.ok(levels.get(guild.id, member.id).xp > 0);
});

test('Link per Bearbeiten nachgereicht wird entfernt', async () => {
  const { guild, member } = setup({ blockLinks: true });
  const old = message(guild, member, 'hallo');
  const neu = message(guild, member, 'https://evil.com');
  await messageUpdate.execute(old, neu);
  assert.ok(neu.deleted);
  const same = message(guild, member, 'hallo');
  await messageUpdate.execute(old, same);
  assert.ok(!same.deleted);
});

test('beim Beitritt gekickt: keine Auto-Rolle, keine Begrüßung', async () => {
  const { guild } = setup({ minAccountAgeDays: 7, accountAgeAction: 'kick' });
  const role = makeRole(guild);
  const channel = makeChannel(guild);
  settings.update(guild.id, { autorole_ids: role.id, welcome_enabled: 1, welcome_channel_id: channel.id });
  const fresh = makeMember(guild);
  fresh.user.createdTimestamp = Date.now();
  await guildMemberAdd.execute(fresh);
  assert.equal(fresh.calls[0][0], 'kick');
  assert.ok(!fresh.roles.cache.has(role.id));
  assert.equal(channel.messagesSent.length, 0);
  const old = makeMember(guild);
  await guildMemberAdd.execute(old);
  assert.ok(old.roles.cache.has(role.id));
  assert.equal(channel.messagesSent.length, 1);
});

test('Moderatoren können Gleich- und Höherrangige nicht bestrafen', async () => {
  const guild = makeGuild();
  const low = makeRole(guild, { position: 1 });
  const mid = makeRole(guild, { position: 5 });
  const mod = makeMember(guild, { roles: [mid] });
  const peer = makeMember(guild, { roles: [mid] });
  const user = makeMember(guild, { roles: [low] });
  const kick = (moderator, target) => moderation.act(guild, { action: 'kick', userId: target.id, moderator });
  await assert.rejects(kick(mod, peer), /gleiche oder eine höhere Rolle/);
  await assert.rejects(moderation.warn(guild, { userId: peer.id, moderatorId: mod.id, moderator: mod }), /gleiche oder/);
  await assert.rejects(kick(mod, mod), /nicht selbst/);
  await kick(mod, user);
  assert.ok(user.calls.some((c) => c[0] === 'kick'));
  const owner = makeMember(guild, { id: guild.ownerId });
  await kick(owner, peer); // Inhaber darf immer
  await moderation.act(guild, { action: 'kick', userId: mod.id }); // Dashboard: ohne Rollenvergleich
});

test('Timeout aufheben geht auch bei ignorierten Rollen', async () => {
  const guild = makeGuild();
  const role = makeRole(guild);
  moduleSettings.update(guild.id, 'moderation', { ignoredRoleIds: role.id });
  const m = makeMember(guild, { roles: [role] });
  await assert.rejects(moderation.act(guild, { action: 'timeout', userId: m.id }), /ignorierte Rolle/);
  await moderation.act(guild, { action: 'untimeout', userId: m.id });
  assert.equal(m.calls.at(-1)[1], null);
});
