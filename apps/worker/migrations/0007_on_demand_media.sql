-- On-demand media (Telegram): files are fetched only when someone asks, and kept for a day.

-- When the file was last uploaded. On on-demand platforms it only counts as stored within
-- MEDIA_CACHE_SECONDS of this; R2's lifecycle rule deletes it some time after. Eager platforms
-- ignore it (media_key alone says stored), so files the previous Worker uploads between this
-- migration and the deploy, without setting it, stay readable.
ALTER TABLE messages ADD COLUMN media_stored_at INTEGER;

-- A tiny base64 JPEG preview, shown until the file itself is stored.
ALTER TABLE messages ADD COLUMN media_thumbnail TEXT;

-- Files someone asked for, until the upload completes (which deletes the row). The collector is
-- handed fresh pending and downloading rows in the sync response and reports progress back.
CREATE TABLE media_requests (
  account_id TEXT NOT NULL REFERENCES accounts (id),
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  -- Last word from either side: the request, or the collector's latest report. Rows with no
  -- word for MEDIA_REQUEST_MAX_AGE_SECONDS are no longer listed and read as failed.
  updated_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'downloading', 'failed')),
  received_bytes INTEGER,
  total_bytes INTEGER,
  -- MediaFailure in the shared contract.
  failure TEXT CHECK (
    failure IN ('timed_out', 'not_found', 'too_large', 'download_failed', 'upload_failed')
  ),
  PRIMARY KEY (account_id, chat_id, message_id),
  CHECK ((status = 'failed') = (failure IS NOT NULL)),
  CHECK ((status = 'downloading') = (received_bytes IS NOT NULL))
) STRICT, WITHOUT ROWID;
CREATE INDEX media_requests_by_update ON media_requests (updated_at);
