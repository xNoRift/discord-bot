'use strict';
const { makeGuild, makeMember, makeRole, makeChannel, newId, client, apiError, tick } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const settings = require('../src/database/models/settings');
const botConfig = require('../src/database/models/botConfig');
const tickets = require('../src/database/models/tickets');
const apps = require('../src/database/models/applications');
const counting = require('../src/database/models/countingGame');
const levels = require('../src/database/models/levels');
const moduleSettings = require('../src/database/models/moduleSettings');
const modmail = require('../src/services/modmailService');
const appService = require('../src/services/applicationService');
const flow = require('../src/services/applicationFlowService');
const levelService = require('../src/services/levelService');
const countingService = require('../src/services/countingService');

function msg(author, channel, content, extra = {}) {
  const m = { author, channel, channelId: channel.id, content, attachments: new Map(), reactions: [], replies: [], react: async (e) => { m.reactions.push(e); }, reply: async (p) => { m.replies.push(p); }, ...extra };
  return m;
}

function modmailSetup() {
  const guild = makeGuild();
  const parent = makeChannel(guild, { type: 4 });
  botConfig.update({ modmail_enabled: 1, modmail_guild_id: guild.id, modmail_category_id: parent.id });
  const dm = makeChannel(guild, { type: 1 });
  guild.channels.cache.delete(dm.id);
  client.channels.cache.set(dm.id, dm);
  client.channels.fetch = async (id) => client.channels.cache.get(id) ?? null;
  const id = newId();
  const user = { id, tag: 'anna', username: 'anna', displayAvatarURL: () => 'https://cdn.example/a.png', createDM: async () => dm };
  return { guild, dm, user };
}

test('ModMail: schnell geschickte Nachrichten landen alle im selben Ticket', async () => {
  const { guild, dm, user } = modmailSetup();
  await Promise.all(['eins', 'zwei', 'drei'].map((t) => modmail.relayDmToChannel(msg(user, dm, t))));
  const channels = [...guild.channels.cache.values()].filter((c) => c.name.startsWith('modmail-'));
  assert.equal(channels.length, 1);
  const texts = channels[0].messagesSent.map((m) => m.embeds[0].data.description);
  assert.deepEqual(texts.slice(1), ['eins', 'zwei', 'drei']);
});

test('ModMail: nicht zustellbare Antwort wird dem Team angezeigt', async () => {
  const { guild, dm, user } = modmailSetup();
  await modmail.relayDmToChannel(msg(user, dm, 'hallo'));
  const t = tickets.findActiveModmailForUser(user.id);
  const channel = guild.channels.cache.get(t.channel_id);
  const staff = makeMember(guild);
  const ok = msg(staff.user, channel, 'Antwort', { member: staff });
  await modmail.relayChannelToDm(ok);
  assert.deepEqual(ok.reactions, ['📨']);
  dm.send = async () => { throw apiError(50007); };
  const bad = msg(staff.user, channel, 'Antwort', { member: staff });
  await modmail.relayChannelToDm(bad);
  assert.deepEqual(bad.reactions, ['⚠️']);
  assert.equal(bad.replies.length, 1);
});

function appSetup() {
  const guild = makeGuild();
  const parent = makeChannel(guild, { type: 4 });
  settings.update(guild.id, { application_enabled: 1, application_chat_category_id: parent.id, bot_language: 'en' });
  const type = apps.createType({ guildId: guild.id, name: 'Mod' });
  return { guild, type, member: makeMember(guild) };
}

test('Bewerbung: Auswahl-Frage ohne Optionen lässt sich beantworten', () => {
  assert.deepEqual(flow.validate({ style: 'choice', options: [], required: 1 }, 'egal'), { value: 'egal' });
  assert.ok(flow.validate({ style: 'choice', options: ['A'], required: 1 }, 'egal').error);
  assert.deepEqual(flow.validate({ style: 'choice', options: ['A'], required: 1 }, 'a'), { value: 'A' });
});

test('Bewerbung per DM läuft in der Sprache des Servers', async () => {
  const { guild, type, member } = appSetup();
  apps.addQuestion({ typeId: type.id, label: 'Age?', style: 'number', required: true, minLength: 16 });
  apps.createSession({ guildId: guild.id, typeId: type.id, userId: member.id, timeLimitMin: 5 });
  const sent = [];
  const user = { id: member.id, tag: 'x', send: async (p) => { sent.push(p); } };
  assert.equal(await flow.handleDm({ author: user, content: '3' }), true);
  assert.equal(sent[0].embeds[0].data.description, 'The number must be at least 16.');
  await flow.handleDm({ author: user, content: 'cancel' });
  assert.equal(sent[1].embeds[0].data.description, 'You can start again at any time.');
});

test('Bewerbung: zwei Klicks auf „Chat“ öffnen nur einen Chat', async () => {
  const { guild, type, member } = appSetup();
  const app = apps.createApplication({ guildId: guild.id, typeId: type.id, typeName: 'Mod', userId: member.id, userTag: 'x', answers: [], source: 'dm' });
  const [a, b] = await Promise.all([appService.openChat(guild, app, member), appService.openChat(guild, app, member)]);
  assert.equal(a.channel.id, b.channel.id);
});

test('Bewerbungs-Panel: mehr als 25 Buttons werden zum Menü', () => {
  const types = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `T${i}` }));
  const p = appService.buildPanelMessage({ panel_type: 'button' }, types);
  assert.equal(p.components.length, 2);
  assert.equal(p.components[0].components[0].data.custom_id, 'app:pick:0');
});

test('Zähl-Spiel: das Panel zeigt am Ende den letzten Stand', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const guild = makeGuild();
  const channel = makeChannel(guild);
  counting.update(guild.id, { enabled: 1, channel_id: channel.id });
  const panel = await countingService.postPanel(guild).catch(async () => null);
  assert.ok(panel);
  const users = [makeMember(guild), makeMember(guild)];
  for (let i = 1; i <= 4; i++) await countingService.handleMessage(msg(users[i % 2].user, channel, String(i), { guild, inGuild: () => true }));
  t.mock.timers.tick(5000);
  t.mock.timers.reset();
  await tick(5);
  assert.match(panel.edits.at(-1).embeds[0].data.description, /`5`/);
});

test('Level: Sprachzeit wird zwischendurch gutgeschrieben', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const guild = makeGuild();
  moduleSettings.update(guild.id, 'levels', { enabled: true, voiceXp: true, voiceXpPerMinute: 2 });
  const member = makeMember(guild);
  guild.voiceStates = { cache: new Map([[member.id, { id: member.id, channelId: 'v', member }]]) };
  const fake = { guilds: { cache: new Map([[guild.id, guild]]) } };
  await levelService.voiceSweep(fake); // Start: saß schon im Kanal
  t.mock.timers.tick(10.5 * 60_000);
  await levelService.voiceSweep(fake);
  assert.equal(levels.get(guild.id, member.id).xp, 20);
  t.mock.timers.tick(1.5 * 60_000);
  await levelService.onVoice({ guild, member, channelId: 'v' }, { guild, member, channelId: null });
  assert.equal(levels.get(guild.id, member.id).xp, 24);
});
