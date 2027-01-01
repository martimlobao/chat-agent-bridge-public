-- All timestamps are unix seconds.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

-- Desired state (want_linked, pairing_*) is written by the user; reported
-- state (state, qr, pairing_code, reported_at) by the collector.
CREATE TABLE links (
  account_id TEXT PRIMARY KEY REFERENCES accounts (id),
  want_linked INTEGER NOT NULL DEFAULT 0 CHECK (want_linked IN (0, 1)),
  pairing_requested_at INTEGER,
  pairing_phone TEXT,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'pairing', 'connecting', 'connected')),
  qr TEXT,
  pairing_code TEXT,
  reported_at INTEGER,
  last_connected_at INTEGER
) STRICT;

-- Phone pairing-code requests, kept only for rate limiting.
CREATE TABLE pairing_code_requests (
  account_id TEXT NOT NULL REFERENCES accounts (id),
  requested_at INTEGER NOT NULL
) STRICT;
CREATE INDEX pairing_code_requests_by_account ON pairing_code_requests (account_id, requested_at);

CREATE TABLE collector (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_sync_at INTEGER NOT NULL
) STRICT;

-- `id` is an explicit rowid alias so the external-content FTS index keeps
-- pointing at the right rows (implicit rowids may change on VACUUM).
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  from_me INTEGER NOT NULL CHECK (from_me IN (0, 1)),
  sent_at INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (
    type IN ('text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'contact', 'poll', 'other')
  ),
  body TEXT,
  quoted_message_id TEXT,
  edited_at INTEGER,
  deleted_at INTEGER,
  media_key TEXT,
  media_mime TEXT CHECK (media_mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  media_size INTEGER,
  UNIQUE (account_id, chat_id, message_id)
) STRICT;
CREATE INDEX messages_by_chat_time ON messages (account_id, chat_id, sent_at, message_id);
CREATE INDEX messages_by_time ON messages (account_id, sent_at, message_id);

-- Maintained on ingest so listing chats never aggregates over messages.
CREATE TABLE chats (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  last_sent_at INTEGER NOT NULL,
  last_message_id TEXT NOT NULL,
  PRIMARY KEY (account_id, chat_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX chats_by_recency ON chats (account_id, last_sent_at, chat_id);

CREATE TABLE contacts (
  account_id TEXT NOT NULL,
  jid TEXT NOT NULL,
  name TEXT,
  phone TEXT,
  is_group INTEGER NOT NULL CHECK (is_group IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, jid)
) STRICT, WITHOUT ROWID;

CREATE TABLE reactions (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  reactor_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  PRIMARY KEY (account_id, chat_id, message_id, reactor_id)
) STRICT, WITHOUT ROWID;

-- Trigram gives substring matching for queries of 3+ characters.
CREATE VIRTUAL TABLE messages_fts USING fts5 (
  body,
  content = 'messages',
  content_rowid = 'id',
  tokenize = 'trigram remove_diacritics 1'
);

CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages WHEN new.body IS NOT NULL BEGIN
  INSERT INTO messages_fts (rowid, body) VALUES (new.id, new.body);
END;

CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages WHEN old.body IS NOT NULL BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;

CREATE TRIGGER messages_fts_update AFTER UPDATE OF body ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body)
    SELECT 'delete', old.id, old.body WHERE old.body IS NOT NULL;
  INSERT INTO messages_fts (rowid, body)
    SELECT new.id, new.body WHERE new.body IS NOT NULL;
END;
