'use strict';
const { makeGuild, makeMember, makeChannel, makeRole, newId, client, apiError } = require('./helpers');
const { PermissionsBitField, Collection } = require('discord.js');
const config = require('../config/config');
Object.assign(config.discord, { clientId: '1', clientSecret: 's' });
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../dashboard/server');
const db = require('../src/database/db');
const apiRouter = require('../dashboard/routes/api');

const F = PermissionsBitField.Flags;
const realFetch = globalThis.fetch;
let base;
let server;
client.isReady = () => true;

/** Discord-OAuth vortäuschen; Anfragen an das Dashboard selbst laufen normal. */
let oauthUser = null;
let oauthGuilds = [];
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('https://discord.com')) return realFetch(url, opts);
  if (String(url).endsWith('/token')) return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 9999 });
  if (String(url).endsWith('/guilds')) return oauthGuilds ? Response.json(oauthGuilds) : new Response('', { status: 401 });
  return Response.json(oauthUser);
};

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => { server.once('listening', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });

/** Kleiner Browser: merkt sich Cookies und das CSRF-Token. */
function browser() {
  let cookie = '';
  const b = {
    csrf: '',
    async req(path, { method = 'GET', body } = {}) {
      const res = await realFetch(base + path, {
        method, redirect: 'manual',
        headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), ...(b.csrf ? { 'x-csrf-token': b.csrf } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return res;
    },
    async login(user) {
      oauthUser = { id: user.id, username: user.user?.username ?? 'x' };
      const r = await b.req('/auth/discord');
      const state = new URL(r.headers.get('location')).searchParams.get('state');
      const done = await b.req(`/auth/discord/callback?code=c&state=${state}`);
      const html = await (await b.req('/servers')).text();
      b.csrf = html.match(/csrf[^>]*content="([a-f0-9]+)"/i)?.[1] ?? '';
      return done;
    },
  };
  return b;
}

function setup() {
  const guild = makeGuild();
  makeChannel(guild);
  makeRole(guild);
  guild.icon = null;
  guild.emojis = { cache: new Collection() };
  guild.voiceStates = { cache: new Map() };
  const admin = makeMember(guild, { perms: [F.ManageGuild] });
  oauthGuilds = [{ id: guild.id, name: guild.name, permissions: String(F.ManageGuild) }];
  return { guild, admin };
}

test('Login führt zur ursprünglich gewünschten Seite zurück', async () => {
  const { guild, admin } = setup();
  const b = browser();
  const r = await b.req(`/dashboard/${guild.id}/tickets`);
  assert.equal(r.headers.get('location'), '/login');
  assert.equal((await b.login(admin)).headers.get('location'), `/dashboard/${guild.id}/tickets`);
  assert.equal((await browser().login(admin)).headers.get('location'), '/servers');
});

test('statische Dateien und /health legen keine Sessions an', async () => {
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
  const before = count();
  assert.equal((await realFetch(`${base}/health`)).status, 200);
  const css = require('node:fs').readdirSync('dashboard/public/css')[0];
  assert.equal((await realFetch(`${base}/static/css/${css}`)).status, 200);
  assert.equal(count(), before);
});

test('alle Seiten und lesenden API-Routen antworten ohne Serverfehler', async () => {
  const { guild, admin } = setup();
  config.ownerIds.push(admin.id);
  const b = browser();
  await b.login(admin);
  const pages = ['', '/messages', '/welcome', '/rules', '/music', '/tempvoice', '/games', '/tickets', '/giveaways', '/applications', '/moderation', '/statistics', '/commands', '/settings', '/logs', '/suggestions', '/social', '/protection', '/levels', '/clubs', '/impressum', '/datenschutz', '/support', '/voicesupport', '/members', '/structure', '/tickets/1/transcript'];
  for (const p of pages) {
    const r = await b.req(`/dashboard/${guild.id}${p}`);
    assert.equal(r.status, 200, p);
  }
  const bad = [];
  for (const layer of apiRouter.stack) {
    if (!layer.route?.methods.get) continue;
    const path = layer.route.path.replace(':guildId', guild.id).replace(':userId', admin.id).replace(':roleId', guild.id).replace(':module', 'levels').replace(':group', 'tickets').replace(/:\w+/g, '1');
    const r = await b.req(`/api${path}`);
    if (r.status >= 500) bad.push(`${path} -> ${r.status} ${await r.text()}`);
  }
  config.ownerIds.pop();
  assert.deepEqual(bad, []);
});

test('Änderungen brauchen ein CSRF-Token', async () => {
  const { guild, admin } = setup();
  const b = browser();
  await b.login(admin);
  assert.ok(b.csrf);
  const token = b.csrf;
  b.csrf = '';
  assert.equal((await b.req(`/api/guilds/${guild.id}/settings`, { method: 'PATCH', body: {} })).status, 403);
  b.csrf = token;
  assert.equal((await b.req(`/api/guilds/${guild.id}/settings`, { method: 'PATCH', body: {} })).status, 200);
});

test('kein Zugriff auf fremde Server; entzogene Rechte wirken trotz alter Discord-Liste', async (t) => {
  const { guild, admin } = setup();
  const other = makeGuild();
  const b = browser();
  await b.login(admin);
  assert.equal((await b.req(`/api/guilds/${guild.id}/overview`)).status, 200);
  assert.equal((await b.req(`/api/guilds/${other.id}/overview`)).status, 403);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  admin.permissions = new PermissionsBitField([]);
  oauthGuilds = null; // App in Discord widerrufen
  assert.equal((await b.req(`/api/guilds/${guild.id}/overview`)).status, 403);
});

test('Discord-Störung: die gespeicherte Serverliste gilt höchstens eine Stunde', async (t) => {
  const { guild, admin } = setup();
  const access = require('../dashboard/services/guildAccess');
  await browser().login(admin);
  guild.members.fetch = async () => { throw apiError(0, 'weg'); };
  oauthGuilds = null;
  assert.equal(await access.userCanManageGuild(admin.id, guild.id), true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30 * 60_000 });
  assert.equal(await access.userCanManageGuild(admin.id, guild.id), true);
  t.mock.timers.tick(31 * 60_000);
  assert.equal(await access.userCanManageGuild(admin.id, guild.id), false);
  assert.equal(await access.userCanManageGuild(newId(), guild.id), false);
});

test('Eingaben: Emoji nicht abschneiden, Grenzen prüfen, keine Objekte in Einstellungen', async () => {
  const { guild, admin } = setup();
  const b = browser();
  await b.login(admin);
  const api = async (path, method, body) => {
    const r = await b.req(`/api/guilds/${guild.id}${path}`, { method, body });
    return { status: r.status, data: await r.json() };
  };
  const emoji = '<:super:123456789012345678>';
  assert.equal((await api('/games/counting', 'POST', { reactEmoji: emoji })).data.reactEmoji, emoji);
  assert.equal((await api('/games/counting', 'POST', { reactEmoji: 'abc' })).status, 400);
  assert.equal((await api('/settings', 'PATCH', { ticket_panel_title: { a: 1 } })).status, 200);

  const type = (await api('/application-types', 'POST', { name: 'Mod' })).data;
  const q = await api(`/application-types/${type.id}/questions`, 'POST', { label: 'Alter', style: 'number', minLength: 20, maxLength: 10 });
  assert.equal(q.status, 400);

  const panel = (await api('/ticket-panels', 'POST', { name: 'P' })).data;
  const patched = await api(`/ticket-panels/${panel.id}`, 'PATCH', { name: '', title: 'x'.repeat(500) });
  assert.equal(patched.data.name, 'P');
  assert.equal(patched.data.title.length, 256);
});

test('Clubs, Sender, Interface-Kanal: ungültige Eingaben werden abgelehnt', async () => {
  const { guild, admin } = setup();
  const b = browser();
  await b.login(admin);
  const api = async (path, method, body) => {
    const r = await b.req(`/api/guilds/${guild.id}${path}`, { method, body });
    return { status: r.status, data: await r.json() };
  };
  require('../src/database/models/moduleSettings').update(guild.id, 'clubs', { enabled: true, createRole: true, createChannel: false });
  let roleName;
  guild.roles.create = async (o) => { roleName = o.name; return makeRole(guild, { name: o.name }); };
  const emoji = '<:super:123456789012345678>';
  const club = await api('/clubs', 'POST', { name: 'Adler', emoji, leaderId: admin.id });
  assert.equal(club.status, 200, JSON.stringify(club.data));
  assert.equal(club.data.emoji, emoji);
  assert.equal(roleName, 'Adler');
  assert.equal((await api(`/clubs/${club.data.id}`, 'PATCH', { emoji: 'kein emoji' })).status, 400);

  assert.equal((await api('/music/stations', 'POST', { name: 'X', url: 'http://127.0.0.1:3000/' })).status, 400);
  assert.equal((await api('/music/stations', 'POST', { name: 'X', url: 'http://8.8.8.8/radio' })).status, 200);
  assert.equal((await api('/tempvoice/post-interface', 'POST', { channelId: '123456789012345678' })).status, 400);
});

test('Große Uploads werden ohne Anmeldung gar nicht erst eingelesen', async () => {
  const { guild, admin } = setup();
  const big = { data: 'A'.repeat(300 * 1024) };
  assert.equal((await browser().req(`/api/guilds/${guild.id}/uploads`, { method: 'POST', body: big })).status, 401);
  const b = browser();
  await b.login(admin);
  const r = await b.req(`/api/guilds/${guild.id}/uploads`, { method: 'POST', body: big });
  assert.equal(r.status, 400); // eingelesen, aber kein Bild
});

test('Alle Slash-Commands haben eine englische Beschreibung', () => {
  const en = require('../src/locales/commands.json');
  const { collectFiles } = require('../src/handlers/loaders');
  const missing = [];
  const walk = (o) => {
    if (/[a-z]{3}/i.test(o.description || '') && !en[o.description] && !Object.values(en).includes(o.description)) missing.push(o.description);
    if (en[o.description]) assert.ok(en[o.description].length <= 100);
    (o.options || []).forEach(walk);
  };
  for (const f of collectFiles(require('node:path').join(__dirname, '../src/commands'))) walk(require(f).data.toJSON());
  assert.deepEqual(missing, []);
});
