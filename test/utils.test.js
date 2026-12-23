'use strict';
require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDuration } = require('../src/utils/time');
const price = require('../src/utils/price');
const answers = require('../src/utils/answers');
const { fillTokens } = require('../src/utils/template');
const { validEmoji } = require('../src/utils/embeds');

const MIN = 60_000, H = 60 * MIN, D = 24 * H;

test('parseDuration: gängige Schreibweisen', () => {
  for (const [input, want] of [
    ['24h', D], ['1d 12h', 36 * H], ['1d12h', 36 * H], ['30m', 30 * MIN], ['90', 90 * MIN], ['45 sek', 45_000], ['1 Tag', D],
    ['2 Wochen', 14 * D], ['1 Monat', 30 * D], ['3 Stunden', 3 * H], ['1,5 h', 90 * MIN], ['1.5h', 90 * MIN],
    ['1 Tag, 3 Stunden und 5 Minuten', D + 3 * H + 5 * MIN], ['10 min.', 10 * MIN], ['1 year', 365 * D],
  ]) assert.equal(parseDuration(input), want, input);
});

test('parseDuration: Unverständliches ergibt null statt einer falschen Dauer', () => {
  for (const input of ['', null, undefined, 'abc', '5 äpfel', '1 tag 2 xyz', '0', '0h', 'morgen 5h']) assert.equal(parseDuration(input), null, String(input));
});

test('Preis: Zahlen und Mengen richtig lesen', () => {
  assert.equal(price.parsePrice('2.500 Gold'), 2500);
  assert.equal(price.parsePrice('0.125'), 0.125);
  assert.equal(price.parsePrice('14.2M'), 14_200_000);
  assert.equal(price.parsePrice('1.234,56 €'), 1234.56);
  assert.equal(price.parsePrice('Kostenlos'), null);
  for (const [t, n] of [['3', 3], ['3x', 3], ['3 Stück', 3], ['1.000', 1000], ['10k', 10_000], ['2,5', 2.5], ['viele', null]]) {
    assert.equal(price.parseQuantity(t), n, t);
  }
});

test('Preis: kürzt nur ohne Verlust', () => {
  assert.equal(price.formatPrice(14_200_000), '14.2M');
  assert.equal(price.formatPrice(1500), '1.5k');
  assert.equal(price.formatPrice(1797), '1797');
  assert.equal(price.formatPrice(17.97), '17.97');
  assert.equal(price.compute([{ prices: ['5,99 €'] }, { isQuantity: true, answer: '300' }]).total, '1797 €');
});

test('Antworten: lange Antworten werden nicht abgeschnitten', () => {
  const long = 'x'.repeat(3990) + 'ENDE';
  const parts = answers.split(answers.blocks([{ question: 'F', answer: long }]), 4000);
  assert.equal(parts.join('').replace(/[^xEND]/g, ''), long);
  for (const p of parts) assert.ok(p.length <= 4000);
  // sehr viele Zeilenumbrüche
  for (const p of answers.split(answers.blocks([{ question: 'F', answer: 'a\n'.repeat(1900) + 'b' }]), 4000)) assert.ok(p.length <= 4000);
});

test('Antworten: passt nichts ins erste Embed, landet alles in Fortsetzungen', () => {
  const parts = answers.split(['**A**\n> 1', '**B**\n> 2'], 5);
  assert.deepEqual(parts, ['', '**A**\n> 1\n\n**B**\n> 2']);
  assert.deepEqual(answers.split([], 5), []);
});

test('Platzhalter: Nutzertext bleibt wörtlich', () => {
  assert.equal(fillTokens('Hi {user}!', { '{user}': '$& $1 $$' }), 'Hi $& $1 $$!');
  assert.equal(fillTokens('{user} auf {server}', { '{user}': '{server}', '{server}': 'X' }), '{server} auf X');
  assert.equal(fillTokens('{user.tag}/{user}/{fremd}', { '{user}': 'a', '{user.tag}': 'b' }), 'b/a/{fremd}');
  assert.equal(fillTokens(null, { '{a}': 'b' }), '');
  assert.equal(fillTokens('{a}', { '{a}': undefined }), '');
});

test('Emoji-Prüfung', () => {
  for (const e of ['🎫', '❤️', '👍🏽', '👨‍👩‍👧', '🇩🇪', '1️⃣', '⏸️', '<:ok:123456789012345678>', '<a:ok:123456789012345678>', '🏴󠁧󠁢󠁥󠁮󠁧󠁿']) assert.ok(validEmoji(e), e);
  for (const e of ['', 'abc', '🎫abc', '🎫🎫', '<:ok:12>', ':smile:', '1']) assert.ok(!validEmoji(e), e);
});
