-- Media of every kind with its declared metadata, structured poll/location/
-- contact/event content, and poll votes.
--
-- SQLite cannot drop the image-only CHECK on media_mime (nor widen the type
-- CHECK), so `messages` is rebuilt. Rows keep their `id`, which is the FTS
-- rowid, so the existing search index stays valid; only the triggers that
-- were dropped with the old table need recreating.

CREATE TABLE messages_new (
  id INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  from_me INTEGER NOT NULL CHECK (from_me IN (0, 1)),
  sent_at INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (
    type IN ('text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'contact', 'poll', 'event', 'other')
  ),
  body TEXT,
  -- MessageDetails JSON (validated by the shared contract).
  details TEXT CHECK (details IS NULL OR json_valid(details)),
  quoted_message_id TEXT,
  edited_at INTEGER,
  deleted_at INTEGER,
  -- Declared metadata; media_kind and media_mime are set together.
  media_kind TEXT CHECK (media_kind IN ('image', 'sticker', 'video', 'audio', 'document')),
  media_mime TEXT,
  media_size INTEGER,
  media_file_name TEXT,
  media_width INTEGER,
  media_height INTEGER,
  media_duration INTEGER,
  media_voice_note INTEGER CHECK (media_voice_note IN (0, 1)),
  -- R2 key once the file is stored.
  media_key TEXT,
  UNIQUE (account_id, chat_id, message_id),
  CHECK ((media_kind IS NULL) = (media_mime IS NULL)),
  CHECK (media_key IS NULL OR media_kind IS NOT NULL)
) STRICT;

-- Only stored images had a known type before; other media had no metadata at all.
INSERT INTO messages_new (
  id, account_id, chat_id, message_id, sender_id, from_me, sent_at, type, body,
  quoted_message_id, edited_at, deleted_at, media_kind, media_mime, media_size, media_key
)
SELECT
  id, account_id, chat_id, message_id, sender_id, from_me, sent_at, type, body,
  quoted_message_id, edited_at, deleted_at,
  CASE WHEN media_key IS NOT NULL THEN 'image' END,
  CASE WHEN media_key IS NOT NULL THEN media_mime END,
  CASE WHEN media_key IS NOT NULL THEN media_size END,
  media_key
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;

CREATE INDEX messages_by_chat_time ON messages (account_id, chat_id, sent_at, message_id);
CREATE INDEX messages_by_time ON messages (account_id, sent_at, message_id);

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

-- Each voter's current selection; an empty array means the vote was removed.
CREATE TABLE poll_votes (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  voter_id TEXT NOT NULL,
  options TEXT NOT NULL CHECK (json_valid(options)),
  voted_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_id, message_id, voter_id)
) STRICT, WITHOUT ROWID;
