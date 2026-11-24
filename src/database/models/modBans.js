'use strict';

const db = require('../db');

/**
 * Ban-Verlauf pro Server. Ein Eintrag ist „aktiv“, solange der Nutzer gebannt ist.
 * Zeitbanns haben expires_at; der Scheduler hebt sie nach Ablauf auf.
 */

function get(id) {
  return db.prepare('SELECT * FROM mod_bans WHERE id = ?').get(id);
}

function findActive(guildId, userId) {
  return db
    .prepare('SELECT * FROM mod_bans WHERE guild_id = ? AND user_id = ? AND active = 1 ORDER BY created_at DESC LIMIT 1')
    .get(guildId, userId);
}

function create(row) {
  const info = db
    .prepare(
      `INSERT INTO mod_bans
        (guild_id, user_id, user_tag, moderator_id, moderator_tag, reason, source, soft, delete_seconds, created_at, expires_at, active)
       VALUES (@guild_id, @user_id, @user_tag, @moderator_id, @moderator_tag, @reason, @source, @soft, @delete_seconds, @created_at, @expires_at, @active)`,
    )
    .run({
      user_tag: null,
      moderator_id: null,
      moderator_tag: null,
      reason: null,
      source: 'command',
      soft: 0,
      delete_seconds: 0,
      created_at: Date.now(),
      expires_at: null,
      active: 1,
      ...row,
    });
  return get(info.lastInsertRowid);
}

/** Bestehenden aktiven Bann ändern (z. B. erneut gebannt mit anderer Dauer). */
function update(id, patch) {
  const allowed = ['user_tag', 'moderator_id', 'moderator_tag', 'reason', 'source', 'delete_seconds', 'expires_at'];
  const keys = Object.keys(patch).filter((k) => allowed.includes(k));
  if (!keys.length) return get(id);
  db.prepare(`UPDATE mod_bans SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...patch, id });
  return get(id);
}

/** Alle aktiven Einträge eines Nutzers beenden. */
function revoke(guildId, userId, { by, reason } = {}) {
  return db
    .prepare('UPDATE mod_bans SET active = 0, revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE guild_id = ? AND user_id = ? AND active = 1')
    .run(Date.now(), by ?? null, reason ?? null, guildId, userId).changes;
}

/** Abgelaufene Zeitbanns (alle Server). */
function listExpired(now = Date.now()) {
  return db.prepare('SELECT * FROM mod_bans WHERE active = 1 AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC').all(now);
}

function listActive(guildId, { q, limit = 500 } = {}) {
  const like = q ? `%${String(q).trim()}%` : null;
  return db
    .prepare(
      `SELECT * FROM mod_bans WHERE guild_id = ? AND active = 1
       ${like ? 'AND (user_id LIKE @like OR user_tag LIKE @like OR reason LIKE @like)' : ''}
       ORDER BY created_at DESC LIMIT ${Number(limit) || 500}`,
    )
    .all(guildId, ...(like ? [{ like }] : []));
}

function listHistory(guildId, { q, limit = 200 } = {}) {
  const like = q ? `%${String(q).trim()}%` : null;
  return db
    .prepare(
      `SELECT * FROM mod_bans WHERE guild_id = ?
       ${like ? 'AND (user_id LIKE @like OR user_tag LIKE @like OR reason LIKE @like)' : ''}
       ORDER BY created_at DESC LIMIT ${Number(limit) || 200}`,
    )
    .all(guildId, ...(like ? [{ like }] : []));
}

function listByUser(guildId, userId, limit = 25) {
  return db.prepare('SELECT * FROM mod_bans WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?').all(guildId, userId, limit);
}

function countActive(guildId) {
  return db.prepare('SELECT COUNT(*) AS n FROM mod_bans WHERE guild_id = ? AND active = 1').get(guildId).n;
}

module.exports = { get, findActive, create, update, revoke, listExpired, listActive, listHistory, listByUser, countActive };
