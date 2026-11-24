-- ============================================================
--  Datenbank-Schema (SQLite)
--  Wird bei jedem Start ausgeführt. Alle Tabellen sind
--  "IF NOT EXISTS", bestehende Daten bleiben erhalten.
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ---------- Discord Guilds (Server), auf denen der Bot ist ----------
CREATE TABLE IF NOT EXISTS guilds (
  guild_id   TEXT PRIMARY KEY,
  name       TEXT,
  icon       TEXT,
  owner_id   TEXT,
  member_count INTEGER DEFAULT 0,
  bot_present INTEGER DEFAULT 1,
  joined_at  INTEGER,
  updated_at INTEGER
);

-- ---------- Pro-Server-Einstellungen ----------
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,

  -- Allgemein
  log_channel_id TEXT,
  bot_prefix     TEXT DEFAULT '!',
  embed_color    TEXT,
  timezone       TEXT DEFAULT 'Europe/Berlin',
  bot_language   TEXT DEFAULT 'de',
  mod_log_channel_id TEXT,
  suggestions_enabled     INTEGER DEFAULT 0,
  suggestions_channel_id  TEXT,
  team_role_ids  TEXT,
  autorole_ids     TEXT,
  autorole_bot_ids TEXT,

  -- Willkommens-System
  welcome_enabled     INTEGER DEFAULT 0,
  welcome_channel_id  TEXT,
  welcome_message     TEXT,
  welcome_embed       INTEGER DEFAULT 1,
  welcome_color       TEXT,
  welcome_ping        INTEGER DEFAULT 1,
  welcome_dm_enabled  INTEGER DEFAULT 0,
  welcome_dm_message  TEXT,
  leave_enabled       INTEGER DEFAULT 0,
  leave_channel_id    TEXT,
  leave_message       TEXT,

  -- Temp-Voice ("Join to Create")
  tempvoice_enabled        INTEGER DEFAULT 0,
  tempvoice_hub_channel_id TEXT,
  tempvoice_category_id    TEXT,
  tempvoice_name_format    TEXT DEFAULT '{user} • Voice',
  tempvoice_user_limit     INTEGER DEFAULT 0,
  tempvoice_interface_channel_id TEXT,
  tempvoice_interface_message_id TEXT,

  -- Tickets
  tickets_enabled         INTEGER DEFAULT 1,
  music_enabled           INTEGER DEFAULT 1,
  giveaways_enabled       INTEGER DEFAULT 1,
  ticket_team_ping        INTEGER DEFAULT 1,
  ticket_close_restricted INTEGER DEFAULT 0,
  ticket_on_leave         TEXT DEFAULT 'nothing',
  ticket_category_id     TEXT,
  ticket_support_role_id TEXT,
  ticket_log_channel_id  TEXT,
  ticket_name_format     TEXT DEFAULT 'ticket-{number}',
  ticket_max_per_user    INTEGER DEFAULT 0,
  ticket_welcome_message TEXT,
  ticket_panel_title     TEXT,
  ticket_panel_message   TEXT,
  ticket_panel_channel_id TEXT,
  ticket_panel_message_id TEXT,
  ticket_counter         INTEGER DEFAULT 0,

  -- Giveaways
  giveaway_channel_id            TEXT,
  giveaway_winner_role_id        TEXT,
  giveaway_winner_role_duration_ms INTEGER DEFAULT 86400000,
  giveaway_log_channel_id        TEXT,
  giveaway_ticket_button         INTEGER DEFAULT 0,
  giveaway_ticket_category_id    TEXT,
  giveaway_ticket_support_role_id TEXT,
  giveaway_ticket_name_format    TEXT,
  giveaway_ticket_welcome_message TEXT,

  -- Applications / Bewerbungen
  application_enabled          INTEGER DEFAULT 0,
  application_channel_id       TEXT,
  application_team_role_id     TEXT,
  application_log_channel_id   TEXT,
  application_panel_title      TEXT,
  application_panel_message    TEXT,
  application_panel_channel_id TEXT,
  application_panel_message_id TEXT,

  created_at INTEGER,
  updated_at INTEGER
);

-- ---------- Ticket-Panels (mehrere pro Server möglich) ----------
CREATE TABLE IF NOT EXISTS ticket_panels (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id    TEXT NOT NULL,
  name        TEXT NOT NULL,            -- interner Name im Dashboard
  title       TEXT,                     -- Embed-Titel
  description TEXT,                     -- Embed-Text
  color       TEXT,                     -- optionaler Hex-Wert (#RRGGBB)
  channel_id  TEXT,                     -- wo das Panel gepostet wurde
  message_id  TEXT,
  use_select  INTEGER NOT NULL DEFAULT 0, -- Alt-Flag (0/1), von panel_layout abgeloest
  panel_layout TEXT DEFAULT 'buttons',   -- 'buttons' | 'select' | 'both'
  button_label TEXT,                    -- Label bei genau EINER Kategorie
  log_channel_id   TEXT,                -- eigener Log-Kanal für dieses Panel
  rating_enabled   INTEGER DEFAULT 0,   -- Bewertung nach Ticket-Schließung
  rating_channel_id TEXT,
  claim_category_id TEXT,               -- übernommene Tickets hierhin verschieben
  autoclose_hours  INTEGER DEFAULT 0,   -- 0 = aus
  image_url     TEXT,                   -- großes Bild im Embed
  thumbnail_url TEXT,                   -- kleines Vorschaubild oben rechts
  created_at  INTEGER,
  updated_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ticket_panels_guild ON ticket_panels(guild_id);

-- ---------- Ticket-Kategorien (pro Panel) ----------
CREATE TABLE IF NOT EXISTS ticket_categories (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  panel_id           INTEGER NOT NULL,
  guild_id           TEXT NOT NULL,
  label              TEXT NOT NULL,
  emoji              TEXT,
  description        TEXT,
  enabled            INTEGER NOT NULL DEFAULT 1,
  prefix             TEXT,    -- Prefix vor dem Kanalnamen (z.B. "support" -> support-0001)
  max_open           INTEGER DEFAULT 0,  -- max. offene Tickets dieser Kategorie (0 = Serverwert)
  discord_category_id TEXT,   -- Override der Server-Kategorie
  support_role_id    TEXT,    -- Override der Support-Rolle
  ping_role_id       TEXT,    -- zusätzliche Rolle, die beim Öffnen gepingt wird
  welcome_message    TEXT,    -- Override der Begrüßung
  name_format        TEXT,    -- Override des Kanalnamens
  position           INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER,
  FOREIGN KEY (panel_id) REFERENCES ticket_panels(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ticket_categories_panel ON ticket_categories(panel_id);

-- ---------- Formularfelder pro Ticket-Kategorie (Modal beim Öffnen) ----------
CREATE TABLE IF NOT EXISTS ticket_category_questions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL,
  label       TEXT NOT NULL,
  style       TEXT NOT NULL DEFAULT 'short',   -- short | paragraph
  placeholder TEXT,
  required    INTEGER NOT NULL DEFAULT 1,
  min_length  INTEGER DEFAULT 0,
  max_length  INTEGER DEFAULT 400,
  position    INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (category_id) REFERENCES ticket_categories(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tcq_category ON ticket_category_questions(category_id);

-- ---------- Tickets ----------
CREATE TABLE IF NOT EXISTS tickets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  channel_id TEXT,
  number     INTEGER,
  opener_id  TEXT NOT NULL,
  claimed_by TEXT,
  status     TEXT NOT NULL DEFAULT 'open',   -- open | closed | deleted
  subject    TEXT,
  panel_id       INTEGER,
  category_id    INTEGER,
  category_label TEXT,
  created_at INTEGER,
  claimed_at INTEGER,
  closed_at  INTEGER,
  closed_by  TEXT,
  reopened_at INTEGER,
  deleted_at INTEGER,
  deleted_by TEXT,
  is_modmail  INTEGER DEFAULT 0,
  dm_channel_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_guild ON tickets(guild_id);
CREATE INDEX IF NOT EXISTS idx_tickets_channel ON tickets(channel_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(guild_id, status);

-- Gespeicherter Chat-Verlauf eines Tickets (beim Schließen/Löschen), im Dashboard lesbar
CREATE TABLE IF NOT EXISTS ticket_transcripts (
  ticket_id     INTEGER PRIMARY KEY,
  guild_id      TEXT NOT NULL,
  data          TEXT NOT NULL,               -- JSON: meta, users, roles, channels, messages
  message_count INTEGER DEFAULT 0,
  created_at    INTEGER,
  updated_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ticket_transcripts_guild ON ticket_transcripts(guild_id);

-- ---------- Giveaways ----------
CREATE TABLE IF NOT EXISTS giveaways (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id       TEXT NOT NULL,
  channel_id     TEXT NOT NULL,
  message_id     TEXT,
  prize          TEXT NOT NULL,
  description    TEXT,
  winner_count   INTEGER NOT NULL DEFAULT 1,
  required_role_id TEXT,
  host_id        TEXT,
  created_at     INTEGER,
  ends_at        INTEGER NOT NULL,
  ended          INTEGER NOT NULL DEFAULT 0,   -- 0 = laeuft, 1 = beendet
  cancelled      INTEGER NOT NULL DEFAULT 0,
  winner_role_id TEXT,             -- Snapshot: welche Gewinnerrolle vergeben wird
  winner_role_duration_ms INTEGER, -- Snapshot: wie lange die Rolle bleibt
  winners_json   TEXT              -- JSON-Array der aktuellen Gewinner-IDs
);
CREATE INDEX IF NOT EXISTS idx_giveaways_guild ON giveaways(guild_id);
CREATE INDEX IF NOT EXISTS idx_giveaways_active ON giveaways(ended, cancelled);

-- ---------- Giveaway-Teilnahmen ----------
CREATE TABLE IF NOT EXISTS giveaway_entries (
  giveaway_id INTEGER NOT NULL,
  user_id     TEXT NOT NULL,
  entered_at  INTEGER,
  PRIMARY KEY (giveaway_id, user_id),
  FOREIGN KEY (giveaway_id) REFERENCES giveaways(id) ON DELETE CASCADE
);

-- ---------- Giveaway-Gewinner (Historie inkl. Reroll) ----------
CREATE TABLE IF NOT EXISTS giveaway_winners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  giveaway_id INTEGER NOT NULL,
  user_id     TEXT NOT NULL,
  drawn_at    INTEGER,
  is_reroll   INTEGER NOT NULL DEFAULT 0,
  replaced    INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (giveaway_id) REFERENCES giveaways(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gw_winners_giveaway ON giveaway_winners(giveaway_id);

-- ---------- Ticket-Buttons in der Gewinner-Nachricht (mehrere moeglich, je mit eigener Konfiguration) ----------
CREATE TABLE IF NOT EXISTS giveaway_ticket_buttons (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id            TEXT NOT NULL,
  label               TEXT NOT NULL DEFAULT 'Ticket erstellen',
  emoji               TEXT,
  discord_category_id TEXT,
  support_role_id     TEXT,
  name_format         TEXT,
  welcome_message     TEXT,
  show_prize          INTEGER NOT NULL DEFAULT 1,
  position            INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER
);
CREATE INDEX IF NOT EXISTS idx_gw_ticket_buttons_guild ON giveaway_ticket_buttons(guild_id);

-- ---------- Öffnen-Formular pro Giveaway-Ticket-Button ----------
CREATE TABLE IF NOT EXISTS giveaway_ticket_button_questions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  button_id   INTEGER NOT NULL,
  label       TEXT NOT NULL,
  style       TEXT NOT NULL DEFAULT 'short',   -- short | paragraph
  placeholder TEXT,
  required    INTEGER NOT NULL DEFAULT 1,
  min_length  INTEGER DEFAULT 0,
  max_length  INTEGER DEFAULT 400,
  position    INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (button_id) REFERENCES giveaway_ticket_buttons(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gwtbq_button ON giveaway_ticket_button_questions(button_id);

-- ---------- Temporaere Rollen (Giveaway-Gewinnerrolle) ----------
CREATE TABLE IF NOT EXISTS temporary_roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL,
  guild_id    TEXT NOT NULL,
  role_id     TEXT NOT NULL,
  giveaway_id INTEGER,
  reason      TEXT DEFAULT 'giveaway',
  granted_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  removed     INTEGER NOT NULL DEFAULT 0,
  removed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_temproles_active ON temporary_roles(removed, expires_at);
CREATE INDEX IF NOT EXISTS idx_temproles_user ON temporary_roles(guild_id, user_id, role_id);

-- ---------- Bewerbungsarten (z.B. Support, Moderator) ----------
CREATE TABLE IF NOT EXISTS application_types (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id      TEXT NOT NULL,
  name          TEXT NOT NULL,
  emoji         TEXT,
  description   TEXT,
  accept_role_id TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1,
  position      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_apptypes_guild ON application_types(guild_id);

-- ---------- Fragen pro Bewerbungsart ----------
CREATE TABLE IF NOT EXISTS application_questions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type_id    INTEGER NOT NULL,
  label      TEXT NOT NULL,
  style      TEXT NOT NULL DEFAULT 'short',  -- short | paragraph
  required   INTEGER NOT NULL DEFAULT 1,
  min_length INTEGER DEFAULT 0,
  max_length INTEGER DEFAULT 400,
  position   INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (type_id) REFERENCES application_types(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_appquestions_type ON application_questions(type_id);

-- ---------- Eingereichte Bewerbungen ----------
CREATE TABLE IF NOT EXISTS applications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id    TEXT NOT NULL,
  type_id     INTEGER,
  type_name   TEXT,
  user_id     TEXT NOT NULL,
  user_tag    TEXT,
  answers_json TEXT NOT NULL,          -- JSON: [{ question, answer }]
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | rejected
  message_id  TEXT,
  channel_id  TEXT,
  reviewer_id TEXT,
  review_note TEXT,
  created_at  INTEGER,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_applications_guild ON applications(guild_id, status);

-- ---------- Bewerbungs-Panels (Nachricht mit Buttons/Auswahlmenü, verknüpft mit Bewerbungsarten) ----------
CREATE TABLE IF NOT EXISTS application_panels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  name       TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  type_ids   TEXT,                            -- JSON: [application_types.id, ...]
  panel_type TEXT NOT NULL DEFAULT 'buttons', -- buttons | select
  cfg        TEXT,                            -- JSON: Embed (title, description, footer, color, imageUrl, thumbnailUrl)
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_apppanels_guild ON application_panels(guild_id);

-- ---------- Laufende Bewerbungen per Direktnachricht (max. eine pro Nutzer) ----------
CREATE TABLE IF NOT EXISTS application_sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id     TEXT NOT NULL,
  type_id      INTEGER NOT NULL,
  user_id      TEXT NOT NULL UNIQUE,
  step         INTEGER NOT NULL DEFAULT 0,
  answers_json TEXT NOT NULL DEFAULT '[]',
  started_at   INTEGER,
  expires_at   INTEGER
);

-- ---------- Globale Bot-Konfiguration (eine Zeile, id = 1) ----------
CREATE TABLE IF NOT EXISTS bot_config (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  presence_status TEXT DEFAULT 'online',   -- online | idle | dnd | invisible
  activity_type   TEXT DEFAULT 'watching', -- playing | watching | listening | competing | streaming | custom | none
  activity_text   TEXT DEFAULT '/help • Dashboard',
  activity_url    TEXT,                     -- nur für "streaming"
  -- ModMail (Bot-Support per DM) – bot-weit, nur ein Support-Server
  modmail_enabled         INTEGER DEFAULT 0,
  modmail_guild_id        TEXT,
  modmail_category_id     TEXT,
  modmail_support_role_id TEXT,
  modmail_log_channel_id  TEXT,
  updated_at      INTEGER
);

-- ---------- Temp-Voice: aktive temporäre Sprachkanäle ----------
CREATE TABLE IF NOT EXISTS temp_voice_channels (
  channel_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  owner_id   TEXT NOT NULL,
  locked     INTEGER DEFAULT 0,
  hidden     INTEGER DEFAULT 0,
  panel_message_id TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_temp_voice_guild ON temp_voice_channels(guild_id);

-- ---------- Mini-Spiel: Zählen (Counting) ----------
CREATE TABLE IF NOT EXISTS game_counting (
  guild_id        TEXT PRIMARY KEY,
  enabled         INTEGER DEFAULT 0,
  channel_id      TEXT,
  current         INTEGER DEFAULT 0,   -- zuletzt korrekt gezählte Zahl
  last_user_id    TEXT,                -- wer zuletzt korrekt gezählt hat
  best            INTEGER DEFAULT 0,   -- Rekord
  total_counts    INTEGER DEFAULT 0,   -- insgesamt korrekt gezählt
  allow_same_user INTEGER DEFAULT 0,   -- darf man zweimal hintereinander?
  reset_on_fail   INTEGER DEFAULT 1,   -- bei Fehler zurück auf 0?
  react_emoji     TEXT DEFAULT '✅',
  panel_channel_id TEXT,               -- wo das Info-Panel steht
  panel_message_id TEXT,
  updated_at      INTEGER
);

-- ---------- Musik: eigene Radio-Sender pro Server ----------
CREATE TABLE IF NOT EXISTS music_stations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  name       TEXT NOT NULL,
  url        TEXT NOT NULL,
  added_by   TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_music_stations_guild ON music_stations(guild_id);

-- ---------- Musik: eigene Playlists pro Server (NICHT serverübergreifend nutzbar) ----------
CREATE TABLE IF NOT EXISTS music_playlists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  name       TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_music_playlists_guild ON music_playlists(guild_id);

CREATE TABLE IF NOT EXISTS music_playlist_tracks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES music_playlists(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  title       TEXT NOT NULL,
  url         TEXT,
  source      TEXT NOT NULL DEFAULT 'youtube',
  search      TEXT,
  duration    INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_music_playlist_tracks_playlist ON music_playlist_tracks(playlist_id);

-- ---------- Dashboard-Nutzer (OAuth2) ----------
CREATE TABLE IF NOT EXISTS dashboard_users (
  user_id          TEXT PRIMARY KEY,
  username         TEXT,
  global_name      TEXT,
  avatar           TEXT,
  access_token     TEXT,
  refresh_token    TEXT,
  token_expires_at INTEGER,
  guilds_json      TEXT,
  guilds_cached_at INTEGER,
  last_login       INTEGER
);

-- ---------- Sicherheit: Login-Protokoll (Dashboard) ----------
CREATE TABLE IF NOT EXISTS login_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT,
  username   TEXT,
  ip         TEXT,
  user_agent TEXT,
  ok         INTEGER DEFAULT 1,   -- 1 = Login ok, 0 = abgelehnt (z.B. kein Besitzer)
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_login_audit_time ON login_audit(created_at);

-- ---------- Social-Media-Benachrichtigungen (Twitch / YouTube / TikTok) ----------
CREATE TABLE IF NOT EXISTS social_subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id      TEXT NOT NULL,
  platform      TEXT NOT NULL,              -- 'twitch' | 'youtube' | 'tiktok'
  account       TEXT NOT NULL,              -- twitch-login | yt channel-id | tiktok @name (normalisiert, klein)
  account_label TEXT,                       -- Anzeigename (aufgeloest)
  channel_id    TEXT NOT NULL,              -- Discord-Kanal fuer die Meldung
  mention       TEXT,                       -- '@everyone' | '@here' | '<@&ID>' | NULL
  message       TEXT,                       -- eigener Text ({name} {url} {title} {mention})
  embed         INTEGER NOT NULL DEFAULT 1, -- 1 = huebsches Embed, 0 = nur Text + Link
  enabled       INTEGER NOT NULL DEFAULT 1,
  is_live       INTEGER NOT NULL DEFAULT 0, -- twitch: aktueller Stream-Status (Flankenerkennung)
  last_item_id  TEXT,                       -- youtube/tiktok: zuletzt gemeldetes Video / twitch: Stream-ID
  last_announced_at INTEGER,
  last_checked_at   INTEGER,
  fail_count    INTEGER NOT NULL DEFAULT 0, -- aufeinanderfolgende Abruf-Fehler
  created_at    INTEGER,
  updated_at    INTEGER,
  UNIQUE(guild_id, platform, account, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_social_guild ON social_subscriptions(guild_id);
CREATE INDEX IF NOT EXISTS idx_social_platform ON social_subscriptions(platform, enabled);

-- ---------- Allgemeines Aktivitaets-Log ----------
CREATE TABLE IF NOT EXISTS activity_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT,
  type       TEXT,
  actor_id   TEXT,
  target_id  TEXT,
  message    TEXT,
  meta_json  TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_activity_guild ON activity_log(guild_id, created_at);

-- ---------- Neue Module: Einstellungen (JSON pro Server + Modul) ----------
CREATE TABLE IF NOT EXISTS module_settings (
  guild_id   TEXT NOT NULL,
  module     TEXT NOT NULL,
  data       TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER,
  PRIMARY KEY (guild_id, module)
);

-- ---------- Beteiligungs-Belohnungen (XP / Level) ----------
CREATE TABLE IF NOT EXISTS user_levels (
  guild_id     TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  xp           INTEGER NOT NULL DEFAULT 0,
  level        INTEGER NOT NULL DEFAULT 0,
  messages     INTEGER NOT NULL DEFAULT 0,
  voice_minutes INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_levels_rank ON user_levels(guild_id, xp DESC);

CREATE TABLE IF NOT EXISTS level_rewards (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  level    INTEGER NOT NULL,
  role_id  TEXT NOT NULL,
  UNIQUE (guild_id, level, role_id)
);

-- Eigene Level-Stufen: xp = Gesamt-XP, ab der Level "level" erreicht ist.
-- Ohne Zeilen gilt die Standard-Formel (levels.xpForNext).
CREATE TABLE IF NOT EXISTS level_thresholds (
  guild_id TEXT NOT NULL,
  level    INTEGER NOT NULL,
  xp       INTEGER NOT NULL,
  PRIMARY KEY (guild_id, level)
);

-- ---------- Gesendete Nachrichten (früher „Neuigkeiten“) ----------
CREATE TABLE IF NOT EXISTS news_posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  title      TEXT,
  body       TEXT,
  author_id  TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_news_guild ON news_posts(guild_id, created_at);

-- ---------- Club-Management ----------
CREATE TABLE IF NOT EXISTS clubs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id    TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  emoji       TEXT,
  leader_id   TEXT,
  role_id     TEXT,
  channel_id  TEXT,
  created_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_clubs_guild ON clubs(guild_id);

CREATE TABLE IF NOT EXISTS club_members (
  club_id   INTEGER NOT NULL,
  user_id   TEXT NOT NULL,
  rank      TEXT NOT NULL DEFAULT 'member',   -- leader | officer | member
  joined_at INTEGER,
  PRIMARY KEY (club_id, user_id),
  FOREIGN KEY (club_id) REFERENCES clubs(id) ON DELETE CASCADE
);

-- ---------- Moderation: Verwarnungen ----------
CREATE TABLE IF NOT EXISTS mod_warns (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id     TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  moderator_id TEXT,
  reason       TEXT,
  created_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mod_warns_user ON mod_warns(guild_id, user_id);

-- ---------- Ban-System: jeder Bann mit Grund, Dauer (Zeitbann) und Aufhebung ----------
CREATE TABLE IF NOT EXISTS mod_bans (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id       TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  user_tag       TEXT,
  moderator_id   TEXT,
  moderator_tag  TEXT,
  reason         TEXT,
  source         TEXT NOT NULL DEFAULT 'command', -- command | dashboard | warnlimit | external | import
  soft           INTEGER NOT NULL DEFAULT 0,      -- 1 = Softban (sofort wieder entbannt)
  delete_seconds INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER,                         -- NULL = dauerhaft
  active         INTEGER NOT NULL DEFAULT 1,
  revoked_at     INTEGER,
  revoked_by     TEXT,                            -- Tag/Name, 'expired' oder 'external'
  revoke_reason  TEXT
);
CREATE INDEX IF NOT EXISTS idx_mod_bans_user ON mod_bans(guild_id, user_id);
CREATE INDEX IF NOT EXISTS idx_mod_bans_active ON mod_bans(active, expires_at);

-- ---------- Regeln: Abschnitte (je ein Button unter der Regel-Nachricht) ----------
CREATE TABLE IF NOT EXISTS rule_sections (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  label    TEXT NOT NULL,      -- Button-Text, z. B. "§1 Allgemein"
  emoji    TEXT,
  title    TEXT,               -- Überschrift der Antwort (leer = Button-Text)
  content  TEXT NOT NULL       -- die Regeln dieses Abschnitts
);
CREATE INDEX IF NOT EXISTS idx_rule_sections_guild ON rule_sections(guild_id, position);

-- ---------- Twitch-Sub-Rollen ----------
-- Verbundener Twitch-Kanal eines Servers (Streamer-Token, verschlüsselt)
CREATE TABLE IF NOT EXISTS twitch_broadcasters (
  guild_id       TEXT PRIMARY KEY,
  twitch_user_id TEXT NOT NULL,
  twitch_login   TEXT NOT NULL,
  twitch_name    TEXT,
  access_token   TEXT,
  refresh_token  TEXT,
  expires_at     INTEGER,
  connected_by   TEXT,
  connected_at   INTEGER,
  last_sync_at   INTEGER,
  last_error     TEXT,
  sub_count      INTEGER
);

-- Verknüpfung Discord-Nutzer <-> Twitch-Konto (global, gilt auf allen Servern)
CREATE TABLE IF NOT EXISTS twitch_links (
  discord_user_id TEXT PRIMARY KEY,
  twitch_user_id  TEXT NOT NULL UNIQUE,
  twitch_login    TEXT NOT NULL,
  twitch_name     TEXT,
  linked_at       INTEGER
);

-- Zuletzt erkannte Sub-Stufe pro Server + Mitglied (0 = kein Sub)
CREATE TABLE IF NOT EXISTS twitch_sub_status (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  tier       INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
