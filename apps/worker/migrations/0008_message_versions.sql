-- Earlier texts of edited and deleted messages, as far as the archive saw them: every text a
-- message had before an edit or delete replaced it, and edits that arrived after a newer one. The
-- current text stays in `messages`. Rows may exist before their message does (edits and deletes
-- overtaking the history import).
CREATE TABLE message_versions (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  -- When this text was written: the message's sent time for the original, else the edit's time.
  written_at INTEGER NOT NULL,
  -- '' when the version had no text (e.g. media before a caption was added).
  body TEXT NOT NULL,
  PRIMARY KEY (account_id, chat_id, message_id, written_at)
) STRICT, WITHOUT ROWID;
