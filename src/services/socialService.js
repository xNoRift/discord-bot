'use strict';

const i18n = require('../utils/i18n');
const { fillTokens } = require('../utils/template');

const { EmbedBuilder } = require('discord.js');
const client = require('../core/client');
const config = require('../../config/config');
const social = require('../database/models/social');
const logger = require('../utils/logger');
const { L } = require('../utils/i18n');
const { safeText } = require('../utils/safeFetch');

/**
 * Social-Media-Benachrichtigungen: Twitch live, neue YouTube-Videos,
 * TikTok-Posts und beliebige RSS/Atom-Feeds (z. B. Instagram/X über einen
 * Feed-Dienst wie rss.app).
 * Läuft im 60-Sekunden-Sweep des schedulerService, jede Plattform mit eigenem
 * Intervall. Es werden KEINE Nutzerdaten gespeichert – nur der zuletzt gemeldete
 * Stream/Post pro Abo, damit nichts doppelt gepostet wird.
 */

const INTERVALS = {
  twitch: 60_000, // Twitch-API verträgt das locker
  youtube: 300_000, // RSS – alle 5 Min reicht
  tiktok: 900_000,
  rss: 600_000,
};
const lastRun = { twitch: 0, youtube: 0, tiktok: 0, rss: 0 };

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_FAILS = 20; // danach Abo automatisch pausieren (durch die wachsenden Abstände erst nach mehreren Tagen)
const MAX_BACKOFF_MS = 6 * 3600_000;

/** Nach Fehlern immer seltener prüfen (doppelter Abstand je Fehler, höchstens 6 Std.). */
function isDue(sub, now) {
  const fails = sub.fail_count || 0;
  if (!fails) return true;
  const wait = Math.min(INTERVALS[sub.platform] * 2 ** Math.min(fails, 10), MAX_BACKOFF_MS);
  return now - (sub.last_checked_at || 0) >= wait - 30_000;
}

function noteFailure(sub, name, err) {
  const fails = (sub.fail_count || 0) + 1;
  social.setState(sub.id, { lastCheckedAt: Date.now(), failCount: fails });
  if (fails === 1 || fails % 4 === 0) logger.warn(`[social] ${name} #${sub.id} (${sub.account}):`, err.message);
  if (fails >= MAX_FAILS) {
    social.update(sub.id, { enabled: 0 });
    logger.warn(`[social] ${name}-Abo #${sub.id} nach ${fails} Fehlern pausiert.`);
  }
}

/** Älter als der zuletzt gesehene Beitrag? Dann wurde nur der neueste gelöscht – nicht erneut melden. */
const isOlder = (latest, sub) => Boolean(latest.publishedAt && sub.last_item_at && latest.publishedAt < sub.last_item_at);

/* ------------------------------------------------------------------ *
 *  HTTP-Helfer
 * ------------------------------------------------------------------ */

async function httpText(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(opts.timeout ?? 9000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} für ${url}`);
  return res.text();
}

async function httpJson(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    method: opts.method || 'GET',
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeout ?? 9000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  if (!res.ok) {
    throw Object.assign(new Error(json?.message || `HTTP ${res.status}`), { status: res.status });
  }
  return json;
}

/* ------------------------------------------------------------------ *
 *  Twitch
 * ------------------------------------------------------------------ */

let twitchToken = { value: null, expiresAt: 0 };

function twitchConfigured() {
  return Boolean(config.social.twitchClientId && config.social.twitchClientSecret);
}

async function twitchAppToken() {
  if (twitchToken.value && Date.now() < twitchToken.expiresAt - 60_000) return twitchToken.value;
  const params = new URLSearchParams({
    client_id: config.social.twitchClientId,
    client_secret: config.social.twitchClientSecret,
    grant_type: 'client_credentials',
  });
  const json = await httpJson(`https://id.twitch.tv/oauth2/token?${params}`, { method: 'POST' });
  twitchToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 };
  return twitchToken.value;
}

async function twitchApi(path, searchParams) {
  try {
    return await twitchRequest(path, searchParams);
  } catch (err) {
    if (err.status !== 401) throw err;
    twitchToken = { value: null, expiresAt: 0 }; // Token wurde widerrufen -> einmal mit neuem versuchen
    return twitchRequest(path, searchParams);
  }
}

async function twitchRequest(path, searchParams) {
  const token = await twitchAppToken();
  const qs = new URLSearchParams(searchParams).toString();
  return httpJson(`https://api.twitch.tv/helix/${path}${qs ? '?' + qs : ''}`, {
    headers: { 'Client-Id': config.social.twitchClientId, Authorization: `Bearer ${token}` },
  });
}

/** Prüft, ob es den Twitch-Kanal gibt, und liefert den Anzeigenamen. */
async function twitchResolve(login) {
  if (!twitchConfigured()) return { account: login, label: login };
  const json = await twitchApi('users', { login }).catch(() => {
    throw new Error('Twitch ist gerade nicht erreichbar. Bitte später erneut versuchen.');
  });
  const u = json?.data?.[0];
  if (!u) throw new Error(`Twitch-Kanal „${login}" wurde nicht gefunden.`);
  return { account: u.login, label: u.display_name || u.login };
}

/** Twitch-Nutzerprofil (u. a. Profilbild) – für das Autor-Icon der Meldung. */
async function twitchUser(login) {
  const json = await twitchApi('users', { login }).catch(() => null);
  return json?.data?.[0] || null;
}

async function pollTwitch() {
  if (!twitchConfigured()) return;
  const subs = social.listActiveByPlatform('twitch');
  if (!subs.length) return;

  // eindeutige Logins, in 100er-Blöcken abfragen
  const logins = [...new Set(subs.map((s) => s.account))];
  const liveByLogin = new Map();
  const failed = new Set(); // Abfrage fehlgeschlagen -> Status unbekannt, nicht als offline werten
  for (let i = 0; i < logins.length; i += 100) {
    const batch = logins.slice(i, i + 100);
    const json = await twitchApi('streams', batch.map((l) => ['user_login', l])).catch((err) => {
      logger.warn('[social] Twitch streams:', err.message);
      return null;
    });
    if (!json) {
      batch.forEach((l) => failed.add(l));
      continue;
    }
    for (const stream of json.data || []) liveByLogin.set(stream.user_login.toLowerCase(), stream);
  }

  for (const sub of subs) {
    if (failed.has(sub.account)) continue;
    const stream = liveByLogin.get(sub.account.toLowerCase());
    const now = Date.now();
    try {
      if (stream) {
        const newStream = String(stream.id) !== String(sub.last_item_id || '');
        if (newStream) {
          const user = await twitchUser(sub.account);
          await announce(sub, {
            kind: 'twitch',
            // Texte als Funktion: werden erst beim Senden in der Sprache des Servers erzeugt
            title: stream.title || (() => L('{name} ist LIVE', '{name} is LIVE', { name: sub.account_label })),
            url: `https://twitch.tv/${sub.account}`,
            name: sub.account_label || sub.account,
            authorIcon: user?.profile_image_url || null,
            extra: () => L('{name} ist jetzt live auf Twitch!', '{name} is now live on Twitch!', { name: sub.account_label || sub.account }),
            field: stream.game_name ? { name: 'Playing', value: stream.game_name } : null,
            image: stream.thumbnail_url
              ? stream.thumbnail_url.replace('{width}', '1280').replace('{height}', '720') + `?t=${now}`
              : null,
          });
          social.setState(sub.id, { isLive: true, lastItemId: stream.id, lastAnnouncedAt: now, lastCheckedAt: now, failCount: 0 });
        } else {
          // Gleicher Stream nach kurzem Aussetzer der API: nicht noch einmal melden
          social.setState(sub.id, { isLive: true, lastCheckedAt: now, failCount: 0 });
        }
      } else if (sub.is_live) {
        social.setState(sub.id, { isLive: false, lastCheckedAt: now, failCount: 0 });
      } else {
        social.setState(sub.id, { lastCheckedAt: now });
      }
    } catch (err) {
      logger.warn(`[social] Twitch #${sub.id}:`, err.message);
    }
  }
}

/* ------------------------------------------------------------------ *
 *  YouTube (RSS – kein API-Key nötig)
 * ------------------------------------------------------------------ */

const YT_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;

/** Nimmt Channel-ID, /channel/UC…-Link, @handle oder /c/-Link und liefert die UC-Channel-ID. */
async function youtubeResolve(input) {
  const raw = String(input || '').trim();
  if (YT_CHANNEL_ID_RE.test(raw)) {
    const label = await youtubeChannelTitle(raw).catch(() => raw);
    return { account: raw, label };
  }

  let url = raw;
  const chanMatch = raw.match(/youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/);
  if (chanMatch) {
    const label = await youtubeChannelTitle(chanMatch[1]).catch(() => chanMatch[1]);
    return { account: chanMatch[1], label };
  }
  if (/^@[\w.-]+$/.test(raw)) url = `https://www.youtube.com/${raw}`;
  else if (!/^https?:\/\//.test(raw)) url = `https://www.youtube.com/@${raw}`;

  const html = await httpText(url).catch(() => {
    throw new Error('YouTube-Kanal konnte nicht aufgelöst werden. Nutze am besten die Kanal-ID (UC…).');
  });
  // Reihenfolge wichtig: canonical/og:url/externalId sind der KANAL SELBST,
  // ein blankes "channelId" kann ein empfohlener Fremd-Kanal sein.
  const idMatch =
    html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})">/) ||
    html.match(/<meta property="og:url" content="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})">/) ||
    html.match(/"externalId":"(UC[A-Za-z0-9_-]{22})"/) ||
    html.match(/"channelId":"(UC[A-Za-z0-9_-]{22})"/);
  if (!idMatch) throw new Error('YouTube-Kanal-ID nicht gefunden. Nutze die Kanal-ID (UC…).');
  const titleMatch = html.match(/<meta property="og:title" content="([^"]+)"/) || html.match(/<title>([^<]+)<\/title>/);
  const label = titleMatch ? decodeEntities(titleMatch[1]).replace(/ - YouTube$/, '') : idMatch[1];
  return { account: idMatch[1], label };
}

async function youtubeChannelTitle(channelId) {
  const xml = await httpText(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  const m = xml.match(/<title>([^<]+)<\/title>/);
  return m ? decodeEntities(m[1]) : channelId;
}

function decodeEntities(s) {
  return String(s)
    // in EINEM Durchgang, damit aus „&amp;lt;“ richtig „&lt;“ wird und nicht „<“
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos|nbsp));/gi, (m, hex, dec, name) => {
      if (name) return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[name.toLowerCase()];
      const code = hex ? Number.parseInt(hex, 16) : Number(dec);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    });
}

function parseLatestYouTube(xml) {
  const entry = xml.match(/<entry>([\s\S]*?)<\/entry>/);
  if (!entry) return null;
  const block = entry[1];
  const id = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1];
  const title = block.match(/<title>([^<]+)<\/title>/)?.[1];
  const published = block.match(/<published>([^<]+)<\/published>/)?.[1];
  const author = block.match(/<author>\s*<name>([^<]+)<\/name>/)?.[1];
  if (!id) return null;
  return {
    id,
    title: title ? decodeEntities(title) : () => L('Neues Video', 'New video'),
    url: `https://www.youtube.com/watch?v=${id}`,
    author: author ? decodeEntities(author) : null,
    publishedAt: published ? Date.parse(published) : null,
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  };
}

async function pollYouTube() {
  const subs = social.listActiveByPlatform('youtube');
  for (const sub of subs) {
    const now = Date.now();
    if (!isDue(sub, now)) continue;
    try {
      const xml = await httpText(`https://www.youtube.com/feeds/videos.xml?channel_id=${sub.account}`);
      const latest = parseLatestYouTube(xml);
      if (!latest) { social.setState(sub.id, { lastCheckedAt: now, failCount: 0 }); continue; }

      if (String(latest.id) === String(sub.last_item_id || '')) {
        social.setState(sub.id, { lastCheckedAt: now, failCount: 0 });
        continue;
      }

      const firstRun = !sub.last_item_id;
      const fresh = latest.publishedAt ? now - latest.publishedAt < 48 * 3600_000 : true;
      if (!firstRun && fresh && !isOlder(latest, sub)) {
        await announce(sub, {
          kind: 'youtube',
          title: latest.title,
          url: latest.url,
          name: sub.account_label || latest.author || 'YouTube',
          extra: null,
          image: latest.thumbnail,
        });
        social.setState(sub.id, { lastItemId: latest.id, lastItemAt: latest.publishedAt, lastAnnouncedAt: now, lastCheckedAt: now, failCount: 0 });
      } else {
        // Erstlauf oder altes Video -> nur merken, nicht posten
        social.setState(sub.id, { lastItemId: latest.id, lastItemAt: latest.publishedAt, lastCheckedAt: now, failCount: 0 });
      }
    } catch (err) {
      noteFailure(sub, 'YouTube', err);
    }
  }
}

/* ------------------------------------------------------------------ *
 *  TikTok + beliebige RSS/Atom-Feeds
 * ------------------------------------------------------------------ */

function pickTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  if (!m) return null;
  return decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());
}

/** Link aus einem Feed: Entities auflösen, relative Pfade ergänzen, nur http(s) (Discord lehnt anderes ab). */
function cleanLink(href, base) {
  if (!href) return null;
  try {
    const u = new URL(decodeEntities(href).trim(), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Neuestes Element eines RSS-2.0- oder Atom-Feeds. */
function parseLatestFeedItem(xml, feedUrl) {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const itemRe = isAtom ? /<entry[\s>]([\s\S]*?)<\/entry>/i : /<item[\s>]([\s\S]*?)<\/item>/i;
  const m = xml.match(itemRe);
  if (!m) return null;
  const block = '<x ' + m[1] + '</x>';

  let link = null;
  if (isAtom) {
    link =
      block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i)?.[1] ||
      block.match(/<link[^>]*href="([^"]+)"/i)?.[1];
  } else {
    link = pickTag(block, 'link') || block.match(/<link[^>]*>([^<]+)</i)?.[1];
  }
  const title = pickTag(block, 'title');
  const guid = pickTag(block, 'guid') || pickTag(block, 'id') || link;
  const dateStr = pickTag(block, 'pubDate') || pickTag(block, 'published') || pickTag(block, 'updated');
  const img =
    block.match(/<media:(?:content|thumbnail)[^>]*url="([^"]+)"/i)?.[1] ||
    block.match(/<enclosure[^>]*url="([^"]+)"[^>]*type="image/i)?.[1] ||
    block.match(/<enclosure[^>]*type="image[^>]*url="([^"]+)"/i)?.[1] ||
    block.match(/<img[^>]*src="([^"]+)"/i)?.[1] ||
    null;

  return {
    id: (guid || link || title || dateStr || 'x').slice(0, 300),
    title: title || (() => L('Neuer Beitrag', 'New post')),
    url: cleanLink(link, feedUrl) || feedUrl,
    publishedAt: Date.parse(dateStr) || null,
    image: cleanLink(img, feedUrl),
  };
}

function feedTitle(xml) {
  // erstes <title> auf Feed-Ebene (vor dem ersten <item>/<entry>)
  const head = xml.split(/<item[\s>]|<entry[\s>]/i)[0];
  return pickTag('<x ' + head + '</x>', 'title');
}

const tiktokSecUids = new Map(); // handle -> secUid (ändert sich nie)

/** Profilseite lesen -> { secUid, nickname }. Die Videoliste liefert die Seite nicht mehr mit. */
async function tiktokUser(handle) {
  const html = await httpText(`https://www.tiktok.com/@${handle}`, {
    headers: { 'Accept-Language': 'en-US,en;q=0.9' },
    timeout: 12000,
  });
  const m = html.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('TikTok-Seite nicht lesbar.');
  let data;
  try { data = JSON.parse(m[1]); } catch { throw new Error('TikTok-Daten nicht lesbar.'); }
  const detail = data?.['__DEFAULT_SCOPE__']?.['webapp.user-detail'];
  const user = detail?.userInfo?.user;
  if (!user?.secUid) {
    const e = new Error(`TikTok-Account @${handle} nicht gefunden (Status ${detail?.statusCode ?? '?'}).`);
    e.notFound = true;
    throw e;
  }
  tiktokSecUids.set(handle, user.secUid);
  return { secUid: user.secUid, nickname: user.nickname || null, avatar: user.avatarThumb || null };
}

async function tiktokLatest(handle) {
  const secUid = tiktokSecUids.get(handle) || (await tiktokUser(handle)).secUid;
  const url =
    'https://www.tiktok.com/api/creator/item_list/?aid=1988&count=10&type=1' +
    `&cursor=${Date.now()}&secUid=${encodeURIComponent(secUid)}`;
  const json = await httpJson(url, { headers: { Referer: `https://www.tiktok.com/@${handle}` }, timeout: 12000 });
  const items = Array.isArray(json?.itemList) ? json.itemList : [];
  if (!items.length) {
    // privater Account / noch keine Videos -> kein Fehler zählen
    const e = new Error('tiktok-no-items');
    e.soft = true;
    throw e;
  }
  // neuestes Video nach Zeit (angepinnte Videos können sonst vorne stehen)
  const item = items.reduce((a, b) => (Number(b.createTime) > Number(a.createTime) ? b : a));
  return {
    id: String(item.id),
    title: item.desc ? item.desc.slice(0, 200) : () => L('Neues TikTok', 'New TikTok'),
    url: `https://www.tiktok.com/@${handle}/video/${item.id}`,
    publishedAt: item.createTime ? Number(item.createTime) * 1000 : null,
    image: item.video?.cover || null,
    author: item.author?.nickname || '@' + handle,
  };
}

/** Gemeinsamer Poller für 'tiktok' (Feed-URL oder @handle) und 'rss' (Feed-URL). */
async function pollFeedPlatform(platform) {
  const subs = social.listActiveByPlatform(platform);
  for (const sub of subs) {
    const now = Date.now();
    if (!isDue(sub, now)) continue;
    try {
      let latest;
      const isUrl = /^https?:\/\//i.test(sub.account);
      if (platform === 'tiktok' && !isUrl) {
        latest = await tiktokLatest(sub.account).catch((err) => {
          if (err.soft) return null; // stiller No-Op, kein Fehlerzähler
          throw err;
        });
        if (!latest) { social.setState(sub.id, { lastCheckedAt: now, failCount: 0 }); continue; }
      } else {
        const xml = await safeText(sub.account, { headers: { 'User-Agent': UA } });
        latest = parseLatestFeedItem(xml, sub.account);
        if (!latest) { social.setState(sub.id, { lastCheckedAt: now, failCount: 0 }); continue; }
      }

      if (String(latest.id) === String(sub.last_item_id || '')) {
        social.setState(sub.id, { lastCheckedAt: now, failCount: 0 });
        continue;
      }
      const firstRun = !sub.last_item_id;
      const fresh = latest.publishedAt ? now - latest.publishedAt < 72 * 3600_000 : true;
      if (!firstRun && fresh && !isOlder(latest, sub)) {
        await announce(sub, {
          kind: platform,
          title: latest.title,
          url: latest.url,
          name: sub.account_label || latest.author || PLATFORM_META[platform].tag,
          extra: null,
          image: latest.image,
        });
        social.setState(sub.id, { lastItemId: latest.id, lastItemAt: latest.publishedAt, lastAnnouncedAt: now, lastCheckedAt: now, failCount: 0 });
      } else {
        social.setState(sub.id, { lastItemId: latest.id, lastItemAt: latest.publishedAt, lastCheckedAt: now, failCount: 0 });
      }
    } catch (err) {
      noteFailure(sub, platform, err);
    }
  }
}

/* ------------------------------------------------------------------ *
 *  Ausgabe
 * ------------------------------------------------------------------ */

const PLATFORM_META = {
  twitch: { color: 0x9146ff, tag: 'Twitch', verb: () => L('ist jetzt LIVE auf Twitch', 'is now LIVE on Twitch') },
  youtube: { color: 0xff0000, tag: 'YouTube', verb: () => L('hat ein neues Video hochgeladen', 'uploaded a new video') },
  tiktok: { color: 0x000000, tag: 'TikTok', verb: () => L('hat ein neues TikTok gepostet', 'posted a new TikTok') },
  rss: { color: 0xf26522, tag: 'Feed', verb: () => L('hat etwas Neues gepostet', 'posted something new') },
};

function renderTemplate(tpl, sub, data, mentionText) {
  return fillTokens(tpl, {
    '{name}': data.name || sub.account_label || sub.account,
    '{url}': data.url,
    '{title}': data.title,
    '{mention}': mentionText,
  }).trim();
}

async function announce(sub, data) {
  return i18n.runFor(sub.guild_id, () => announceInner(sub, data));
}

async function announceInner(sub, data) {
  const channel =
    client.channels.cache.get(sub.channel_id) ??
    (await client.channels.fetch(sub.channel_id).catch(() => null));
  if (!channel || !channel.isTextBased?.()) {
    logger.warn(`[social] Abo #${sub.id}: Kanal ${sub.channel_id} nicht gefunden/kein Textkanal.`);
    return new Error(L('Der eingestellte Kanal wurde nicht gefunden.', 'The configured channel was not found.'));
  }

  const meta = PLATFORM_META[sub.platform];
  const verb = meta.verb();
  if (typeof data.title === 'function') data = { ...data, title: data.title() };
  if (typeof data.extra === 'function') data = { ...data, extra: data.extra() };
  let mentionText = '';
  if (sub.mention === '@everyone' || sub.mention === '@here') mentionText = sub.mention;
  else if (sub.mention) mentionText = sub.mention; // <@&ID>

  const defaultMsg = `${mentionText ? mentionText + ' ' : ''}**${data.name}** ${verb}!`;
  const content = (sub.message ? renderTemplate(sub.message, sub, data, mentionText) : defaultMsg).slice(0, 1900)
    + (sub.embed ? '' : `\n${data.url}`);

  const payload = {
    content: content || data.url,
    allowedMentions: {
      parse: sub.mention === '@everyone' || sub.mention === '@here' ? ['everyone'] : [],
      roles: sub.mention && sub.mention.startsWith('<@&') ? [sub.mention.replace(/\D/g, '')] : [],
    },
  };

  if (sub.embed) {
    const embed = new EmbedBuilder()
      .setColor(meta.color)
      .setAuthor({ name: `${data.name.slice(0, 200)} • ${meta.tag}`, iconURL: data.authorIcon || undefined, url: data.authorUrl || data.url })
      .setTitle((data.title || verb).slice(0, 256))
      .setURL(data.url)
      .setFooter({ text: meta.tag })
      .setTimestamp();
    if (data.extra) embed.setDescription(data.extra);
    if (data.field) embed.addFields({ name: data.field.name, value: String(data.field.value).slice(0, 1024), inline: true });
    if (data.image) embed.setImage(data.image);
    payload.embeds = [embed];
  }

  try {
    await channel.send(payload);
  } catch (err) {
    // Discord-Störung (5xx, Netz): Fehler weitergeben, dann wird die Meldung beim nächsten Durchlauf nachgeholt.
    // Dauerhafte Ablehnung (fehlende Rechte …): nur protokollieren, sonst käme sie nach Tagen noch.
    if (typeof err.code !== 'number' || err.status >= 500) throw err;
    logger.warn(`[social] senden Abo #${sub.id}:`, err.message);
    return err;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 *  Öffentliche API
 * ------------------------------------------------------------------ */

/** Von den Dashboard-Routen: Eingabe validieren + Anzeigenamen auflösen. */
async function resolveAccount(platform, input) {
  const value = String(input || '').trim();
  if (!value) throw new Error('Bitte einen Account / Link angeben.');
  if (platform === 'twitch') {
    const login = value.replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/[/?].*$/, '').toLowerCase();
    if (!/^[a-z0-9_]{2,30}$/.test(login)) throw new Error('Ungültiger Twitch-Name.');
    return twitchResolve(login);
  }
  if (platform === 'youtube') return youtubeResolve(value);

  if (platform === 'tiktok') {
    if (/^https?:\/\//i.test(value)) {
      // TikTok-RSS-Feed (z. B. von rss.app) – zuverlässiger als die Direkt-Abfrage
      const info = await validateFeed(value);
      return { account: value, label: info.label || 'TikTok-Feed' };
    }
    const name = value.replace(/^@/, '').replace(/[/?].*$/, '').toLowerCase();
    if (!/^[a-z0-9._]{2,30}$/.test(name)) throw new Error('Ungültiger TikTok-Name.');
    try {
      const user = await tiktokUser(name);
      return { account: name, label: user.nickname ? `${user.nickname} (@${name})` : '@' + name };
    } catch (err) {
      if (err.notFound) throw new Error(`TikTok-Account @${name} wurde nicht gefunden.`);
      // TikTok gerade nicht erreichbar -> trotzdem anlegen, der Poller versucht es später
      return { account: name, label: '@' + name };
    }
  }

  if (platform === 'rss') {
    if (!/^https?:\/\//i.test(value)) throw new Error('Bitte einen vollständigen Feed-Link (https://…) angeben.');
    const info = await validateFeed(value);
    return { account: value, label: info.label || 'RSS-Feed' };
  }

  throw new Error('Unbekannte Plattform.');
}

/** Feed testweise laden und den Feed-Titel als Label zurückgeben. */
async function validateFeed(url) {
  let xml;
  try {
    xml = await safeText(url, { headers: { 'User-Agent': UA } });
  } catch {
    throw new Error('Der Feed-Link konnte nicht geladen werden.');
  }
  if (!/<rss[\s>]|<feed[\s>]|<rdf:RDF/i.test(xml)) {
    throw new Error('Das ist kein gültiger RSS/Atom-Feed.');
  }
  if (!parseLatestFeedItem(xml, url)) {
    throw new Error('Der Feed enthält (noch) keine Einträge.');
  }
  return { label: feedTitle(xml) };
}

/** Sofort-Test einer Meldung (Dashboard „Testen"-Button). */
async function sendTest(sub) {
  const meta = PLATFORM_META[sub.platform];
  const isUrl = /^https?:\/\//i.test(sub.account);
  const url = isUrl
    ? sub.account
    : sub.platform === 'twitch'
      ? `https://twitch.tv/${sub.account}`
      : sub.platform === 'youtube'
        ? `https://www.youtube.com/channel/${sub.account}`
        : `https://www.tiktok.com/@${sub.account}`;
  const user = sub.platform === 'twitch' ? await twitchUser(sub.account) : null;
  const problem = await announce(sub, {
    kind: sub.platform,
    title: `Test – ${sub.account_label || sub.account}`,
    url,
    name: sub.account_label || sub.account,
    authorIcon: user?.profile_image_url || null,
    extra: sub.platform === 'twitch'
      ? L('{name} ist jetzt live auf Twitch! (Testmeldung)', '{name} is now live on Twitch! (test message)', { name: sub.account_label || sub.account })
      : L('Dies ist eine Testmeldung für {platform}.', 'This is a test message for {platform}.', { platform: meta.tag }),
    field: sub.platform === 'twitch' ? { name: 'Playing', value: L('Testkategorie', 'Test category') } : null,
    image: null,
  });
  if (problem) throw new Error(`Test fehlgeschlagen: ${problem.message}`); // sonst zeigt das Dashboard fälschlich „gesendet“
}

const running = new Set();

/** Jede Plattform läuft für sich: ein langsamer Feed hält die Twitch-Meldungen nicht auf, und nichts läuft doppelt. */
async function runPlatform(platform, poll) {
  if (running.has(platform) || Date.now() - lastRun[platform] < INTERVALS[platform] - 5000) return;
  running.add(platform);
  lastRun[platform] = Date.now();
  try {
    await poll();
  } catch (err) {
    logger.error(`[social] ${platform}:`, err.message);
  } finally {
    running.delete(platform);
  }
}

async function sweep() {
  await Promise.all([
    runPlatform('twitch', pollTwitch),
    runPlatform('youtube', pollYouTube),
    runPlatform('tiktok', () => pollFeedPlatform('tiktok')),
    runPlatform('rss', () => pollFeedPlatform('rss')),
  ]);
}

module.exports = { sweep, resolveAccount, sendTest, twitchConfigured, decodeEntities, parseLatestFeedItem, parseLatestYouTube, isDue, pollFeedPlatform, pollYouTube, pollTwitch };
