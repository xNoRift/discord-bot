'use strict';
const { makeGuild, makeMember, makeRole, makeChannel, tick } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/database/db');
const settings = require('../src/database/models/settings');
const tickets = require('../src/database/models/tickets');
const panels = require('../src/database/models/ticketPanels');
const service = require('../src/services/ticketService');
const channelDelete = require('../src/events/channelDelete');

const H = 3600_000;

function setup(auto = {}) {
  const guild = makeGuild();
  const support = makeRole(guild, { name: 'Support', position: 5 });
  const parent = makeChannel(guild, { type: 4, name: 'tickets' });
  settings.update(guild.id, { ticket_category_id: parent.id, ticket_support_role_id: support.id, ticket_spam_count: 0 });
  const panel = panels.createPanel({ guildId: guild.id, name: 'P' });
  panels.updatePanel(panel.id, { cfg: JSON.stringify({ auto }) });
  const cat = panels.createCategory({ panelId: panel.id, guildId: guild.id, label: 'Hilfe' });
  return { guild, support, parent, panel, cat, user: makeMember(guild, { username: 'anna' }), staff: makeMember(guild, { username: 'team', roles: [support] }) };
}
const age = (id, hours) => db.prepare('UPDATE tickets SET last_activity_at = ? WHERE id = ?').run(Date.now() - hours * H, id);

test('Doppelklick erzeugt trotz „max. 1“ nur ein Ticket', async () => {
  const { guild, user, cat } = setup();
  settings.update(guild.id, { ticket_max_per_user: 1 });
  const res = await Promise.allSettled([service.createTicket(guild, user, { categoryId: cat.id }), service.createTicket(guild, user, { categoryId: cat.id })]);
  assert.deepEqual(res.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  await assert.rejects(service.createTicket(guild, user, { categoryId: cat.id }), /Maximum: 1/);
  assert.equal(tickets.countOpenByUser(guild.id, user.id), 1);
});

test('ModMail-Tickets zählen nicht zum Ticket-Limit', () => {
  const { guild, user } = setup();
  tickets.createModmail({ guildId: guild.id, channelId: 'mm1', number: 1, openerId: user.id });
  assert.equal(tickets.countOpenByUser(guild.id, user.id), 0);
});

test('Schließen wartet nicht auf das Umbenennen; Wieder öffnen stellt Namen und Aktivität her', async () => {
  const { guild, user, staff, cat } = setup({ autoClose: { enabled: true, hours: 2 } });
  const { channel, ticket } = await service.createTicket(guild, user, { categoryId: cat.id });
  assert.equal(channel.name, 'ticket-anna');
  const realSetName = channel.setName;
  channel.setName = (n) => { channel.renames.push(n); return new Promise(() => {}); }; // Discord-Limit: hängt ewig
  await service.closeTicket(channel, staff);
  assert.equal(tickets.get(ticket.id).status, 'closed');
  assert.deepEqual(channel.renames, ['geschlossen-0001']);

  channel.setName = realSetName;
  channel.name = 'geschlossen-0001';
  age(ticket.id, 50);
  tickets.setAlerted(ticket.id, Date.now() - 40 * H);
  await service.reopenTicket(channel, staff);
  assert.equal(channel.name, 'ticket-anna');
  const row = tickets.get(ticket.id);
  assert.equal(row.alerted_at, null);
  assert.ok(Date.now() - row.last_activity_at < 5000);
  await service.autoCloseSweep();
  assert.equal(tickets.get(ticket.id).status, 'open');
});

test('Übernehmen eines alten Tickets wird nicht sofort wieder freigegeben', async () => {
  const { guild, user, staff, cat } = setup({ autoUnclaim: { enabled: true, hours: 2 } });
  const { channel, ticket } = await service.createTicket(guild, user, { categoryId: cat.id });
  age(ticket.id, 10);
  await service.claimTicket(channel, staff);
  await service.autoCloseSweep();
  assert.equal(tickets.get(ticket.id).claimed_by, staff.id);
  db.prepare('UPDATE tickets SET claimed_at = ? WHERE id = ?').run(Date.now() - 3 * H, ticket.id);
  await service.autoCloseSweep();
  assert.equal(tickets.get(ticket.id).claimed_by, null);
});

test('in Discord gelöschter Kanal schließt das Ticket ab', async () => {
  const { guild, user, cat } = setup();
  const { channel, ticket } = await service.createTicket(guild, user, { categoryId: cat.id });
  await channelDelete.execute(channel);
  assert.equal(tickets.get(ticket.id).status, 'deleted');
});

test('Abgleich beim Start – aber nicht, wenn der Server nicht erreichbar ist', async () => {
  const { guild, user, cat } = setup();
  const { channel, ticket } = await service.createTicket(guild, user, { categoryId: cat.id });
  guild.channels.cache.delete(channel.id);
  guild.available = false;
  assert.equal(await service.reconcileChannels(guild), 0);
  guild.available = true;
  assert.equal(await service.reconcileChannels(guild), 1);
  assert.equal(tickets.get(ticket.id).status, 'deleted');
});

test('doppeltes Löschen protokolliert nur einmal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, user, staff, cat } = setup();
  const { channel } = await service.createTicket(guild, user, { categoryId: cat.id });
  await service.deleteTicket(channel, staff);
  await service.deleteTicket(channel, staff);
  const n = db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE guild_id = ? AND type = 'ticket_delete'").get(guild.id).n;
  assert.equal(n, 1);
  t.mock.timers.tick(5000);
  assert.ok(channel.deleted);
});

test('nur der Ersteller darf bewerten', async () => {
  const { guild, user, staff, cat } = setup();
  const { ticket } = await service.createTicket(guild, user, { categoryId: cat.id });
  await assert.rejects(service.submitRating(guild, ticket.id, 5, staff), /Nur der Ersteller/);
  await service.submitRating(guild, ticket.id, 5, user);
});

test('Formular-Antworten kommen trotz langer Begrüßung vollständig an', async () => {
  const { guild, user, cat } = setup();
  panels.updateCategory(cat.id, { welcome_message: 'W'.repeat(3990) });
  const { channel } = await service.createTicket(guild, user, { categoryId: cat.id, answers: [{ question: 'Frage', answer: 'A'.repeat(900) }] });
  await tick();
  const all = channel.messagesSent.flatMap((m) => m.embeds ?? []).map((e) => e.data.description).join('');
  assert.ok(all.includes('A'.repeat(900)));
});

test('Formular öffnet sich auch bei Minimum > Maximum und doppelten Optionen', () => {
  const q = (o) => ({ id: 1, label: 'F', required: 1, options: [], ...o });
  const text = service.buildQuestionsModal('x', 'T', [q({ style: 'short', min_length: 50, max_length: 10 })]).toJSON();
  const input = text.components[0].components[0];
  assert.ok(input.min_length <= input.max_length);
  const rich = service.buildQuestionsModal('x', 'T', [q({ style: 'select', options: ['A', 'A', 'B'] })]).toJSON();
  assert.deepEqual(rich.components[0].component.options.map((o) => o.value), ['A', 'B']);
});
