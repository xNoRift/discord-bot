'use strict';

const crypto = require('node:crypto');
const i18n = require('../utils/i18n');

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require('discord.js');
const client = require('../core/client');
const giveaways = require('../database/models/giveaways');
const settingsModel = require('../database/models/settings');
const giveawayTicketButtons = require('../database/models/giveawayTicketButtons');
const temporaryRoleService = require('./temporaryRoleService');
const logService = require('./logService');
const embeds = require('../utils/embeds');
const config = require('../../config/config');
const buttonEmojis = require('../utils/buttonEmojis');
const logger = require('../utils/logger');
const { formatDuration, discordTimestamp } = require('../utils/time');
const { L, D } = require('../utils/i18n');

/**
 * Giveaway-Logik: Erstellen, Anzeige aktualisieren, Beenden, Neu-Auslosen.
 */

const timers = new Map(); // giveawayId -> Timeout
const MAX_TIMEOUT = 2_147_483_000;
const MAX_DURATION_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const ending = new Map(); // giveawayId -> Promise (Auslosung läuft gerade)

function clearGiveawayTimer(id) {
  const t = timers.get(id);
  if (t) {
    clearTimeout(t);
    timers.delete(id);
  }
}

function scheduleEnd(giveaway) {
  clearGiveawayTimer(giveaway.id);
  if (giveaway.ended || giveaway.cancelled) return;

  const delay = giveaway.ends_at - Date.now();
  if (delay > MAX_TIMEOUT) {
    const t = setTimeout(() => scheduleEnd(giveaways.get(giveaway.id)), MAX_TIMEOUT);
    timers.set(giveaway.id, t);
    return;
  }

  const t = setTimeout(() => {
    endGiveaway(giveaway.id, { reason: 'time' }).catch((err) =>
      logger.error(`[giveaway] Beenden von #${giveaway.id} fehlgeschlagen:`, err.message),
    );
  }, Math.max(0, delay));
  timers.set(giveaway.id, t);
}

/** "<@1>, <@2> … +3" – so viele Gewinner, wie in `max` Zeichen passen. */
function winnerList(ids, sep = ', ', max = 1000) {
  let out = '';
  for (let i = 0; i < ids.length; i++) {
    const next = `${out ? out + sep : ''}<@${ids[i]}>`;
    if (next.length > max) return `${out} … +${ids.length - i}`;
    out = next;
  }
  return out;
}

/* ---------------- Nachrichten-Aufbau ---------------- */

/** Fußzeile „3 Teilnahmen • Giveaway-ID 7“ */
const entriesFooter = (n, id) =>
  `${n} ${n === 1 ? L('Teilnahme', 'entry') : L('Teilnahmen', 'entries')} • Giveaway-ID ${id}`;

function buildActiveMessage(giveaway, entryCount) {
  const embed = new EmbedBuilder()
    .setColor(config.branding.color)
    .setTitle('🎉 Giveaway')
    .setDescription([`### ${giveaway.prize}`, giveaway.description || ''].filter(Boolean).join('\n'))
    .addFields(
      { name: L('⏰ Endet', '⏰ Ends'), value: `${discordTimestamp(giveaway.ends_at, 'R')}\n${discordTimestamp(giveaway.ends_at, 'f')}`, inline: true },
      { name: L('🏆 Gewinner', '🏆 Winners'), value: String(giveaway.winner_count), inline: true },
      ...(giveaway.host_id ? [{ name: L('👤 Veranstalter', '👤 Host'), value: `<@${giveaway.host_id}>`, inline: true }] : []),
      ...(giveaway.required_role_id ? [{ name: L('🔑 Teilnahme nur mit', '🔑 Required role'), value: `<@&${giveaway.required_role_id}>`, inline: true }] : []),
      ...(giveaway.winner_role_id
        ? [{
            name: L('🎖️ Gewinnerrolle', '🎖️ Winner role'),
            value: `<@&${giveaway.winner_role_id}> ${L('für', 'for')} ${formatDuration(
              giveaway.winner_role_duration_ms || settingsModel.get(giveaway.guild_id).giveaway_winner_role_duration_ms,
            )}`,
            inline: true,
          }]
        : []),
    )
    .setFooter({ text: entriesFooter(entryCount, giveaway.id) })
    .setTimestamp(giveaway.ends_at);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`giveaway:enter:${giveaway.id}`)
      .setLabel(L('Teilnehmen', 'Enter'))
      .setEmoji(buttonEmojis.forGuild(giveaway.guild_id, 'giveaways')('join'))
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`giveaway:list:${giveaway.id}`)
      .setLabel(L('Teilnehmer', 'Entrants'))
      .setEmoji(buttonEmojis.forGuild(giveaway.guild_id, 'giveaways')('entrants'))
      .setStyle(ButtonStyle.Secondary),
  );

  return { embeds: [embed], components: [row] };
}

function buildEndedMessage(giveaway, winnerIds, entryCount) {
  const embed = new EmbedBuilder()
    .setColor(winnerIds.length ? config.branding.success : config.branding.danger)
    .setTitle(L('🎉 Giveaway beendet', '🎉 Giveaway ended'))
    .setDescription([`### ${giveaway.prize}`, giveaway.description || ''].filter(Boolean).join('\n'))
    .addFields(
      {
        name: L('🏆 Gewinner', '🏆 Winners'),
        value: winnerIds.length ? winnerList(winnerIds, '\n') : L('Keine gültigen Teilnahmen – kein Gewinner.', 'No valid entries – no winner.'),
      },
      { name: L('⏰ Beendet', '⏰ Ended'), value: discordTimestamp(Date.now(), 'f'), inline: true },
      ...(giveaway.host_id ? [{ name: L('👤 Veranstalter', '👤 Host'), value: `<@${giveaway.host_id}>`, inline: true }] : []),
    )
    .setFooter({ text: entriesFooter(entryCount, giveaway.id) })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`giveaway:enter:${giveaway.id}`)
      .setLabel(L('Teilnehmen', 'Enter'))
      .setEmoji(buttonEmojis.forGuild(giveaway.guild_id, 'giveaways')('join'))
      .setStyle(ButtonStyle.Success)
      .setDisabled(true),
  );

  return { embeds: [embed], components: [row] };
}

/** Baut die ticketService.createTicket()-Overrides aus einem Giveaway-Ticket-Button. */
function ticketOverridesFor(giveaway, btn) {
  return {
    discordCategoryId: btn?.discord_category_id || undefined,
    supportRoleId: btn?.support_role_id || undefined,
    nameFormat: btn?.name_format || undefined,
    welcomeMessage: btn?.welcome_message || undefined,
    prize: btn && btn.show_prize === 0 ? undefined : giveaway.prize,
  };
}

async function fetchGiveawayMessage(giveaway) {
  const guild = client.guilds.cache.get(giveaway.guild_id);
  if (!guild) return null;
  const channel =
    guild.channels.cache.get(giveaway.channel_id) ??
    (await guild.channels.fetch(giveaway.channel_id).catch(() => null));
  if (!channel || !channel.isTextBased()) return null;
  if (!giveaway.message_id) return { channel, message: null };
  const message = await channel.messages.fetch(giveaway.message_id).catch(() => null);
  return { channel, message };
}

async function refreshGiveawayMessage(giveawayId) {
  const giveaway = giveaways.get(giveawayId);
  if (!giveaway || giveaway.ended) return;
  const found = await fetchGiveawayMessage(giveaway);
  if (!found || !found.message) return;
  // Während des Ladens könnte es beendet worden sein – dann nicht wieder als „aktiv“ überschreiben
  const current = giveaways.get(giveawayId);
  if (!current || current.ended || ending.has(giveawayId)) return;
  await found.message.edit(buildActiveMessage(current, giveaways.countEntries(giveawayId))).catch(() => null);
}

const refreshTimers = new Map(); // giveawayId -> Timeout

/** Teilnehmerzahl gebündelt aktualisieren: bei vielen Klicks höchstens eine Bearbeitung alle 3 Sekunden (Rate-Limit). */
function scheduleRefresh(giveawayId) {
  if (refreshTimers.has(giveawayId)) return;
  refreshTimers.set(
    giveawayId,
    setTimeout(() => {
      refreshTimers.delete(giveawayId);
      refreshGiveawayMessage(giveawayId).catch(() => null);
    }, 3000),
  );
}

/** Wie refreshGiveawayMessage(), aber fuer bereits beendete Giveaways (z. B. nach einer nachtraeglichen Besitzer-Bearbeitung). */
async function refreshEndedMessage(giveawayId) {
  const giveaway = giveaways.get(giveawayId);
  if (!giveaway || !giveaway.ended || giveaway.cancelled) return;
  const found = await fetchGiveawayMessage(giveaway);
  if (!found || !found.message) return;
  const winnerIds = JSON.parse(giveaway.winners_json || '[]');
  const count = giveaways.countEntries(giveawayId);
  await found.message.edit(buildEndedMessage(giveaway, winnerIds, count)).catch(() => null);
}

/* ---------------- Erstellen ---------------- */

/**
 * @param {import('discord.js').Guild} guild
 * @param {object} data
 * @param {string} data.prize
 * @param {number} data.durationMs
 * @param {number} data.winnerCount
 * @param {string} [data.channelId]
 * @param {string} [data.description]
 * @param {string} [data.requiredRoleId]
 * @param {string} [data.hostId]
 * @param {boolean} [data.useWinnerRole]  Gewinnerrolle vergeben? (Default true, wenn konfiguriert)
 * @param {string} [data.winnerRoleId]
 * @param {number} [data.winnerRoleDurationMs]
 * @param {boolean} [data.bypass]  Bot-Besitzer: Modul-Sperre und Mindestdauer umgehen
 */
async function createGiveaway(guild, data) {
  const settings = settingsModel.get(guild.id);
  if (settings.giveaways_enabled === 0 && !data.bypass) {
    throw new Error(L('Das Giveaway-Modul ist auf diesem Server deaktiviert.', 'The giveaway module is disabled on this server.'));
  }
  const channelId = data.channelId || settings.giveaway_channel_id;
  if (!channelId) throw new Error(L('Kein Giveaway-Kanal angegeben oder konfiguriert.', 'No giveaway channel given or configured.'));

  const channel =
    guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel || !channel.isTextBased()) throw new Error(L('Giveaway-Kanal nicht gefunden oder kein Textkanal.', 'Giveaway channel not found or not a text channel.'));

  const durationMs = Number(data.durationMs);
  const minDurationMs = data.bypass ? 1000 : 10_000;
  if (!Number.isFinite(durationMs) || durationMs < minDurationMs) {
    throw new Error(L('Ungültige Dauer (mindestens {s} Sekunden).', 'Invalid duration (at least {s} seconds).', { s: minDurationMs / 1000 }));
  }
  if (durationMs > MAX_DURATION_MS) throw new Error(L('Die Dauer ist zu lang (höchstens 5 Jahre).', 'The duration is too long (at most 5 years).'));
  const winnerCount = Math.max(1, Number.parseInt(data.winnerCount ?? 1, 10) || 1);

  const useWinnerRole = data.useWinnerRole ?? true;
  const winnerRoleId = useWinnerRole ? data.winnerRoleId || settings.giveaway_winner_role_id || null : null;
  const winnerRoleDurationMs =
    data.winnerRoleDurationMs || settings.giveaway_winner_role_duration_ms || config.defaults.giveawayWinnerRoleDurationMs;

  const endsAt = Date.now() + durationMs;

  let giveaway = giveaways.create({
    guildId: guild.id,
    channelId,
    prize: data.prize,
    description: data.description ?? null,
    winnerCount,
    requiredRoleId: data.requiredRoleId ?? null,
    hostId: data.hostId ?? null,
    endsAt,
    winnerRoleId,
    winnerRoleDurationMs: winnerRoleId ? winnerRoleDurationMs : null,
  });

  let message;
  try {
    message = await channel.send(buildActiveMessage(giveaway, 0));
  } catch (err) {
    // Sonst bliebe ein unsichtbares Giveaway aktiv, das später „kein Gewinner“ meldet
    giveaways.markCancelled(giveaway.id);
    throw err;
  }
  giveaways.setMessageId(giveaway.id, message.id);
  giveaway = giveaways.get(giveaway.id);

  scheduleEnd(giveaway);

  await logService.log({
    guildId: guild.id,
    category: 'giveaway',
    type: 'giveaway_create',
    title: L('🎉 Giveaway erstellt', '🎉 Giveaway created'),
    color: config.branding.color,
    fields: [
      { name: L('Preis', 'Prize'), value: giveaway.prize, inline: true },
      { name: L('Gewinner', 'Winners'), value: String(winnerCount), inline: true },
      { name: L('Dauer', 'Duration'), value: formatDuration(durationMs), inline: true },
      { name: L('Kanal', 'Channel'), value: `<#${channelId}>`, inline: true },
      { name: L('Endet', 'Ends'), value: discordTimestamp(endsAt, 'F'), inline: true },
      winnerRoleId
        ? { name: L('Gewinnerrolle', 'Winner role'), value: `<@&${winnerRoleId}> (${formatDuration(winnerRoleDurationMs)})`, inline: true }
        : { name: L('Gewinnerrolle', 'Winner role'), value: L('keine', 'none'), inline: true },
    ],
    actorId: data.hostId,
    meta: { giveawayId: giveaway.id },
  });

  return giveaway;
}

/* ---------------- Gewinner ziehen ---------------- */

async function pickEligibleWinners(giveaway, { count, excludeIds = [] } = {}) {
  const guild = client.guilds.cache.get(giveaway.guild_id);
  if (!guild) return [];

  const entryIds = giveaways
    .getEntries(giveaway.id)
    .filter((id) => !excludeIds.includes(id));

  // Fisher-Yates Shuffle (erst mischen, dann prüfen – so müssen nur wenige Mitglieder geladen werden)
  for (let i = entryIds.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [entryIds[i], entryIds[j]] = [entryIds[j], entryIds[i]];
  }

  const winners = [];
  for (const id of entryIds) {
    if (winners.length >= count) break;
    if (await isEligible(guild, id, giveaway.required_role_id)) winners.push(id);
  }
  return winners;
}

/** Noch auf dem Server – und hat (falls verlangt) die Teilnahme-Rolle? */
async function isEligible(guild, userId, requiredRoleId) {
  try {
    const member = await guild.members.fetch(userId);
    return !requiredRoleId || member.roles.cache.has(requiredRoleId);
  } catch (err) {
    if (err.code === 10007 || err.code === 10013) return false; // Mitglied/Nutzer unbekannt = weg
    return !requiredRoleId; // Discord-Störung: ohne Rollen-Vorgabe nicht zu Unrecht ausschließen
  }
}

async function assignWinnerRoles(giveaway, winnerIds) {
  if (!giveaway.winner_role_id || !winnerIds.length) return;
  const guild = client.guilds.cache.get(giveaway.guild_id);
  if (!guild) return;
  for (const userId of winnerIds) {
    const res = await temporaryRoleService
      .grantGiveawayRole(guild, userId, {
        giveawayId: giveaway.id,
        roleId: giveaway.winner_role_id,
        durationMs: giveaway.winner_role_duration_ms || undefined,
      })
      .catch((err) => ({ ok: false, reason: err.message }));
    if (!res.ok) {
      logger.warn(`[giveaway] Gewinnerrolle für ${userId} nicht vergeben: ${res.reason}`);
      await logService.log({
        guildId: giveaway.guild_id,
        category: 'giveaway',
        type: 'giveaway_role_failed',
        title: L('⚠️ Gewinnerrolle konnte nicht vergeben werden', '⚠️ Could not give the winner role'),
        color: config.branding.danger,
        fields: [
          { name: L('Nutzer', 'User'), value: `<@${userId}>`, inline: true },
          { name: L('Grund', 'Reason'), value: res.reason || L('unbekannt', 'unknown'), inline: false },
        ],
      });
    }
  }
}

async function announceWinners(giveaway, winnerIds) {
  const found = await fetchGiveawayMessage(giveaway);
  if (!found) return;
  const link = giveaway.message_id
    ? `https://discord.com/channels/${giveaway.guild_id}/${giveaway.channel_id}/${giveaway.message_id}`
    : null;

  if (winnerIds.length) {
    const settings = settingsModel.get(giveaway.guild_id);
    const buttonConfigs = settings.giveaway_ticket_button ? giveawayTicketButtons.list(giveaway.guild_id) : [];
    const components = buttonConfigs.length
      ? [
          new ActionRowBuilder().addComponents(
            buttonConfigs.slice(0, 5).map((b) =>
              new ButtonBuilder()
                .setCustomId(`giveaway:ticket:${giveaway.id}:${b.id}`)
                .setLabel((D(b.label) || L('Ticket erstellen', 'Create ticket')).slice(0, 80))
                .setEmoji(b.emoji || '🎫')
                .setStyle(ButtonStyle.Primary),
            ),
          ),
        ]
      : [];

    await found.channel
      .send({
        content: L('🎉 Glückwunsch {winners}! Ihr habt **{prize}** gewonnen!', '🎉 Congratulations {winners}! You won **{prize}**!', { winners: winnerList(winnerIds, ', ', 1500), prize: giveaway.prize }),
        embeds: [
          embeds.success(
            L('🏆 Giveaway Gewinner', '🏆 Giveaway winners'),
            [
              `**${L('Preis', 'Prize')}:** ${giveaway.prize}`,
              `**${L('Gewinner', 'Winners')}:** ${winnerList(winnerIds, ', ', 2500)}`,
              link ? `[${L('Zum Giveaway', 'Go to giveaway')}](${link})` : '',
              components.length ? L('\nErstellt euch über den Button unten ein Ticket, um euren Preis abzuholen.', '\nCreate a ticket with the button below to claim your prize.') : '',
            ]
              .filter(Boolean)
              .join('\n'),
          ),
        ],
        components,
      })
      .catch(() => null);
  } else {
    await found.channel
      .send({
        embeds: [
          embeds.error(
            L('😕 Kein Gewinner', '😕 No winner'),
            L('Für **{prize}** gab es keine gültigen Teilnahmen.', 'There were no valid entries for **{prize}**.', { prize: giveaway.prize }),
          ),
        ],
      })
      .catch(() => null);
  }
}

/**
 * Beendet ein Giveaway (durch Zeitablauf oder manuell) und lost die Gewinner aus.
 * @param {number} giveawayId
 * @param {object} [opts]
 * @param {string} [opts.actorId]
 * @param {string} [opts.reason] 'time' | 'manual'
 */
function endGiveaway(giveawayId, opts = {}) {
  // Timer, Sweep und „Beenden“ im Dashboard können sich überschneiden – immer nur eine Auslosung
  if (!ending.has(giveawayId)) {
    ending.set(giveawayId, endGiveawayInner(giveawayId, opts).finally(() => ending.delete(giveawayId)));
  }
  return ending.get(giveawayId);
}

async function endGiveawayInner(giveawayId, opts) {
  clearGiveawayTimer(giveawayId);
  const giveaway = giveaways.get(giveawayId);
  if (!giveaway) throw new Error(L('Giveaway nicht gefunden.', 'Giveaway not found.'));
  if (giveaway.ended) return giveaway;

  if (client.guilds.cache.get(giveaway.guild_id)?.available === false) {
    // Discord-Ausfall: nicht „kein Gewinner“ melden – der Sweep versucht es jede Minute erneut
    if (opts.reason === 'manual') throw new Error(L('Der Server ist gerade nicht erreichbar. Bitte später erneut versuchen.', 'The server is currently unavailable. Please try again later.'));
    return giveaway;
  }

  const winnerIds = await pickEligibleWinners(giveaway, { count: giveaway.winner_count });
  const fresh = giveaways.get(giveawayId);
  if (fresh.ended) return fresh; // währenddessen abgebrochen
  const entryCount = giveaways.countEntries(giveawayId);

  giveaways.markEnded(giveawayId, winnerIds);
  if (winnerIds.length) giveaways.recordWinners(giveawayId, winnerIds, { isReroll: false });

  const updated = giveaways.get(giveawayId);

  const found = await fetchGiveawayMessage(updated);
  if (found?.message) {
    await found.message.edit(buildEndedMessage(updated, winnerIds, entryCount)).catch(() => null);
  }

  await announceWinners(updated, winnerIds);
  await assignWinnerRoles(updated, winnerIds);

  await logService.log({
    guildId: giveaway.guild_id,
    category: 'giveaway',
    type: 'giveaway_end',
    title: L('🎉 Giveaway beendet', '🎉 Giveaway ended'),
    color: config.branding.color,
    fields: [
      { name: L('Preis', 'Prize'), value: giveaway.prize, inline: true },
      { name: L('Teilnahmen', 'Entries'), value: String(entryCount), inline: true },
      {
        name: L('Gewinner', 'Winners'),
        value: winnerIds.length ? winnerList(winnerIds) : L('keine', 'none'),
        inline: false,
      },
      { name: L('Ausgelöst durch', 'Triggered by'), value: opts.actorId ? `<@${opts.actorId}>` : L('Zeitablauf', 'time expired'), inline: true },
    ],
    actorId: opts.actorId,
    meta: { giveawayId, winnerIds },
  });

  if (winnerIds.length) {
    await logService.log({
      guildId: giveaway.guild_id,
      category: 'giveaway',
      type: 'giveaway_winners',
      title: L('🏆 Gewinner ausgewählt', '🏆 Winners drawn'),
      color: config.branding.success,
      fields: [
        { name: L('Preis', 'Prize'), value: giveaway.prize, inline: true },
        { name: L('Gewinner', 'Winners'), value: winnerList(winnerIds), inline: false },
      ],
      meta: { giveawayId, winnerIds },
    });
  }

  return updated;
}

/**
 * Zieht neue Gewinner fuer ein bereits beendetes Giveaway.
 * @param {number} giveawayId
 * @param {object} [opts]
 * @param {number} [opts.count]           Anzahl neuer Gewinner (Default: winner_count)
 * @param {string[]} [opts.excludeIds]    zusaetzlich auszuschliessende IDs
 * @param {boolean} [opts.keepPrevious]   bisherige Gewinner behalten (Default false -> ersetzen)
 * @param {string} [opts.actorId]
 */
async function rerollGiveaway(giveawayId, opts = {}) {
  const giveaway = giveaways.get(giveawayId);
  if (!giveaway) throw new Error(L('Giveaway nicht gefunden.', 'Giveaway not found.'));
  if (giveaway.cancelled) throw new Error(L('Abgebrochene Giveaways können nicht neu ausgelost werden.', 'Cancelled giveaways cannot be rerolled.'));
  if (!giveaway.ended) throw new Error(L('Das Giveaway läuft noch. Beende es zuerst.', 'The giveaway is still running. End it first.'));

  const previousWinners = JSON.parse(giveaway.winners_json || '[]');
  const count = opts.count ?? giveaway.winner_count;
  const exclude = [...new Set([...(opts.keepPrevious ? [] : previousWinners), ...previousWinners, ...(opts.excludeIds ?? [])])];

  const newWinners = await pickEligibleWinners(giveaway, { count, excludeIds: exclude });
  if (!newWinners.length) throw new Error(L('Keine weiteren gültigen Teilnehmer für einen Reroll gefunden.', 'No further valid entrants found for a reroll.'));

  const finalWinners = opts.keepPrevious ? [...previousWinners, ...newWinners] : newWinners;
  giveaways.setWinners(giveawayId, finalWinners);
  giveaways.recordWinners(giveawayId, newWinners, { isReroll: true });

  const updated = giveaways.get(giveawayId);
  const entryCount = giveaways.countEntries(giveawayId);

  const found = await fetchGiveawayMessage(updated);
  if (found?.message) {
    await found.message.edit(buildEndedMessage(updated, finalWinners, entryCount)).catch(() => null);
  }

  if (found?.channel) {
    await found.channel
      .send({
        content: `${newWinners.length === 1
          ? L('🔁 Neuauslosung! Neuer Gewinner für **{prize}**:', '🔁 Reroll! New winner for **{prize}**:', { prize: giveaway.prize })
          : L('🔁 Neuauslosung! Neue Gewinner für **{prize}**:', '🔁 Reroll! New winners for **{prize}**:', { prize: giveaway.prize })} ${winnerList(newWinners, ', ', 1500)}`,
      })
      .catch(() => null);
  }

  await assignWinnerRoles(updated, newWinners);

  await logService.log({
    guildId: giveaway.guild_id,
    category: 'giveaway',
    type: 'giveaway_reroll',
    title: L('🔁 Giveaway neu ausgelost', '🔁 Giveaway rerolled'),
    color: config.branding.warning,
    fields: [
      { name: L('Preis', 'Prize'), value: giveaway.prize, inline: true },
      { name: L('Neue Gewinner', 'New winners'), value: winnerList(newWinners), inline: false },
    ],
    actorId: opts.actorId,
    meta: { giveawayId, newWinners },
  });

  return { giveaway: updated, newWinners, finalWinners };
}

async function cancelGiveaway(giveawayId, opts = {}) {
  const giveaway = giveaways.get(giveawayId);
  if (!giveaway) throw new Error(L('Giveaway nicht gefunden.', 'Giveaway not found.'));
  if (giveaway.ended) throw new Error(L('Dieses Giveaway ist bereits beendet.', 'This giveaway has already ended.'));
  clearGiveawayTimer(giveawayId);
  giveaways.markCancelled(giveawayId);

  const found = await fetchGiveawayMessage(giveaway);
  if (found?.message) {
    await found.message
      .edit({
        embeds: [embeds.error(L('🎉 Giveaway abgebrochen', '🎉 Giveaway cancelled'), `**${giveaway.prize}**\n${L('Dieses Giveaway wurde abgebrochen.', 'This giveaway has been cancelled.')}`)],
        components: [],
      })
      .catch(() => null);
  }

  await logService.log({
    guildId: giveaway.guild_id,
    category: 'giveaway',
    type: 'giveaway_cancel',
    title: L('🚫 Giveaway abgebrochen', '🚫 Giveaway cancelled'),
    color: config.branding.danger,
    fields: [{ name: L('Preis', 'Prize'), value: giveaway.prize, inline: true }],
    actorId: opts.actorId,
    meta: { giveawayId },
  });

  return giveaways.get(giveawayId);
}

/* ---------------- Wiederherstellen / Sweep ---------------- */

async function restoreAll() {
  const active = giveaways.listAllActive();
  logger.info(`[giveaway] ${active.length} aktive Giveaway(s) werden wiederhergestellt.`);
  for (const g of active) {
    await i18n.runFor(g.guild_id, async () => {
      if (g.ends_at <= Date.now()) {
        await endGiveaway(g.id, { reason: 'time' }).catch((err) =>
          logger.error(`[giveaway] restore/end #${g.id}:`, err.message),
        );
      } else {
        scheduleEnd(g); // Timer übernimmt den Sprach-Kontext
      }
    });
  }
}

async function sweep() {
  for (const g of giveaways.listAllActive()) {
    await i18n.runFor(g.guild_id, async () => {
      if (g.ends_at <= Date.now() && !timers.has(g.id)) {
        await endGiveaway(g.id, { reason: 'time' }).catch(() => null);
      } else if (!timers.has(g.id)) {
        scheduleEnd(g);
      }
    });
  }
}

module.exports = {
  createGiveaway,
  endGiveaway,
  rerollGiveaway,
  refreshEndedMessage,
  ticketOverridesFor,
  cancelGiveaway,
  refreshGiveawayMessage,
  scheduleRefresh,
  pickEligibleWinners,
  winnerList,
  restoreAll,
  sweep,
  scheduleEnd,
  buildActiveMessage,
};
