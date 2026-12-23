'use strict';
const { makeGuild, makeChannel, client, apiError } = require('./helpers');
const config = require('../config/config');
config.social.twitchClientId = 'id';
config.social.twitchClientSecret = 'secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const social = require('../src/database/models/social');
const service = require('../src/services/socialService');
const { safeText, assertPublicUrl, isPrivateIp } = require('../src/utils/safeFetch');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });
let n = 0;
function setup(platform, account = `konto${++n}`) {
  const guild = makeGuild();
  const channel = makeChannel(guild);
  client.channels.cache.set(channel.id, channel);
  const sub = social.create({ guildId: guild.id, platform, account, channelId: channel.id });
  return { guild, channel, sub, get: () => social.get(sub.id) };
}
const done = (s) => social.remove(s.sub.id);

test('SSRF-Schutz: interne Adressen werden abgelehnt', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1', '0.0.0.0', 'quatsch']) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '2606:4700::1111', '172.32.0.1']) assert.ok(!isPrivateIp(ip), ip);
  let hits = 0;
  const server = http.createServer((q, r) => { hits++; r.end('geheim'); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const { port } = server.address();
  for (const u of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://2130706433:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, 'file:///etc/passwd']) {
    await assert.rejects(safeText(u), /nicht erlaubt/, u);
    await assert.rejects(assertPublicUrl(u), /nicht erlaubt/, u);
  }
  assert.equal(hits, 0);
  server.close();
});

test('HTML-Entities in einem Durchgang', () => {
  assert.equal(service.decodeEntities('A &amp;lt; B &#x1F600; &#39;x&#39; &apos; &unknown; &#0;'), "A &lt; B 😀 'x' ' &unknown; &#0;");
});

test('Feed: Links und Bilder werden bereinigt', () => {
  const xml = '<rss><channel><title>T</title><item><title><![CDATA[A & B]]></title><link>https://x.de/?a=1&amp;b=2</link><guid>g1</guid><enclosure type="image/png" url="/b.png?x=1&amp;y=2"/><pubDate>kaputt</pubDate></item></channel></rss>';
  const item = service.parseLatestFeedItem(xml, 'https://x.de/feed');
  assert.deepEqual(item, { id: 'g1', title: 'A & B', url: 'https://x.de/?a=1&b=2', publishedAt: null, image: 'https://x.de/b.png?x=1&y=2' });
  const bad = service.parseLatestFeedItem('<rss><item><title>x</title><link>javascript:alert(1)</link></item></rss>', 'https://x.de/feed');
  assert.equal(bad.url, 'https://x.de/feed');
});

test('Twitch: Aussetzer der API meldet denselben Stream nicht noch einmal', async () => {
  const s = setup('twitch');
  let mode = 'live';
  globalThis.fetch = async (url) => {
    if (url.includes('oauth2')) return json({ access_token: 't', expires_in: 9999 });
    if (url.includes('/users')) return json({ data: [{ login: s.sub.account }] });
    if (mode === 'fehler') return json({ message: 'kaputt' }, 500);
    return json({ data: mode === 'live' ? [{ id: '77', user_login: s.sub.account, title: 'Hi' }] : [] });
  };
  await service.pollTwitch();
  assert.equal(s.channel.messagesSent.length, 1);
  for (mode of ['fehler', 'live', 'offline', 'live']) await service.pollTwitch();
  assert.equal(s.channel.messagesSent.length, 1);
  done(s);
});

test('Twitch: widerrufener Token wird erneuert; Discord-Störung holt die Meldung nach', async () => {
  const s = setup('twitch');
  let tokens = 0;
  let first = true;
  globalThis.fetch = async (url) => {
    if (url.includes('oauth2')) { tokens++; return json({ access_token: `t${tokens}`, expires_in: 9999 }); }
    if (first) { first = false; return json({ message: 'invalid token' }, 401); }
    if (url.includes('/users')) return json({ data: [] });
    return json({ data: [{ id: '1', user_login: s.sub.account, title: 'Hi' }] });
  };
  const send = s.channel.send;
  s.channel.send = async () => { throw Object.assign(new Error('503'), { status: 503 }); };
  await service.pollTwitch();
  assert.equal(tokens, 1);
  assert.equal(s.get().last_item_id, null);
  s.channel.send = send;
  await service.pollTwitch();
  assert.equal(s.channel.messagesSent.length, 1);
  done(s);
});

test('YouTube: gelöschtes neuestes Video meldet das vorherige nicht erneut', async () => {
  const s = setup('youtube');
  const entry = (id, minAgo) => `<entry><yt:videoId>${id}</yt:videoId><title>${id}</title><published>${new Date(Date.now() - minAgo * 60000).toISOString()}</published></entry>`;
  let feed = entry('a', 60);
  globalThis.fetch = async () => new Response(feed);
  await service.pollYouTube(); // Erstlauf: nur merken
  assert.equal(s.channel.messagesSent.length, 0);
  feed = entry('b', 10) + entry('a', 60);
  await service.pollYouTube();
  assert.equal(s.channel.messagesSent.length, 1);
  feed = entry('a', 60);
  await service.pollYouTube();
  assert.equal(s.channel.messagesSent.length, 1);
  done(s);
});

test('Fehler: Abstand wächst, Abo wird nicht nach 40 Minuten Ausfall abgeschaltet', async () => {
  const s = setup('youtube');
  globalThis.fetch = async () => { throw new Error('weg'); };
  await service.pollYouTube();
  await service.pollYouTube(); // noch nicht wieder fällig
  assert.equal(s.get().fail_count, 1);
  const now = Date.now();
  assert.ok(!service.isDue({ platform: 'youtube', fail_count: 3, last_checked_at: now - 30 * 60_000 }, now));
  assert.ok(service.isDue({ platform: 'youtube', fail_count: 3, last_checked_at: now - 41 * 60_000 }, now));
  assert.ok(service.isDue({ platform: 'rss', fail_count: 19, last_checked_at: now - 6 * 3600_000 }, now));
  assert.equal(s.get().enabled, 1);
  done(s);
});

test('Testmeldung zeigt Fehler statt „gesendet“', async () => {
  const s = setup('youtube');
  s.channel.send = async () => { throw apiError(50013, 'Missing Permissions'); };
  await assert.rejects(service.sendTest(s.sub), /Missing Permissions/);
  done(s);
});
