'use strict';
const { makeGuild, makeMember, makeRole, makeChannel, apiError } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const giveaways = require('../src/database/models/giveaways');
const tempRoles = require('../src/database/models/temporaryRoles');
const service = require('../src/services/giveawayService');
const roleService = require('../src/services/temporaryRoleService');

const all = [];

async function setup(data = {}) {
  const guild = makeGuild();
  const channel = makeChannel(guild);
  const g = await service.createGiveaway(guild, { prize: 'Preis', durationMs: 3600_000, winnerCount: 1, channelId: channel.id, ...data });
  all.push(g.id);
  return { guild, channel, g };
}

test('gleichzeitiges Beenden lost nur einmal aus', async () => {
  const { guild, channel, g } = await setup();
  for (let i = 0; i < 20; i++) giveaways.addEntry(g.id, makeMember(guild).id);
  const [a, b] = await Promise.all([service.endGiveaway(g.id), service.endGiveaway(g.id, { reason: 'manual' })]);
  assert.equal(a.winners_json, b.winners_json);
  assert.equal(giveaways.getWinnerHistory(g.id).length, 1);
  assert.equal(channel.messagesSent.length, 2); // Giveaway + eine Gewinner-Nachricht
});

test('wer den Server verlassen hat, gewinnt nicht', async () => {
  const { guild, g } = await setup({ winnerCount: 3 });
  const stay = makeMember(guild).id;
  giveaways.addEntry(g.id, stay);
  for (let i = 1; i <= 10; i++) giveaways.addEntry(g.id, `9000000000000000${i}`);
  const ended = await service.endGiveaway(g.id);
  assert.deepEqual(JSON.parse(ended.winners_json), [stay]);
});

test('Server nicht erreichbar: Auslosung wird verschoben', async () => {
  const { guild, g } = await setup();
  giveaways.addEntry(g.id, makeMember(guild).id);
  guild.available = false;
  assert.equal((await service.endGiveaway(g.id)).ended, 0);
  await assert.rejects(service.endGiveaway(g.id, { reason: 'manual' }), /nicht erreichbar/);
  guild.available = true;
  assert.equal(JSON.parse((await service.endGiveaway(g.id)).winners_json).length, 1);
});

test('beendete Giveaways lassen sich nicht abbrechen, abgebrochene nicht neu auslosen', async () => {
  const { g } = await setup();
  await service.endGiveaway(g.id);
  await assert.rejects(service.cancelGiveaway(g.id), /bereits beendet/);
  const second = await setup();
  await service.cancelGiveaway(second.g.id);
  await assert.rejects(service.rerollGiveaway(second.g.id), /Abgebrochene/);
});

test('schlägt das Posten fehl, bleibt kein Geister-Giveaway aktiv', async () => {
  const guild = makeGuild();
  const channel = makeChannel(guild);
  channel.send = async () => { throw apiError(50013); };
  await assert.rejects(service.createGiveaway(guild, { prize: 'x', durationMs: 60_000, winnerCount: 1, channelId: channel.id }));
  assert.equal(giveaways.listActive(guild.id).length, 0);
});

test('Gewinnerliste bleibt unter dem Discord-Limit', () => {
  const ids = Array.from({ length: 300 }, (_, i) => String(100000000000000000n + BigInt(i)));
  const s = service.winnerList(ids);
  assert.ok(s.length <= 1024);
  const shown = (s.match(/<@/g) || []).length;
  assert.ok(s.endsWith(`+${300 - shown}`));
  assert.equal(service.winnerList(['1', '2']), '<@1>, <@2>');
});

test('temporäre Rolle: Fehler beim Entfernen wird wiederholt statt abgehakt', async () => {
  const guild = makeGuild();
  const role = makeRole(guild, { position: 2 });
  const member = makeMember(guild, { roles: [role] });
  const row = tempRoles.create({ userId: member.id, guildId: guild.id, roleId: role.id, durationMs: -5000 });
  const remove = member.roles.remove;
  member.roles.remove = async () => { throw apiError(0, 'Discord down'); };
  await roleService.removeExpired(row.id);
  assert.equal(tempRoles.get(row.id).removed, 0);
  member.roles.remove = remove;
  await roleService.removeExpired(row.id);
  assert.equal(tempRoles.get(row.id).removed, 1);
  assert.ok(!member.roles.cache.has(role.id));
});

test('temporäre Rolle: Mitglied weg -> Eintrag abgehakt', async () => {
  const guild = makeGuild();
  const role = makeRole(guild, { position: 2 });
  const row = tempRoles.create({ userId: '80000000000000001', guildId: guild.id, roleId: role.id, durationMs: -5000 });
  await roleService.removeExpired(row.id);
  assert.equal(tempRoles.get(row.id).removed, 1);
});
