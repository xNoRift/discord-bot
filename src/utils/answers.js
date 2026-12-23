'use strict';

const { L } = require('./i18n');

/**
 * Einheitliche Darstellung von Formular-Angaben in Discord-Embeds
 * (Ticket-Eröffnung, Bewerbung fürs Team, Bewerber-Chat):
 *
 *   **Frage**
 *   > Antwort
 *
 * Alles steht in der Embed-Beschreibung (bis 4096 Zeichen) – übersichtlicher als Felder.
 */

const CHUNK = 1800;

/** Antwort als Zitat, lange Antworten (Discord erlaubt 4000 Zeichen) in mehreren Stücken statt abgeschnitten. */
function quoteChunks(text) {
  const lines = String(text).split('\n').flatMap((l) => l.match(/[^]{1,1500}/g) || ['']);
  const chunks = [];
  let cur = '';
  for (const l of lines) {
    const line = `> ${l}`;
    if (cur && cur.length + line.length + 1 > CHUNK) {
      chunks.push(cur);
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  return [...chunks, cur];
}

/**
 * @param {{question?:string, answer?:string}[]} answers
 * @param {{ noAnswer?: string, question?: string, priced?: {total:string, detail:string}|null }} [o]
 * @returns {string[]}  ein Block pro Frage (sehr lange Antworten: mehrere) + Preis
 */
function blocks(answers, o = {}) {
  const out = (answers || []).flatMap((a) => {
    const q = String(a.question || o.question || L('Frage', 'Question')).slice(0, 200);
    const ans = a.answer && String(a.answer).trim() ? String(a.answer).trim() : o.noAnswer || L('*(keine Angabe)*', '*(no answer)*');
    const [first, ...rest] = quoteChunks(ans);
    return [`**${q}**\n${first}`, ...rest];
  });
  if (o.priced) out.push(`💰 **${L('Preis', 'Price')}:** __**${o.priced.total}**__${o.priced.detail ? ` · ${o.priced.detail}` : ''}`);
  return out;
}

/**
 * Blöcke auf Embed-Beschreibungen verteilen.
 * @param {string[]} list
 * @param {number} firstLimit  Platz im ersten Embed (dort steht meist noch Text davor)
 * @returns {string[]}  [erster Teil, ...Fortsetzungen] – leer, wenn es keine Angaben gibt.
 *   Passt schon der erste Block nicht mehr ins erste Embed, ist der erste Teil '' und alles steht in Fortsetzungen.
 */
function split(list, firstLimit = 4000) {
  const parts = [];
  let cur = '';
  let limit = Math.max(0, Math.min(4000, firstLimit));
  if (list.length && list[0].length > limit) {
    parts.push('');
    limit = 4000;
  }
  for (const b of list) {
    const next = cur ? `${cur}\n\n${b}` : b;
    if (next.length > limit && cur) {
      parts.push(cur);
      cur = b;
      limit = 4000;
    } else {
      cur = next;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

module.exports = { blocks, split };
