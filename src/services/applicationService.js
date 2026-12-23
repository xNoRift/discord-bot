'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionsBitField,
  StringSelectMenuBuilder,
} = require('discord.js');
const client = require('../core/client');
const appModel = require('../database/models/applications');
const ticketsModel = require('../database/models/tickets');
const settingsModel = require('../database/models/settings');
const logService = require('./logService');
const embeds = require('../utils/embeds');
const buttonEmojis = require('../utils/buttonEmojis');
const answerFmt = require('../utils/answers');
const { fillTokens } = require('../utils/template');
const { discordTimestamp } = require('../utils/time');
const config = require('../../config/config');
const { botCanManageRole } = require('../utils/permissions');
const logger = require('../utils/logger');
const { L, D } = require('../utils/i18n');

/**
 * Bewerbungssystem (Appy-Aufbau): Panels, Anforderungen, Einreichung, Entscheidung, Bewerber-Chat.
 * Ausgefüllt wird per Direktnachricht (siehe applicationFlowService) – beliebig viele Fragen.
 */

const METHOD_LABEL = { modal: 'Discord-Fenster', dm: 'Direktnachricht', web: 'Webseite' };

/* ---------------- Hilfen ---------------- */

const idsOf = (csv) => String(csv || '').split(',').map((s) => s.trim()).filter(Boolean);

async function fetchChannel(guild, id) {
  if (!id) return null;
  return guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
}

const { parseHexColor: parseColor, validEmoji } = embeds;

function fillTemplate(text, vars) {
  return fillTokens(text, Object.fromEntries(Object.entries(vars).map(([k, v]) => [`{${k}}`, v ?? ''])));
}

/** Eigene Gestaltung einer Bewerbung (cfg.embeds[key]) auf ein Embed anwenden; leere Felder = Standard. */
function styleEmbed(embed, style, vars) {
  if (!style) return embed;
  if (style.title) embed.setTitle(fillTemplate(style.title, vars).slice(0, 256));
  const color = parseColor(style.color);
  if (color !== null) embed.setColor(color);
  if (style.imageUrl) embed.setImage(style.imageUrl);
  if (style.thumbnailUrl) embed.setThumbnail(style.thumbnailUrl);
  if (style.footer) embed.setFooter({ text: fillTemplate(style.footer, vars).slice(0, 2048) });
  return embed;
}

function formatDuration(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  const S = L('Sek.', 's');
  const M = L('Min.', 'min');
  if (s < 60) return `${s} ${S}`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} ${M} ${s % 60} ${S}`;
  return `${Math.floor(m / 60)} ${L('Std.', 'h')} ${m % 60} ${M}`;
}

function statusLabel(status) {
  return { pending: L('🕓 Offen', '🕓 Pending'), accepted: L('✅ Angenommen', '✅ Accepted'), rejected: L('❌ Abgelehnt', '❌ Rejected') }[status] ?? status;
}

/* ---------------- Panel ---------------- */

/** Panel-Nachricht: Embed + Buttons (je Bewerbung ein Button) oder ein Auswahlmenü. */
function buildPanelMessage(panel, types) {
  const cfg = appModel.panelCfg(panel);
  const embed = new EmbedBuilder()
    .setColor(parseColor(cfg.color) ?? config.branding.color)
    .setTitle(cfg.title || D(config.defaults.applicationPanelTitle))
    .setDescription(cfg.description || D(config.defaults.applicationPanelMessage));
  if (cfg.footer) embed.setFooter({ text: cfg.footer });
  if (cfg.imageUrl) embed.setImage(cfg.imageUrl);
  if (cfg.thumbnailUrl) embed.setThumbnail(cfg.thumbnailUrl);

  if (panel.panel_type === 'select' || types.length > 25) { // mehr als 25 Buttons erlaubt Discord nicht -> Menü
    const rows = [];
    for (let i = 0; i < types.length && rows.length < 5; i += 25) {
      rows.push(
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`app:pick:${rows.length}`)
            .setPlaceholder(types.length > 25 ? `${L('Wähle eine Bewerbung …', 'Choose an application …')} (${rows.length + 1})` : L('Wähle eine Bewerbung …', 'Choose an application …'))
            .addOptions(
              types.slice(i, i + 25).map((t) => ({
                label: t.name.slice(0, 100),
                value: String(t.id),
                ...(t.description ? { description: t.description.slice(0, 100) } : {}),
                ...(validEmoji(t.emoji) ? { emoji: t.emoji } : {}),
              })),
            ),
        ),
      );
    }
    return { embeds: [embed], components: rows };
  }

  const rows = [];
  let current = new ActionRowBuilder();
  types.forEach((t, i) => {
    if (i > 0 && i % 5 === 0) {
      rows.push(current);
      current = new ActionRowBuilder();
    }
    current.addComponents(
      new ButtonBuilder()
        .setCustomId(`app:start:${t.id}`)
        .setLabel(t.name.slice(0, 80))
        .setEmoji(validEmoji(t.emoji) ? t.emoji : '📋')
        .setStyle(ButtonStyle.Secondary),
    );
  });
  if (current.components.length) rows.push(current);
  return { embeds: [embed], components: rows };
}

/** Panel senden bzw. die vorhandene Nachricht aktualisieren. */
async function sendPanel(guild, panel) {
  if (!panel.channel_id) throw new Error('Bitte zuerst einen Kanal für das Panel wählen.');
  const types = appModel
    .panelTypeIds(panel)
    .map((id) => appModel.getType(id))
    .filter((t) => t && t.guild_id === guild.id && t.enabled);
  if (!types.length) throw new Error('Verknüpfe mindestens eine (offene) Bewerbung mit dem Panel.');

  const channel = await fetchChannel(guild, panel.channel_id);
  if (!channel || !channel.isTextBased()) throw new Error('Panel-Kanal nicht gefunden oder kein Textkanal.');

  const payload = buildPanelMessage(panel, types);
  if (panel.message_id) {
    const existing = await channel.messages.fetch(panel.message_id).catch(() => null);
    if (existing) {
      await existing.edit(payload);
      return existing;
    }
  }
  const message = await channel.send(payload);
  appModel.updatePanel(panel.id, { message_id: message.id });
  return message;
}

/** Zeichnet die Panel-Nachricht neu (setzt ein Auswahlmenü zurück). */
async function refreshPanelMessage(message) {
  const panel = message ? appModel.getPanelByMessage(message.id) : null;
  if (!panel) return;
  const types = appModel.panelTypeIds(panel).map((id) => appModel.getType(id)).filter((t) => t && t.enabled);
  if (types.length) await message.edit(buildPanelMessage(panel, types)).catch(() => null);
}

/* ---------------- Anforderungen & Start ---------------- */

/** Liefert eine Fehlermeldung, wenn das Mitglied sich (jetzt) nicht bewerben darf – sonst null. */
function eligibilityError(member, type, settings) {
  const cfg = appModel.typeCfg(type);
  if (!settings?.application_enabled) return L('Das Bewerbungssystem ist auf diesem Server derzeit deaktiviert.', 'The application system is currently disabled on this server.');
  if (!type || type.guild_id !== member.guild.id) return L('Diese Bewerbung existiert nicht (mehr).', 'This application does not exist (anymore).');
  if (!type.enabled) return L('Diese Bewerbung ist derzeit geschlossen.', 'This application is currently closed.');
  const questions = appModel.listQuestions(type.id);
  if (!questions.length) return L('Für diese Bewerbung wurden noch keine Fragen konfiguriert.', 'No questions have been set up for this application yet.');

  const restricted = idsOf(cfg.restrictedRoleIds);
  if (restricted.length) {
    const has = restricted.map((id) => member.roles.cache.has(id));
    if (cfg.restrictedMode === 'any' ? has.some(Boolean) : has.every(Boolean)) {
      return L('Du darfst dich auf diese Bewerbung nicht bewerben.', 'You are not allowed to apply for this application.');
    }
  }
  const required = idsOf(cfg.requiredRoleIds);
  if (required.length) {
    const has = required.map((id) => member.roles.cache.has(id));
    if (!(cfg.requiredMode === 'any' ? has.some(Boolean) : has.every(Boolean))) {
      return L('Dir fehlt eine Rolle, die für diese Bewerbung nötig ist.', 'You are missing a role required for this application.');
    }
  }

  if (appModel.hasPending(member.guild.id, member.id, type.id)) {
    return L('Du hast bereits eine offene Bewerbung für diese Position.', 'You already have an open application for this position.');
  }
  if (cfg.cooldownMin > 0) {
    const last = appModel.lastSubmissionAt(member.guild.id, member.id, type.id);
    const until = last ? last + cfg.cooldownMin * 60_000 : 0;
    if (until > Date.now()) return L('Du kannst dich erst wieder {when} auf diese Bewerbung bewerben.', 'You can apply for this application again {when}.', { when: `<t:${Math.ceil(until / 1000)}:R>` });
  }
  return null;
}

/**
 * Startet eine Bewerbung (Button, Auswahlmenü oder /apply).
 * Zeigt eine Bestätigung mit „Starten“ – danach stellt der Bot die Fragen per Direktnachricht.
 */
async function beginApplication(interaction, typeId) {
  const type = appModel.getType(typeId);
  const settings = interaction.settings ?? settingsModel.get(interaction.guildId);
  const reply = (embed, components = []) => interaction.reply({ embeds: [embed], components, flags: MessageFlags.Ephemeral });

  if (!interaction.guild || !interaction.member) return reply(embeds.error(undefined, L('Bewerbungen sind nur auf einem Server möglich.', 'Applications are only possible on a server.')));
  const problem = eligibilityError(interaction.member, type, settings);
  if (problem) return reply(embeds.warning(L('Bewerbung nicht möglich', 'Application not possible'), problem));
  if (appModel.getSessionByUser(interaction.user.id)) {
    return reply(embeds.warning(L('Bewerbung läuft bereits', 'Application already in progress'), L('Du hast schon eine Bewerbung per Direktnachricht begonnen. Schließe sie ab oder schreibe mir `abbrechen`.', 'You already started an application via direct message. Finish it or send me `cancel`.')));
  }

  const cfg = appModel.typeCfg(type);
  const text =
    cfg.confirmationMessage ||
    L(
      'Möchtest du dich auf **{name}** bewerben?\n\nNach dem Start schicke ich dir eine Reihe von Fragen per Direktnachricht. Du hast **{time}** Zeit, sie zu beantworten. Mit dem Button unten (oder `abbrechen`) kannst du jederzeit stoppen.',
      'Would you like to apply for **{name}**?\n\nAfter you start, I\'ll send you a series of questions via direct message. You have **{time}** to answer them. You can stop at any time with the button below (or `cancel`).',
      { name: type.name, time: formatDuration(cfg.timeLimitMin * 60_000) },
    );
  const vars = { applicationName: type.name, applicant: `<@${interaction.user.id}>`, server: interaction.guild.name };
  return reply(
    styleEmbed(embeds.info(`📋 ${L('Bewerbung', 'Application')}: ${type.name}`, fillTemplate(text, vars)), cfg.embeds.confirmation, vars),
    [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`app:begin:${type.id}`).setLabel(L('Starten', 'Start')).setEmoji(buttonEmojis.forGuild(interaction.guild.id, 'applications')('start')).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('app:cancel').setLabel(L('Abbrechen', 'Cancel')).setStyle(ButtonStyle.Secondary),
      ),
    ],
  );
}

/* ---------------- Einreichung ---------------- */

const REVIEW_TEXT_LIMIT = 3800; // Platz für die Angaben in der Team-Nachricht

/** Weitere Antwort-Embeds, wenn nicht alles in die Hauptnachricht passt. */
function overflowEmbeds(application, answers, hide) {
  if (hide) return [];
  return answerFmt
    .split(answerFmt.blocks(answers), REVIEW_TEXT_LIMIT)
    .slice(1)
    .map((part, i) => new EmbedBuilder().setColor(config.branding.color).setTitle(L('📋 Angaben (Teil {part}) – Bewerbung #{id}', '📋 Details (part {part}) – application #{id}', { part: i + 2, id: application.id })).setDescription(part));
}

function buildReviewMessage(application, answers, type) {
  const cfg = appModel.typeCfg(type ?? (application.type_id ? appModel.getType(application.type_id) : null));
  const embed = new EmbedBuilder()
    .setColor(
      application.status === 'accepted' ? config.branding.success : application.status === 'rejected' ? config.branding.danger : config.branding.color,
    )
    .setTitle(`📋 ${L('Bewerbung', 'Application')} #${application.id} – ${application.type_name}`)
    .setDescription(
      cfg.hideAnswers
        ? L('**📋 Angaben**\n🔒 Ausgeblendet – nur im Dashboard einsehbar.', '**📋 Details**\n🔒 Hidden – only visible in the dashboard.')
        : `**${L('📋 Angaben', '📋 Details')}**\n${answerFmt.split(answerFmt.blocks(answers), REVIEW_TEXT_LIMIT)[0] || L('*(keine)*', '*(none)*')}`,
    )
    .addFields(
      { name: L('Bewerber', 'Applicant'), value: `<@${application.user_id}>\n${application.user_tag ?? application.user_id}`, inline: true },
      { name: L('Eingereicht', 'Submitted'), value: discordTimestamp(application.created_at, 'R'), inline: true },
      { name: 'Status', value: statusLabel(application.status), inline: true },
    )
    .setTimestamp(application.created_at);

  if (cfg.showStats) {
    embed.addFields(
      { name: L('Methode', 'Method'), value: application.source === 'dm' ? L('Direktnachricht', 'Direct message') : METHOD_LABEL[application.source] ?? '–', inline: true },
      { name: L('Ausfüllzeit', 'Time taken'), value: application.duration_ms ? formatDuration(application.duration_ms) : '–', inline: true },
    );
  }

  const emoji = buttonEmojis.forGuild(application.guild_id, 'applications');
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`app:accept:${application.id}`).setLabel(L('Annehmen', 'Accept')).setEmoji(emoji('accept')).setStyle(ButtonStyle.Success).setDisabled(application.status !== 'pending'),
    new ButtonBuilder().setCustomId(`app:reject:${application.id}`).setLabel(L('Ablehnen', 'Reject')).setEmoji(emoji('reject')).setStyle(ButtonStyle.Danger).setDisabled(application.status !== 'pending'),
    new ButtonBuilder().setCustomId(`app:chat:${application.id}`).setLabel('Chat').setEmoji(emoji('chat')).setStyle(ButtonStyle.Primary),
  );
  return { embeds: [embed], components: [row] };
}

/** Rollen hinzufügen/entfernen; liefert Hinweise zu Fehlschlägen. */
async function applyRoles(guild, member, addCsv, removeCsv, reason) {
  const notes = [];
  const run = async (csv, action) => {
    for (const id of idsOf(csv)) {
      const role = guild.roles.cache.get(id) ?? (await guild.roles.fetch(id).catch(() => null));
      const can = botCanManageRole(guild, role);
      if (!role || !can.ok) {
        notes.push(`⚠️ ${L('Rolle', 'Role')} ${role ? `**${role.name}**` : id}: ${can.reason}`);
        continue;
      }
      await member.roles[action](role, reason).catch((err) => notes.push(`⚠️ ${L('Rolle', 'Role')} **${role.name}**: ${err.message}`));
    }
  };
  await run(addCsv, 'add');
  await run(removeCsv, 'remove');
  return notes;
}

/**
 * Speichert eine eingereichte Bewerbung und postet sie in den Bewerbungs-Kanal.
 * @param {object} user  { id, tag }
 * @param {{source?: 'dm'|'web', durationMs?: number}} [opts]
 */
async function submitApplication(guild, user, type, answers, opts = {}) {
  const settings = settingsModel.get(guild.id);
  const cfg = appModel.typeCfg(type);

  const application = appModel.createApplication({
    guildId: guild.id,
    typeId: type.id,
    typeName: type.name,
    userId: user.id,
    userTag: user.tag,
    answers,
    durationMs: opts.durationMs,
    source: opts.source ?? 'dm',
  });

  const channel = await fetchChannel(guild, cfg.pendingChannelId || settings.application_channel_id);
  let message = null;
  if (channel && channel.isTextBased()) {
    const payload = buildReviewMessage(application, answers, type);
    const pings = idsOf(cfg.pingRoleIds);
    if (!pings.length && settings.application_team_role_id) pings.push(settings.application_team_role_id);
    if (pings.length) payload.content = pings.map((id) => `<@&${id}>`).join(' ');
    message = await channel.send(payload).catch(() => null);
    if (message) {
      appModel.setApplicationMessage(application.id, channel.id, message.id);
      for (const e of overflowEmbeds(application, answers, cfg.hideAnswers)) await channel.send({ embeds: [e] }).catch(() => null);
      if (cfg.staffThreads) {
        const thread = await message
          .startThread({ name: `${L('Bewerbung', 'Application')} #${application.id} – ${user.tag ?? user.id}`.slice(0, 100), autoArchiveDuration: 1440 })
          .catch(() => null);
        if (thread) appModel.setThread(application.id, thread.id);
      }
    }
  }

  // Rollen beim Einreichen (Wartet-Rollen geben, andere entfernen)
  if (cfg.pendingRoleIds || cfg.submitRemovalRoleIds) {
    const member = await guild.members.fetch(user.id).catch(() => null);
    if (member) await applyRoles(guild, member, cfg.pendingRoleIds, cfg.submitRemovalRoleIds, L('Bewerbung #{id} eingereicht', 'Application #{id} submitted', { id: application.id }));
  }

  await logService.log({
    guildId: guild.id,
    category: 'application',
    type: 'application_create',
    title: L('📋 Bewerbung erstellt', '📋 Application submitted'),
    color: config.branding.color,
    fields: [
      { name: L('Bewerbung', 'Application'), value: `#${application.id} – ${type.name}`, inline: true },
      { name: L('Bewerber', 'Applicant'), value: `<@${user.id}>`, inline: true },
    ],
    actorId: user.id,
    meta: { applicationId: application.id, typeId: type.id },
  });

  if (type.auto_chat) {
    await openChat(guild, application, null).catch((err) => logger.warn(`[application] Auto-Chat für #${application.id}: ${err.message}`));
  }
  return application;
}

/* ---------------- Entscheidung ---------------- */

/**
 * Nimmt eine Bewerbung an oder lehnt sie ab (Nachrichten, Kanäle und Rollen aus den Einstellungen der Bewerbung).
 * @param {'accepted'|'rejected'} decision
 */
async function reviewApplication(guild, applicationId, reviewer, decision, note) {
  const application = appModel.getApplication(applicationId);
  if (!application) throw new Error(L('Bewerbung nicht gefunden.', 'Application not found.'));
  if (application.status !== 'pending') throw new Error(L('Diese Bewerbung wurde bereits bearbeitet ({status}).', 'This application has already been reviewed ({status}).', { status: statusLabel(application.status) }));

  const type = application.type_id ? appModel.getType(application.type_id) : null;
  const cfg = appModel.typeCfg(type);
  const accepted = decision === 'accepted';
  const updated = appModel.reviewApplication(applicationId, { status: decision, reviewerId: reviewer.id, note });
  const answers = JSON.parse(updated.answers_json || '[]');

  // Nachricht aktualisieren – bei eigenem Annahme-/Ablehn-Kanal dorthin verschieben
  const payload = buildReviewMessage(updated, answers, type);
  payload.content = `${L('Bearbeitet von', 'Reviewed by')} <@${reviewer.id}> • ${statusLabel(decision)}`;
  const oldChannel = await fetchChannel(guild, updated.channel_id);
  const oldMessage = oldChannel && updated.message_id ? await oldChannel.messages.fetch(updated.message_id).catch(() => null) : null;
  const targetId = accepted ? cfg.acceptedChannelId : cfg.deniedChannelId;
  const target = targetId && targetId !== updated.channel_id ? await fetchChannel(guild, targetId) : null;
  if (target && target.isTextBased()) {
    const moved = await target.send(payload).catch(() => null);
    if (moved) {
      appModel.setApplicationMessage(applicationId, target.id, moved.id);
      await oldMessage?.delete().catch(() => null);
    } else {
      await oldMessage?.edit(payload).catch(() => null);
    }
  } else {
    await oldMessage?.edit(payload).catch(() => null);
  }

  // Rollen
  let roleNote = '';
  const member = await guild.members.fetch(updated.user_id).catch(() => null);
  if (member) {
    const notes = await applyRoles(
      guild,
      member,
      accepted ? cfg.acceptedRoleIds : cfg.deniedRoleIds,
      [accepted ? cfg.acceptedRemovalRoleIds : cfg.deniedRemovalRoleIds, cfg.pendingRoleIds].filter(Boolean).join(','),
      accepted
        ? L('Bewerbung #{id} angenommen', 'Application #{id} accepted', { id: applicationId })
        : L('Bewerbung #{id} abgelehnt', 'Application #{id} rejected', { id: applicationId }),
    );
    const given = idsOf(accepted ? cfg.acceptedRoleIds : cfg.deniedRoleIds);
    roleNote = notes.length ? `\n${notes.join('\n')}` : given.length ? `\n✅ ${L('Rolle(n) vergeben', 'Role(s) given')}: ${given.map((id) => `<@&${id}>`).join(' ')}` : '';
  }

  // Bewerber per DM informieren
  if (member) {
    const vars = { applicationName: updated.type_name ?? '', user: `<@${reviewer.id}>`, applicant: `<@${updated.user_id}>`, server: guild.name, note: note ?? '' };
    const body = fillTemplate(D(accepted ? cfg.acceptedMessage : cfg.deniedMessage), vars) + (note ? `\n\n**${L('Nachricht vom Team', 'Message from the team')}:** ${note}` : '');
    const dm = accepted ? embeds.success(L('✅ Bewerbung angenommen', '✅ Application accepted'), body) : embeds.error(L('❌ Bewerbung abgelehnt', '❌ Application rejected'), body);
    dm.setFooter({ text: guild.name });
    styleEmbed(dm, accepted ? cfg.embeds.accepted : cfg.embeds.denied, vars);
    await member.send({ embeds: [dm] }).catch(() => null);
  }

  // Ist ein Chat offen, das Ergebnis dort festhalten
  const chat = ticketsModel.getActiveByApplication(applicationId);
  if (chat?.status === 'open') {
    const chatChannel = await fetchChannel(guild, chat.channel_id);
    await chatChannel
      ?.send({
        embeds: [
          (accepted
            ? embeds.success(L('✅ Bewerbung angenommen', '✅ Application accepted'), L('{user} hat die Bewerbung angenommen.', '{user} accepted the application.', { user: `<@${reviewer.id}>` }))
            : embeds.error(L('❌ Bewerbung abgelehnt', '❌ Application rejected'), L('{user} hat die Bewerbung abgelehnt.', '{user} rejected the application.', { user: `<@${reviewer.id}>` }))
          ).addFields(note ? [{ name: L('Nachricht vom Team', 'Message from the team'), value: note.slice(0, 1024) }] : []),
        ],
      })
      .catch(() => null);
  }

  await logService.log({
    guildId: guild.id,
    category: 'application',
    type: accepted ? 'application_accept' : 'application_reject',
    title: accepted ? L('✅ Bewerbung angenommen', '✅ Application accepted') : L('❌ Bewerbung abgelehnt', '❌ Application rejected'),
    color: accepted ? config.branding.success : config.branding.danger,
    fields: [
      { name: L('Bewerbung', 'Application'), value: `#${applicationId} – ${updated.type_name}`, inline: true },
      { name: L('Bewerber', 'Applicant'), value: `<@${updated.user_id}>`, inline: true },
      { name: L('Bearbeiter', 'Reviewer'), value: `<@${reviewer.id}>`, inline: true },
      note ? { name: L('Notiz', 'Note'), value: note.slice(0, 1024), inline: false } : null,
    ].filter(Boolean),
    actorId: reviewer.id,
    meta: { applicationId, decision },
  });

  return { application: updated, roleNote };
}

/** Bewerbung samt Nachricht löschen. */
async function deleteSubmission(guild, application) {
  const channel = await fetchChannel(guild, application.channel_id);
  if (channel && application.message_id) await channel.messages.delete(application.message_id).catch(() => null);
  appModel.deleteApplication(application.id);
}

/** Bewerber verlässt den Server: offene Bewerbungen nach der Einstellung „Aktion beim Verlassen“ behandeln. */
async function onMemberLeave(member) {
  const session = appModel.getSessionByUser(member.id);
  if (session && session.guild_id === member.guild.id) appModel.deleteSession(session.id);

  for (const application of appModel.listPendingByUser(member.guild.id, member.id)) {
    const type = application.type_id ? appModel.getType(application.type_id) : null;
    const action = appModel.typeCfg(type).onLeave;
    if (action === 'deny') {
      await reviewApplication(member.guild, application.id, { id: client.user.id, tag: client.user.tag }, 'rejected', L('Der Bewerber hat den Server verlassen.', 'The applicant left the server.')).catch((err) =>
        logger.warn(`[application] onLeave deny #${application.id}: ${err.message}`),
      );
    } else if (action === 'delete') {
      await deleteSubmission(member.guild, application).catch((err) => logger.warn(`[application] onLeave delete #${application.id}: ${err.message}`));
    }
  }
}

/* ---------------- Bewerber-Chat ---------------- */

const CHAT_PERMS = [
  PermissionsBitField.Flags.ViewChannel,
  PermissionsBitField.Flags.SendMessages,
  PermissionsBitField.Flags.ReadMessageHistory,
  PermissionsBitField.Flags.AttachFiles,
  PermissionsBitField.Flags.EmbedLinks,
];

function chatChannelName(user) {
  const base = String(user.username ?? user.tag ?? user.id)
    .toLowerCase()
    .replace(/[^a-z0-9\-_]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `bewerbung-${base || user.id}`;
}

/** Discord-Kategorie für Bewerber-Chats: Bewerbung > Server-Standard > keine (oberste Ebene). */
function chatCategoryId(type, settings) {
  return type?.chat_category_id || settings.application_chat_category_id || null;
}

/**
 * Öffnet einen privaten Chat (Ticket) zwischen Team und Bewerber.
 * Existiert bereits ein Chat, wird er wiederverwendet (ein geschlossener wird wieder geöffnet).
 * @param {{id:string}|null} staff  Teammitglied, das den Chat öffnet (null = automatisch bei Eingang)
 * @returns {Promise<{ channel, ticket, created: boolean }>}
 */
function openChat(guild, application, staff) {
  // Klicken zwei Teammitglieder gleichzeitig, bekommen beide denselben Chat
  if (!openingChats.has(application.id)) {
    openingChats.set(application.id, openChatInner(guild, application, staff).finally(() => openingChats.delete(application.id)));
  }
  return openingChats.get(application.id);
}
const openingChats = new Map(); // Bewerbungs-ID -> Promise

async function openChatInner(guild, application, staff) {
  const settings = settingsModel.get(guild.id);
  const embedColor = config.branding.color;

  const existing = ticketsModel.getActiveByApplication(application.id);
  if (existing) {
    const channel = await fetchChannel(guild, existing.channel_id);
    if (channel) {
      if (existing.status === 'closed') {
        await require('./ticketService').reopenTicket(channel, { id: staff?.id ?? client.user?.id });
      }
      return { channel, ticket: ticketsModel.get(existing.id), created: false };
    }
    ticketsModel.markDeleted(existing.id, staff?.id ?? client.user?.id); // Kanal wurde manuell gelöscht
  }

  const member = await guild.members.fetch(application.user_id).catch(() => null);
  if (!member) throw new Error(L('Der Bewerber ist nicht (mehr) auf diesem Server.', 'The applicant is not (or no longer) on this server.'));

  const me = guild.members.me;
  if (!me?.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
    throw new Error(L('Dem Bot fehlt die Berechtigung „Kanäle verwalten“.', 'The bot is missing the “Manage Channels” permission.'));
  }

  const type = application.type_id ? appModel.getType(application.type_id) : null;
  const parentId = chatCategoryId(type, settings);
  let parent = null;
  if (parentId) {
    parent = await fetchChannel(guild, parentId);
    if (!parent || parent.type !== ChannelType.GuildCategory) {
      throw new Error(L('Die eingestellte Kategorie für Bewerber-Chats existiert nicht mehr.', 'The configured category for applicant chats no longer exists.'));
    }
  }

  const teamRoleIds = [...new Set([settings.application_team_role_id, ...idsOf(appModel.typeCfg(type).managerRoleIds)].filter((id) => id && guild.roles.cache.has(id)))];
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] },
    { id: member.id, allow: CHAT_PERMS },
    { id: me.id, allow: [...CHAT_PERMS, PermissionsBitField.Flags.ManageChannels, PermissionsBitField.Flags.ManageMessages] },
    ...teamRoleIds.map((id) => ({ id, allow: CHAT_PERMS })),
  ];

  const channel = await guild.channels.create({
    name: chatChannelName(member.user),
    type: ChannelType.GuildText,
    ...(parent ? { parent: parent.id } : {}),
    permissionOverwrites: overwrites,
    topic: `${L('Bewerbung', 'Application')} #${application.id}${application.type_name ? ' • ' + application.type_name : ''} • ${L('Bewerber', 'Applicant')}: ${member.user.tag} (${member.id})`,
  });

  const ticket = ticketsModel.createApplicationChat({ guildId: guild.id, channelId: channel.id, applicationId: application.id, openerId: member.id });
  ticketsModel.touch(ticket.id);

  const typeCfg = appModel.typeCfg(type);
  const vars = { applicationName: application.type_name ?? '', applicant: `<@${member.id}>`, user: staff ? `<@${staff.id}>` : '', server: guild.name, id: String(application.id) };
  // Eingereichte Angaben stehen direkt in der Eröffnungs-Nachricht des Chats
  const chatText = fillTemplate(typeCfg.chatMessage || L('Hallo {applicant}, das Team möchte sich mit dir über deine Bewerbung unterhalten.\nBitte beantworte Rückfragen hier im Chat.', 'Hi {applicant}, the team would like to talk to you about your application.\nPlease answer any questions here in the chat.', { applicant: '{applicant}' }), vars).slice(0, 2000);
  const [firstPart, ...moreParts] = answerFmt.split(answerFmt.blocks(JSON.parse(application.answers_json || '[]')), 4096 - chatText.length - 40);
  const welcome = new EmbedBuilder()
    .setColor(embedColor)
    .setTitle(`💬 ${L('Bewerbung', 'Application')} #${application.id}${application.type_name ? ` – ${application.type_name}` : ''}`)
    .setDescription(firstPart ? `${chatText}\n\n**${L('📋 Angaben', '📋 Details')}**\n${firstPart}` : chatText)
    .addFields(
      { name: L('Bewerber', 'Applicant'), value: `<@${member.id}>`, inline: true },
      { name: 'Status', value: statusLabel(application.status), inline: true },
      ...(staff ? [{ name: L('Geöffnet von', 'Opened by'), value: `<@${staff.id}>`, inline: true }] : []),
    )
    .setTimestamp();
  styleEmbed(welcome, typeCfg.embeds.chat, vars);

  await channel.send({
    content: [`<@${member.id}>`, ...teamRoleIds.map((id) => `<@&${id}>`)].join(' • '),
    embeds: [welcome],
    components: [require('./ticketService').buildManagementRow(ticket)],
  });

  // Sehr lange Bewerbungen: restliche Angaben als Fortsetzung
  for (const part of moreParts) {
    await channel.send({ embeds: [new EmbedBuilder().setColor(embedColor).setDescription(part)] }).catch(() => null);
  }

  await member
    .send({
      embeds: [
        embeds.info(
          L('💬 Chat zu deiner Bewerbung', '💬 Chat about your application'),
          L('Das Team von **{guild}** hat einen Chat zu deiner Bewerbung als **{type}** geöffnet: {channel}', 'The team of **{guild}** opened a chat about your application as **{type}**: {channel}', {
            guild: guild.name, type: application.type_name ?? L('Bewerbung', 'Application'), channel: `<#${channel.id}>`,
          }),
        ),
      ],
    })
    .catch(() => null);

  await logService.log({
    guildId: guild.id,
    category: 'application',
    type: 'application_chat',
    title: L('💬 Bewerber-Chat geöffnet', '💬 Applicant chat opened'),
    color: config.branding.color,
    fields: [
      { name: L('Bewerbung', 'Application'), value: `#${application.id} – ${application.type_name ?? '?'}`, inline: true },
      { name: L('Bewerber', 'Applicant'), value: `<@${member.id}>`, inline: true },
      { name: L('Kanal', 'Channel'), value: `<#${channel.id}>`, inline: true },
      staff ? { name: L('Geöffnet von', 'Opened by'), value: `<@${staff.id}>`, inline: true } : null,
    ].filter(Boolean),
    actorId: staff?.id ?? member.id,
    meta: { applicationId: application.id, channelId: channel.id },
  });

  return { channel, ticket, created: true };
}

module.exports = {
  METHOD_LABEL,
  fillTemplate,
  styleEmbed,
  formatDuration,
  buildPanelMessage,
  sendPanel,
  refreshPanelMessage,
  eligibilityError,
  beginApplication,
  buildReviewMessage,
  submitApplication,
  reviewApplication,
  deleteSubmission,
  onMemberLeave,
  openChat,
  statusLabel,
};
