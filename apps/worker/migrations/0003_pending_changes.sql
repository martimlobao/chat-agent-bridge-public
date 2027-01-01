-- Edits and deletes that reached the Worker before the message they target
-- (live events overtake the history import). Applied and removed when the
-- message is ingested. A deleted message's text is never kept here.
CREATE TABLE pending_changes (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  body TEXT,
  edited_at INTEGER,
  deleted_at INTEGER,
  PRIMARY KEY (account_id, chat_id, message_id),
  CHECK ((body IS NULL) = (edited_at IS NULL)),
  CHECK (deleted_at IS NULL OR body IS NULL)
) STRICT, WITHOUT ROWID;
