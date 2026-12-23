'use strict';

const db = require('../db');

/**
 * Ticket-Datensaetze.
 */

function create({ guildId, channelId, number, openerId, subject, panelId, categoryId, categoryLabel }) {
  const info = db
    .prepare(
      `INSERT INTO tickets
        (guild_id, channel_id, number, opener_id, subject, panel_id, category_id, category_label, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    )
    .run(
      guildId,
      channelId,
      number,
      openerId,
      subject ?? null,
      panelId ?? null,
      categoryId ?? null,
      categoryLabel ?? null,
      Date.now(),
    );
  return get(info.lastInsertRowid);
}

/** ModMail-Ticket (DM an den Bot). Nutzt dieselbe Tabelle mit is_modmail = 1. */
function createModmail({ guildId, channelId, number, openerId, dmChannelId }) {
  const info = db
    .prepare(
      `INSERT INTO tickets
        (guild_id, channel_id, number, opener_id, status, created_at, is_modmail, dm_channel_id)
       VALUES (?, ?, ?, ?, 'open', ?, 1, ?)`,
    )
    .run(guildId, channelId, number, openerId, Date.now(), dmChannelId ?? null);
  return get(info.lastInsertRowid);
}

/** Bewerber-Chat: Ticket ohne Panel, verknüpft mit einer Bewerbung (application_id). Nummer = Bewerbungs-ID. */
function createApplicationChat({ guildId, channelId, applicationId, openerId }) {
  const info = db
    .prepare(
      `INSERT INTO tickets
        (guild_id, channel_id, number, opener_id, category_label, status, created_at, application_id)
       VALUES (?, ?, ?, ?, 'Bewerbung', 'open', ?, ?)`,
    )
    .run(guildId, channelId, applicationId, openerId, Date.now(), applicationId);
  return get(info.lastInsertRowid);
}

/** Aktueller (nicht gelöschter) Chat einer Bewerbung. */
function getActiveByApplication(applicationId) {
  return db
    .prepare("SELECT * FROM tickets WHERE application_id = ? AND status != 'deleted' ORDER BY id DESC LIMIT 1")
    .get(applicationId);
}

function get(id) {
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
}

function getByChannel(channelId) {
  return db.prepare('SELECT * FROM tickets WHERE channel_id = ?').get(channelId);
}

/** Offenes ODER geschlossenes (aber nicht gelöschtes) ModMail-Ticket eines Nutzers – über alle Server. */
function findActiveModmailForUser(userId) {
  return db
    .prepare("SELECT * FROM tickets WHERE opener_id = ? AND is_modmail = 1 AND status IN ('open','closed') ORDER BY id DESC LIMIT 1")
    .get(userId);
}

/** Aktivitätszeitstempel aktualisieren (für Auto-Close). */
function touch(id) {
  db.prepare('UPDATE tickets SET last_activity_at = ?, alerted_at = NULL, team_alerted_at = NULL WHERE id = ?').run(Date.now(), id);
}
function touchByChannel(channelId) {
  db.prepare('UPDATE tickets SET last_activity_at = ?, alerted_at = NULL, team_alerted_at = NULL WHERE channel_id = ?').run(Date.now(), channelId);
}

/** Zustände der Automationen (Erinnerung an den Ersteller / an das Team). */
function setAlerted(id, ts) {
  db.prepare('UPDATE tickets SET alerted_at = ? WHERE id = ?').run(ts ?? null, id);
}
function setTeamAlerted(id, ts) {
  db.prepare('UPDATE tickets SET team_alerted_at = ? WHERE id = ?').run(ts ?? null, id);
}

/** Close-Request: Team fragt den Ersteller, ob das Ticket geschlossen werden kann. */
function setCloseRequest(id, userId) {
  db.prepare('UPDATE tickets SET close_request_by = ?, close_request_at = ? WHERE id = ?').run(userId ?? null, userId ? Date.now() : null, id);
}

/** Antworten des Schließen-Formulars (JSON). */
function setCloseAnswers(id, answers) {
  db.prepare('UPDATE tickets SET close_answers = ? WHERE id = ?').run(answers && answers.length ? JSON.stringify(answers) : null, id);
}

/** Offene Tickets, deren letzte Aktivität älter als `beforeTs` ist. */
function listStaleOpen(beforeTs) {
  return db
    .prepare(
      "SELECT * FROM tickets WHERE status = 'open' AND panel_id IS NOT NULL AND COALESCE(last_activity_at, created_at) < ?",
    )
    .all(beforeTs);
}

/** Offene Tickets eines Nutzers – optional nur in einer Ticket-Kategorie. */
function countOpenByUser(guildId, userId, categoryId = null) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND opener_id = ? AND status IN ('open','closed') AND application_id IS NULL AND COALESCE(is_modmail, 0) = 0${categoryId ? ' AND category_id = ?' : ''}`,
    )
    .get(guildId, userId, ...(categoryId ? [categoryId] : [])).n;
}

/** Tickets, die ein Nutzer seit `sinceTs` erstellt hat (egal welcher Status) – für den Spam-Schutz. */
function countCreatedSince(guildId, userId, sinceTs, categoryId = null) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND opener_id = ? AND created_at >= ? AND application_id IS NULL AND COALESCE(is_modmail, 0) = 0${categoryId ? ' AND category_id = ?' : ''}`,
    )
    .get(guildId, userId, sinceTs, ...(categoryId ? [categoryId] : [])).n;
}

/** Offene (und geschlossene, aber nicht gelöschte) Tickets einer Kategorie – für Auslastung. */
function countOpenByCategory(categoryId) {
  return db
    .prepare("SELECT COUNT(*) AS n FROM tickets WHERE category_id = ? AND status = 'open'")
    .get(categoryId).n;
}

function listOpenByUser(guildId, userId) {
  return db
    .prepare("SELECT * FROM tickets WHERE guild_id = ? AND opener_id = ? AND status = 'open'")
    .all(guildId, userId);
}

function listByGuild(guildId, { status, limit = 100 } = {}) {
  const cols = 't.*, (SELECT message_count FROM ticket_transcripts x WHERE x.ticket_id = t.id) AS transcript_messages';
  if (status) {
    return db
      .prepare(`SELECT ${cols} FROM tickets t WHERE t.guild_id = ? AND t.status = ? AND t.application_id IS NULL ORDER BY t.id DESC LIMIT ?`)
      .all(guildId, status, limit);
  }
  return db
    .prepare(`SELECT ${cols} FROM tickets t WHERE t.guild_id = ? AND t.application_id IS NULL ORDER BY t.id DESC LIMIT ?`)
    .all(guildId, limit);
}

function stats(guildId) {
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END)   AS open,
         SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed,
         SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END) AS deleted,
         COUNT(*) AS total
       FROM tickets WHERE guild_id = ? AND application_id IS NULL`,
    )
    .get(guildId);
  return {
    open: row.open ?? 0,
    closed: row.closed ?? 0,
    deleted: row.deleted ?? 0,
    total: row.total ?? 0,
  };
}

function claim(id, userId) {
  db.prepare('UPDATE tickets SET claimed_by = ?, claimed_at = ?, team_alerted_at = NULL WHERE id = ?').run(
    userId,
    Date.now(),
    id,
  );
  return get(id);
}

function unclaim(id) {
  db.prepare('UPDATE tickets SET claimed_by = NULL, claimed_at = NULL, team_alerted_at = NULL WHERE id = ?').run(id);
  return get(id);
}

function close(id, userId) {
  db.prepare(
    "UPDATE tickets SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?",
  ).run(userId, Date.now(), id);
  return get(id);
}

/** Wieder öffnen zählt als Aktivität – sonst schließt Auto-Close das Ticket beim nächsten Durchlauf sofort wieder. */
function reopen(id) {
  const now = Date.now();
  db.prepare(
    `UPDATE tickets SET status = 'open', reopened_at = ?, closed_at = NULL, closed_by = NULL,
       last_activity_at = ?, alerted_at = NULL, team_alerted_at = NULL WHERE id = ?`,
  ).run(now, now, id);
  return get(id);
}

/** Kanalname vor dem Schließen merken. */
function setOpenName(id, name) {
  db.prepare('UPDATE tickets SET open_name = ? WHERE id = ?').run(name ?? null, id);
}

/** Alle nicht gelöschten Tickets eines Servers (für den Abgleich mit den vorhandenen Kanälen). */
function listExisting(guildId) {
  return db.prepare("SELECT * FROM tickets WHERE guild_id = ? AND status IN ('open','closed')").all(guildId);
}

function markDeleted(id, userId) {
  db.prepare(
    "UPDATE tickets SET status = 'deleted', deleted_by = ?, deleted_at = ? WHERE id = ?",
  ).run(userId, Date.now(), id);
  return get(id);
}

module.exports = {
  countOpenByCategory,
  setAlerted,
  setTeamAlerted,
  setCloseRequest,
  setCloseAnswers,
  create,
  createModmail,
  createApplicationChat,
  getActiveByApplication,
  findActiveModmailForUser,
  get,
  getByChannel,
  touch,
  touchByChannel,
  listStaleOpen,
  countOpenByUser,
  countCreatedSince,
  listOpenByUser,
  listByGuild,
  stats,
  claim,
  unclaim,
  close,
  reopen,
  setOpenName,
  listExisting,
  markDeleted,
};
