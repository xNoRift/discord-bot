'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

/**
 * Abruf von Links, die Nutzer eingegeben haben (Feeds, Radio-Streams …).
 * Ohne Schutz könnte jemand mit „http://127.0.0.1:…“ oder „http://169.254.169.254/…“ den Server des Bots
 * oder dessen internes Netz abfragen. Deshalb: nur http(s), nur öffentliche Adressen (geprüft bei der
 * tatsächlich benutzten IP, also auch nach Weiterleitungen und DNS-Tricks), begrenzte Größe und Dauer.
 */
const blocked = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) blocked.addSubnet(addr, bits, 'ipv6');

function isPrivateIp(ip) {
  const family = net.isIP(ip);
  if (!family) return true;
  if (family === 4) return blocked.check(ip, 'ipv4');
  // IPv4 in IPv6 verpackt (::ffff:127.0.0.1 bzw. ::ffff:7f00:1): BlockList prüft dafür die IPv4-Regeln mit
  return blocked.check(ip, 'ipv6');
}

const refused = () => Object.assign(new Error('Diese Adresse ist nicht erlaubt.'), { code: 'EBLOCKED' });

/** DNS-Auflösung, die interne Adressen ablehnt – wird direkt von der Verbindung benutzt. */
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) return callback(refused());
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

function parseUrl(input, base) {
  let url;
  try { url = new URL(input, base); } catch { throw new Error('Ungültiger Link.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refused();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isPrivateIp(host)) throw refused(); // bei reinen IPs gibt es keine DNS-Abfrage
  return url;
}

/** Wirft, wenn der Link auf eine interne Adresse zeigt (für Programme, die selbst laden: ffmpeg, yt-dlp). */
async function assertPublicUrl(input) {
  const url = parseUrl(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host)) await new Promise((ok, fail) => { safeLookup(host, { all: true }, (e) => (e ? fail(e) : ok())); });
  return url;
}

function requestOnce(url, { headers, signal, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, { headers: { ...headers, 'Accept-Encoding': 'identity' }, lookup: safeLookup, signal }, (res) => {
      const { statusCode } = res;
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve({ redirect: res.headers.location });
      }
      if (statusCode < 200 || statusCode >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${statusCode} für ${url.hostname}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) return res.destroy(new Error('Antwort ist zu groß.'));
        return chunks.push(c);
      });
      res.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
      return undefined;
    });
    req.on('error', reject);
    req.end();
  });
}

/** Wie assertPublicUrl, folgt aber auch Weiterleitungen (lädt nur die Kopfzeilen, nicht den Inhalt). */
async function assertPublicRedirects(input, { timeout = 8000, maxRedirects = 5 } = {}) {
  const signal = AbortSignal.timeout(timeout);
  let url = await assertPublicUrl(input);
  for (let i = 0; i <= maxRedirects; i++) {
    const location = await new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(url, { lookup: safeLookup, signal, agent: false }, (res) => {
        const { location: next } = res.headers;
        resolve(res.statusCode >= 300 && res.statusCode < 400 ? next : null);
        req.destroy();
      });
      req.on('error', reject);
      req.end();
    });
    if (!location) return url;
    url = parseUrl(location, url);
  }
  throw new Error('Zu viele Weiterleitungen.');
}

/** Lädt einen vom Nutzer angegebenen Link als Text. */
async function safeText(input, { headers = {}, timeout = 12_000, maxBytes = 5 * 1024 * 1024, maxRedirects = 5 } = {}) {
  const signal = AbortSignal.timeout(timeout);
  let url = parseUrl(input);
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await requestOnce(url, { headers, signal, maxBytes });
    if (!res.redirect) return res.text;
    url = parseUrl(res.redirect, url);
  }
  throw new Error('Zu viele Weiterleitungen.');
}

module.exports = { safeText, assertPublicUrl, assertPublicRedirects, isPrivateIp };
