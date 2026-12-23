'use strict';
const { dir } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const open = (file) => execFileSync(process.execPath, ['-e', "require('./src/database/db')"], { cwd: root, env: { ...process.env, DATABASE_URL: file } });
const G = '123456789';

function withDb(file, fn) {
  const db = new Database(file);
  try { return fn(db); } finally { db.close(); }
}
const seed = (db) => {
  db.prepare("INSERT INTO guilds (guild_id, name) VALUES (?, 'x')").run(G);
  db.prepare("INSERT INTO guild_settings (guild_id, ticket_name_format, giveaway_ticket_category_id) VALUES (?, 'ticket-{number}', '55')").run(G);
};
const format = (db) => db.prepare('SELECT ticket_name_format AS f FROM guild_settings WHERE guild_id = ?').get(G).f;
const buttons = (db) => db.prepare('SELECT COUNT(*) AS n FROM giveaway_ticket_buttons WHERE guild_id = ?').get(G).n;

test('gewählter Kanalname und gelöschte Buttons überstehen Neustarts', () => {
  const file = path.join(dir, 'a.sqlite');
  open(file);
  withDb(file, seed);
  open(file);
  open(file);
  withDb(file, (db) => {
    assert.equal(format(db), 'ticket-{number}');
    assert.equal(buttons(db), 0);
  });
});

test('bestehende DB vom letzten Stand: Migrationen gelten als erledigt', () => {
  const file = path.join(dir, 'b.sqlite');
  open(file);
  withDb(file, (db) => { seed(db); db.exec('DROP TABLE db_migrations'); });
  open(file);
  withDb(file, (db) => assert.equal(format(db), 'ticket-{number}'));
});

test('sehr alte DB: Migration läuft genau einmal', () => {
  const file = path.join(dir, 'c.sqlite');
  open(file);
  withDb(file, (db) => {
    seed(db);
    db.exec('DROP TABLE db_migrations; ALTER TABLE guild_settings DROP COLUMN ticket_spam_count');
  });
  open(file);
  withDb(file, (db) => {
    assert.equal(format(db), 'ticket-{user}');
    assert.equal(buttons(db), 1);
    db.exec("UPDATE guild_settings SET ticket_name_format = 'ticket-{number}'; DELETE FROM giveaway_ticket_buttons");
  });
  open(file);
  withDb(file, (db) => {
    assert.equal(format(db), 'ticket-{number}');
    assert.equal(buttons(db), 0);
  });
});

test('OAuth-Tokens: gelöschte (NULL) zählen nicht als „verschlüsselt“', () => {
  const db = require('../src/database/db');
  const users = require('../src/database/models/dashboardUsers');
  db.prepare("INSERT INTO dashboard_users (user_id, username, access_token, refresh_token, last_login) VALUES ('1','a',NULL,NULL,1),('2','b','klar','text',1)").run();
  assert.equal(users.encryptLegacyTokens(), 1);
  assert.equal(users.encryptLegacyTokens(), 0);
  assert.equal(users.get('2').access_token, 'klar');
});
