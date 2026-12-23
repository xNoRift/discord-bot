'use strict';

const i18n = require('../utils/i18n');

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder } = require('discord.js');
const client = require('../core/client');
const appModel = require('../database/models/applications');
const applicationService = require('./applicationService');
const embeds = require('../utils/embeds');
const optionEmbeds = require('../utils/optionEmbeds');
const config = require('../../config/config');
const logger = require('../utils/logger');
const { L, D } = require('../utils/i18n');

/**
 * Bewerbung per Direktnachricht: Der Bot stellt die Fragen nacheinander in der DM.
 * Der Stand steckt in application_sessions (überlebt einen Neustart), max. eine Sitzung je Nutzer.
 */

const CANCEL_WORDS = ['abbrechen', 'cancel', 'stop'];

function cancelRow(sessionId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`app:dmcancel:${sessionId}`).setLabel(L('Abbrechen', 'Cancel')).setStyle(ButtonStyle.Secondary),
  );
}

function questionEmbed(session, type, questions) {
  const q = questions[session.step];
  const hints = [];
  hints.push(q.required ? L('Pflichtfrage', 'Required') : L('Optional – schreibe `-` zum Überspringen', 'Optional – type `-` to skip'));
  if (q.style === 'number') {
    const range = [q.min_length > 0 ? `min. ${q.min_length}` : '', q.max_length > 0 ? `max. ${q.max_length}` : ''].filter(Boolean).join(', ');
    hints.push(L('Antworte mit einer Zahl', 'Answer with a number') + (range ? ` (${range})` : ''));
  } else if (q.style === 'choice' && q.options.length) {
    hints.push(L('Wähle eine Option im Menü (oder schreibe sie)', 'Pick an option in the menu (or type it)'));
  } else if (q.min_length > 0 || q.max_length > 0) {
    const range = [q.min_length > 0 ? `${L('mind.', 'min.')} ${q.min_length}` : '', q.max_length > 0 ? `max. ${q.max_length}` : ''].filter(Boolean).join(', ');
    hints.push(`${range} ${L('Zeichen', 'characters')}`);
  }
  const e = new EmbedBuilder()
    .setColor(config.branding.color)
    .setTitle(`📋 ${type.name} – ${L('Frage', 'Question')} ${session.step + 1}/${questions.length}`)
    .setDescription(`**${q.label}**${q.description ? `\n${q.description}` : ''}`)
    .setFooter({ text: hints.join(' • ') });
  return e;
}

async function sendQuestion(user, session, type, questions) {
  const q = questions[session.step];
  const components = [];
  const embed = questionEmbed(session, type, questions);
  if (q.style === 'choice' && q.options.length) {
    // Discord: max. 25 Optionen je Menü, 4 Menüs + Abbrechen-Zeile je Nachricht -> ab 100 Optionen zusätzlich als Text antworten
    for (let start = 0, k = 0; start < q.options.length && k < 4; start += 25, k++) {
      components.push(
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`app:dmsel:${session.id}:${session.step}:${k}`)
            .setPlaceholder(q.options.length > 25 ? `${L('Wähle eine Option …', 'Choose an option …')} (${k + 1})` : L('Wähle eine Option …', 'Choose an option …'))
            .addOptions(q.options.slice(start, start + 25).map((o, i) => ({ label: o.slice(0, 100), value: String(start + i) }))),
        ),
      );
    }
    if (q.options.length > 100) {
      embed.setDescription(`${embed.data.description}\n\n**${L('Weitere Antworten (schreibe sie einfach):', 'More answers (just type them):')}**\n${q.options.slice(100).join(' · ').slice(0, 1500)}`);
    }
  }
  components.push(cancelRow(session.id));
  await user.send({ embeds: [embed], components });
}

/** Startet die DM-Sitzung (nach „Starten“). Wirft bei Problemen eine verständliche Fehlermeldung. */
async function start(user, guild, type) {
  if (appModel.getSessionByUser(user.id)) throw new Error(L('Du hast bereits eine laufende Bewerbung.', 'You already have an application in progress.'));
  const cfg = appModel.typeCfg(type);
  const questions = appModel.listQuestions(type.id);
  const session = appModel.createSession({ guildId: guild.id, typeId: type.id, userId: user.id, timeLimitMin: cfg.timeLimitMin });
  try {
    await user.send({
      embeds: [
        embeds
          .info(
            `📋 ${L('Bewerbung', 'Application')}: ${type.name}`,
            L(
              'Los geht\'s! Ich stelle dir **{n}** Frage(n). Antworte einfach hier im Chat.\nDu hast **{time}** Zeit. Schreibe `abbrechen`, um zu stoppen.',
              'Let\'s go! I\'ll ask you **{n}** question(s). Just answer here in the chat.\nYou have **{time}**. Type `cancel` to stop.',
              { n: questions.length, time: applicationService.formatDuration(cfg.timeLimitMin * 60_000) },
            ),
          )
          .setFooter({ text: guild.name }),
      ],
    });
    await sendQuestion(user, session, type, questions);
  } catch (err) {
    appModel.deleteSession(session.id);
    if (err.code !== 50007) logger.warn(`[application] DM-Start: ${err.message}`);
    throw new Error(L('Ich kann dir keine Direktnachricht schicken. Erlaube in den Privatsphäre-Einstellungen des Servers Direktnachrichten von Servermitgliedern und versuche es erneut.', 'I can\'t send you a direct message. Allow direct messages from server members in the server\'s privacy settings and try again.'));
  }
}

/** Prüft eine Antwort; liefert { value } oder { error }. */
function validate(q, raw) {
  const text = String(raw ?? '').trim();
  if (!text || text === '-') return q.required ? { error: L('Diese Frage ist ein Pflichtfeld – bitte antworte.', 'This question is required – please answer.') } : { value: '' };

  if (q.style === 'choice' && q.options.length) {
    const hit = q.options.find((o) => o.toLowerCase() === text.toLowerCase());
    return hit ? { value: hit } : { error: L('Bitte wähle eine der Optionen im Menü (oder schreibe sie genau so).', 'Please pick one of the options in the menu (or type it exactly).') };
  }
  if (q.style === 'number') {
    const n = Number(text.replace(',', '.'));
    if (!Number.isFinite(n)) return { error: L('Bitte antworte mit einer Zahl.', 'Please answer with a number.') };
    if (q.min_length > 0 && n < q.min_length) return { error: L('Die Zahl muss mindestens {n} sein.', 'The number must be at least {n}.', { n: q.min_length }) };
    if (q.max_length > 0 && n > q.max_length) return { error: L('Die Zahl darf höchstens {n} sein.', 'The number may be at most {n}.', { n: q.max_length }) };
    return { value: String(n) };
  }
  if (q.min_length > 0 && text.length < q.min_length) return { error: L('Deine Antwort ist zu kurz (mindestens {n} Zeichen).', 'Your answer is too short (at least {n} characters).', { n: q.min_length }) };
  if (q.max_length > 0 && text.length > q.max_length) return { error: L('Deine Antwort ist zu lang (höchstens {n} Zeichen).', 'Your answer is too long (at most {n} characters).', { n: q.max_length }) };
  return { value: text.slice(0, 4000) };
}

async function finish(user, session, type, questions, answers) {
  const guild = client.guilds.cache.get(session.guild_id);
  appModel.deleteSession(session.id);
  if (!guild) {
    return user.send({ embeds: [embeds.error(undefined, L('Der Server ist nicht mehr erreichbar. Deine Bewerbung wurde nicht gespeichert.', 'The server is no longer reachable. Your application was not saved.'))] }).catch(() => null);
  }
  try {
    await applicationService.submitApplication(guild, { id: user.id, tag: user.tag }, type, answers, { source: 'dm', durationMs: Date.now() - session.started_at });
    const cfg = appModel.typeCfg(type);
    const vars = { applicationName: type.name, applicant: `<@${user.id}>`, server: guild.name };
    const done = embeds
      .success(L('✅ Bewerbung eingereicht', '✅ Application submitted'), applicationService.fillTemplate(D(cfg.completionMessage) || L('Deine Bewerbung wurde eingereicht.', 'Your application has been submitted.'), vars))
      .setFooter({ text: guild.name });
    await user.send({ embeds: [applicationService.styleEmbed(done, cfg.embeds.completion, vars)] });
  } catch (err) {
    logger.warn(`[application] DM-Bewerbung abschließen: ${err.message}`);
    await user.send({ embeds: [embeds.error(undefined, L('Deine Bewerbung konnte nicht gespeichert werden: {why}', 'Your application could not be saved: {why}', { why: err.message }))] }).catch(() => null);
  }
}

/** Antwort annehmen (Text oder Menüwahl) und weiter zur nächsten Frage bzw. abschließen. */
async function acceptAnswer(user, session, value) {
  const type = appModel.getType(session.type_id);
  const questions = appModel.listQuestions(session.type_id);
  const q = questions[session.step];
  const answers = JSON.parse(session.answers_json || '[]');
  answers.push({ question: q.label, answer: value });
  const next = appModel.updateSession(session.id, { step: session.step + 1, answers });
  // Eigenes Embed der gewählten Antwortmöglichkeit
  if (q.style === 'choice' && q.optionEmbeds?.[value]) {
    const guild = client.guilds.cache.get(session.guild_id);
    const vars = { applicationName: type?.name ?? '', applicant: `<@${user.id}>`, server: guild?.name ?? '' };
    await user.send({ embeds: [optionEmbeds.build(q.optionEmbeds, value, vars, config.branding.color)] }).catch(() => null);
  }
  if (next.step >= questions.length) return finish(user, next, type, questions, answers);
  return sendQuestion(user, next, type, questions);
}

async function cancel(user, session, silent = false) {
  appModel.deleteSession(session.id);
  if (!silent) await user.send({ embeds: [embeds.warning(L('Bewerbung abgebrochen', 'Application cancelled'), L('Du kannst jederzeit neu starten.', 'You can start again at any time.'))] }).catch(() => null);
}

/**
 * DM-Nachricht eines Nutzers. Gibt true zurück, wenn sie Teil einer laufenden Bewerbung war
 * (dann darf ModMail sie nicht zusätzlich verarbeiten).
 */
async function handleDm(message) {
  const session = appModel.getSessionByUser(message.author.id);
  if (!session) return false;
  // In DMs gibt es keinen Server-Kontext -> Sprache des Servers nehmen, auf dem man sich bewirbt
  return i18n.runFor(session.guild_id, () => handleSessionDm(message, session));
}

async function handleSessionDm(message, session) {

  if (session.expires_at < Date.now()) {
    await cancel(message.author, session, true);
    await message.author.send({ embeds: [embeds.warning(L('⌛ Zeit abgelaufen', '⌛ Time is up'), L('Die Zeit für diese Bewerbung ist um. Starte sie bitte neu.', 'The time for this application is up. Please start it again.'))] }).catch(() => null);
    return true;
  }
  if (CANCEL_WORDS.includes(message.content.trim().toLowerCase())) {
    await cancel(message.author, session);
    return true;
  }

  const questions = appModel.listQuestions(session.type_id);
  const q = questions[session.step];
  if (!q) {
    appModel.deleteSession(session.id);
    return false;
  }
  const res = validate(q, message.content);
  if (res.error) {
    await message.author.send({ embeds: [embeds.warning(undefined, res.error)] }).catch(() => null);
    return true;
  }
  await acceptAnswer(message.author, session, res.value);
  return true;
}

/** Abgelaufene Sitzungen aufräumen (Scheduler, jede Minute). */
async function sweep() {
  for (const session of appModel.listExpiredSessions()) {
    await i18n.runFor(session.guild_id, () => expireSession(session));
  }
}

async function expireSession(session) {
  appModel.deleteSession(session.id);
  const user = await client.users.fetch(session.user_id).catch(() => null);
  await user?.send({ embeds: [embeds.warning(L('⌛ Zeit abgelaufen', '⌛ Time is up'), L('Die Zeit für deine Bewerbung ist um. Starte sie bitte neu.', 'The time for your application is up. Please start it again.'))] }).catch(() => null);
}

module.exports = { start, validate, handleDm, acceptAnswer, cancel, sweep };
