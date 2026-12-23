'use strict';

/**
 * Platzhalter in Vorlagen ersetzen: fillTokens('Hallo {user}', { '{user}': '<@1>' }).
 *
 * Alles in EINEM Durchlauf mit Ersetzungs-Funktion, damit Nutzertexte wörtlich bleiben:
 *  - "$&", "$1" oder "$$" im Wert haben keine Sonderbedeutung (anders als bei replaceAll mit String),
 *  - ein Wert, der selbst wie ein Platzhalter aussieht (z. B. Nutzername "{server}"), wird nicht erneut ersetzt.
 */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function fillTokens(text, tokens) {
  const str = String(text ?? '');
  const keys = Object.keys(tokens || {}).filter(Boolean);
  if (!keys.length) return str;
  keys.sort((a, b) => b.length - a.length); // längster zuerst: {user.tag} vor {user}
  return str.replace(new RegExp(keys.map(escapeRe).join('|'), 'g'), (m) => String(tokens[m] ?? ''));
}

module.exports = { fillTokens };
