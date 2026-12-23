'use strict';
const { makeGuild, tick } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const music = require('../src/services/musicService');
const voiceState = require('../src/events/voiceStateUpdate');

/** Session mit nachgebautem Player: stop() meldet wie der echte sofort „Idle“. */
function session(titles, { played = 5000 } = {}) {
  const s = new music.Session(makeGuild());
  const status = { status: 'idle' };
  s.killed = [];
  s.announced = [];
  s._announce = (t) => s.announced.push(t);
  s._sendOrUpdatePanel = async () => {};
  s._updatePanelIdle = async () => {};
  s.player = {
    state: status,
    play: () => { status.status = 'playing'; },
    stop: () => { if (status.status === 'idle') return; status.status = 'idle'; s._onIdle(); },
  };
  s._createResource = async (t) => {
    await t.wait;
    return { resource: { playbackDuration: played }, cleanup: () => s.killed.push(t.title) };
  };
  s.queue = titles.map((t) => (typeof t === 'string' ? { title: t } : t));
  s.end = async () => { status.status = 'idle'; s._onIdle(); await tick(); };
  return s;
}
test.afterEach(() => { for (const s of music.sessions.values()) s.destroy(); });

test('Skip trotz Wiederholung geht zum nächsten Titel', async () => {
  const s = session(['A', 'B']);
  await s._next();
  s.loop = true;
  await s.end();
  assert.equal(s.current.title, 'A'); // normales Ende -> Wiederholung
  s.skip();
  await tick();
  assert.equal(s.current.title, 'B');
  s.destroy();
});

test('Skip während des Ladens verwirft den Titel und beendet seine Prozesse', async () => {
  let ready;
  const s = session([{ title: 'langsam', wait: new Promise((r) => { ready = r; }) }, 'B']);
  const loading = s._next();
  s.skip();
  await tick();
  assert.equal(s.current.title, 'B');
  ready();
  await loading;
  assert.equal(s.current.title, 'B');
  assert.deepEqual(s.killed, ['langsam']);
  s.destroy();
  assert.deepEqual(s.killed, ['langsam', 'B']);
});

test('Player-Fehler überspringt nur einen Titel', async () => {
  const s = new music.Session(makeGuild());
  const real = s.player;
  s._announce = () => {};
  s._updatePanelIdle = async () => {};
  s._sendOrUpdatePanel = async () => {};
  s._createResource = async () => ({ resource: { playbackDuration: 5000 }, cleanup: () => {} });
  real.play = () => {};
  s.queue = [{ title: 'A' }, { title: 'B' }, { title: 'C' }];
  await s._next();
  real.emit('error', new Error('x')); // discord.js meldet erst den Fehler, dann „Idle“
  real.emit('idle');
  await tick();
  assert.equal(s.current.title, 'B');
  s.destroy();
});

test('toter Stream mit Wiederholung startet nicht endlos neu', async () => {
  const s = session(['tot'], { played: 0 });
  await s._next();
  s.loop = true;
  await s.end();
  assert.equal(s.current, null);
  assert.equal(s.announced.length, 1);
  s.destroy();
});

test('Links: nur echtes YouTube zählt als YouTube, interne Adressen sind verboten', async () => {
  for (const u of ['https://youtu.be/x', 'https://www.youtube.com/watch?v=1', 'https://music.youtube.com/x']) assert.ok(music.isYouTubeUrl(u), u);
  for (const u of ['http://127.0.0.1/?youtube.com', 'https://youtube.com.evil.de/', 'https://notyoutube.com']) assert.ok(!music.isYouTubeUrl(u), u);
  await assert.rejects(music.resolveTracks('1', 'http://127.0.0.1:3000/x', null), /nicht erlaubt/);
  await assert.rejects(music.resolveTracks('1', 'http://169.254.169.254/?youtube.com', null), /nicht erlaubt/);
});

test('gewollter Kanalwechsel beendet die Musik nicht, Verschieben durch andere schon', async () => {
  const guild = makeGuild();
  const s = new music.Session(guild);
  music.sessions.set(guild.id, s);
  s._updatePanelIdle = async () => {};
  s.voiceChannelId = 'neu';
  const move = (to) => voiceState.execute({ guild, channelId: 'alt', id: '999' }, { guild, channelId: to, id: '999' }, { user: { id: '999' } });
  await move('neu');
  assert.ok(!s.destroyed);
  await move('woanders');
  assert.ok(s.destroyed);
});
