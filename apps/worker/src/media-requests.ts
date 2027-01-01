import {
  type AccountId,
  MAX_MEDIA_REQUESTS_PER_SYNC,
  MAX_ON_DEMAND_BYTES,
  MEDIA_CACHE_SECONDS,
  MEDIA_REQUEST_MAX_AGE_SECONDS,
  type MediaAvailability,
  MediaFailure,
  type MediaPolicy,
  type MediaReport,
  MediaRequest,
  PLATFORMS,
  type Platform,
} from '@bridge/shared'
import { z } from 'zod'

// On-demand media: a file is fetched by the collector only when someone asks for it. The Worker
// lists open requests in the sync response, the collector reports progress in its next sync,
// and the upload completing deletes the request. See packages/shared/src/sync.ts.

/** What availability depends on besides the message: the deployment's policy, and the time. */
export type MediaContext = { policy: MediaPolicy; now: number }

export const mediaContext = (platform: Platform, now: number): MediaContext => ({
  policy: PLATFORMS[platform].media,
  now,
})

/**
 * `stored` is whether the message has a file (`media_key`). Eager platforms need nothing else;
 * `storedAt` only times out on-demand files, and is null on files uploaded before it existed.
 */
export function mediaAvailability(
  { policy, now }: MediaContext,
  { stored, storedAt, size }: { stored: boolean; storedAt: number | null; size: number | null },
): MediaAvailability {
  if (policy === 'eager') return stored ? 'stored' : 'unavailable'
  // From D1 alone, never R2: the lifecycle rule deletes files well after this window ends.
  if (stored && storedAt !== null && storedAt > now - MEDIA_CACHE_SECONDS) return 'stored'
  return size !== null && size > MAX_ON_DEMAND_BYTES ? 'unavailable' : 'on_demand'
}

/** The `media_requests` columns, joined as `request_*` wherever a message's media is read. */
export const RequestColumns = z.object({
  request_status: z.enum(['pending', 'downloading', 'failed']).nullable(),
  request_updated_at: z.number().int().nullable(),
  request_received_bytes: z.number().int().nullable(),
  request_total_bytes: z.number().int().nullable(),
  request_failure: MediaFailure.nullable(),
})

export const joinRequest = (alias: string, message: string) => `
LEFT JOIN media_requests ${alias} ON ${alias}.account_id = ${message}.account_id
  AND ${alias}.chat_id = ${message}.chat_id AND ${alias}.message_id = ${message}.message_id`

export const requestColumns = (alias: string) =>
  `${alias}.status AS request_status, ${alias}.updated_at AS request_updated_at,
  ${alias}.received_bytes AS request_received_bytes, ${alias}.total_bytes AS request_total_bytes,
  ${alias}.failure AS request_failure`

export type MediaRequestView =
  | { status: 'pending' }
  | { status: 'downloading'; receivedBytes: number; totalBytes: number | null }
  | { status: 'failed'; reason: MediaFailure }

export function mediaRequestView(
  row: z.output<typeof RequestColumns>,
  now: number,
): MediaRequestView | null {
  const status = row.request_status
  if (status === null) return null
  // The schema sets a failure on every failed row.
  if (status === 'failed') return { status, reason: row.request_failure ?? 'timed_out' }
  if ((row.request_updated_at ?? 0) <= now - MEDIA_REQUEST_MAX_AGE_SECONDS) {
    return { status: 'failed', reason: 'timed_out' }
  }
  return status === 'pending'
    ? { status }
    : {
        status,
        receivedBytes: row.request_received_bytes ?? 0,
        totalBytes: row.request_total_bytes,
      }
}

/**
 * Opens a request for a file that is `on_demand`. Asking again while one is open does nothing;
 * after a failure or an expiry it starts over, with a later `requestedAt` so a late report for
 * the old request cannot touch the new one.
 */
export const openRequestStatement = (
  db: D1Database,
  accountId: AccountId,
  chatId: string,
  messageId: string,
  now: number,
) =>
  db
    .prepare(
      `INSERT INTO media_requests (account_id, chat_id, message_id, requested_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT (account_id, chat_id, message_id) DO UPDATE SET
         requested_at = max(excluded.requested_at, media_requests.requested_at + 1),
         updated_at = excluded.updated_at, status = 'pending', received_bytes = NULL,
         total_bytes = NULL, failure = NULL
       WHERE media_requests.status = 'failed' OR media_requests.updated_at <= ?5`,
    )
    .bind(accountId, chatId, messageId, now, now - MEDIA_REQUEST_MAX_AGE_SECONDS)

/** The upload is complete: the file is stored as of `now`, and nothing is left to fetch. */
export const markStoredStatements = (
  db: D1Database,
  { accountId, chatId, messageId }: { accountId: AccountId; chatId: string; messageId: string },
  { key, size, now }: { key: string; size: number; now: number },
) => [
  db
    .prepare(
      `UPDATE messages SET media_key = ?, media_size = ?, media_stored_at = ?
       WHERE account_id = ? AND chat_id = ? AND message_id = ? AND deleted_at IS NULL`,
    )
    .bind(key, size, now, accountId, chatId, messageId),
  db
    .prepare('DELETE FROM media_requests WHERE account_id = ? AND chat_id = ? AND message_id = ?')
    .bind(accountId, chatId, messageId),
]

/**
 * D1 said stored but R2 has no file (deleted early, or by hand): forget it, so it reads as
 * `on_demand` and can be fetched again. Eager files cannot be fetched again, so they are kept
 * as they are and simply fail to load.
 */
export async function forgetMissingFile(
  db: D1Database,
  policy: MediaPolicy,
  accountId: AccountId,
  chatId: string,
  messageId: string,
) {
  if (policy !== 'on_demand') return
  await db
    .prepare(
      `UPDATE messages SET media_key = NULL, media_stored_at = NULL
       WHERE account_id = ? AND chat_id = ? AND message_id = ?`,
    )
    .bind(accountId, chatId, messageId)
    .run()
}

/** Applies the collector's reports; reports for requests that are gone or replaced do nothing. */
export function reportStatements(db: D1Database, reports: MediaReport[], now: number) {
  const fresh = now - MEDIA_REQUEST_MAX_AGE_SECONDS
  return [
    ...reports.map((report) =>
      report.status === 'downloading'
        ? db
            .prepare(
              `UPDATE media_requests SET status = 'downloading', received_bytes = ?, total_bytes = ?,
                 updated_at = ?
               WHERE account_id = ? AND chat_id = ? AND message_id = ? AND requested_at = ?
                 AND status != 'failed' AND updated_at > ?`,
            )
            .bind(
              report.receivedBytes,
              report.totalBytes,
              now,
              report.accountId,
              report.chatId,
              report.messageId,
              report.requestedAt,
              fresh,
            )
        : db
            .prepare(
              `UPDATE media_requests SET status = 'failed', failure = ?, received_bytes = NULL,
                 total_bytes = NULL, updated_at = ?
               WHERE account_id = ? AND chat_id = ? AND message_id = ? AND requested_at = ?
                 AND status != 'failed'`,
            )
            .bind(
              report.reason,
              now,
              report.accountId,
              report.chatId,
              report.messageId,
              report.requestedAt,
            ),
    ),
    // Nothing reads a request this old: a file asked for a day ago is asked for again.
    db.prepare('DELETE FROM media_requests WHERE updated_at <= ?').bind(now - MEDIA_CACHE_SECONDS),
  ]
}

/**
 * Open requests for messages that still have media, of accounts that want to be linked,
 * numbered oldest first per account: the first MAX_MEDIA_REQUESTS_PER_SYNC are listed.
 */
const RANKED_OPEN = `
SELECT r.account_id, r.chat_id, r.message_id, r.requested_at, r.status,
  row_number() OVER (
    PARTITION BY r.account_id ORDER BY r.requested_at, r.chat_id, r.message_id
  ) AS position
FROM media_requests r
JOIN messages m
  ON m.account_id = r.account_id AND m.chat_id = r.chat_id AND m.message_id = r.message_id
JOIN links l ON l.account_id = r.account_id AND l.want_linked = 1
WHERE r.status != 'failed' AND r.updated_at > ?1 AND m.deleted_at IS NULL
  AND m.media_kind IS NOT NULL`

/**
 * Requests waiting behind the listed ones count as fresh while the collector syncs: expiry
 * measures collector silence, not time in the queue, so a queued request never starves.
 */
export const refreshQueuedStatement = (db: D1Database, now: number) =>
  db
    .prepare(
      `UPDATE media_requests SET updated_at = ?3
       WHERE (account_id, chat_id, message_id) IN (
         SELECT account_id, chat_id, message_id FROM (${RANKED_OPEN})
         WHERE position > ?2 AND status = 'pending'
       )`,
    )
    .bind(now - MEDIA_REQUEST_MAX_AGE_SECONDS, MAX_MEDIA_REQUESTS_PER_SYNC, now)

export const selectOpenRequestsStatement = (db: D1Database, now: number) =>
  db
    .prepare(
      `SELECT account_id, chat_id, message_id, requested_at FROM (${RANKED_OPEN})
       WHERE position <= ?2 ORDER BY account_id, position`,
    )
    .bind(now - MEDIA_REQUEST_MAX_AGE_SECONDS, MAX_MEDIA_REQUESTS_PER_SYNC)

const OpenRequestRow = z
  .object({
    account_id: z.string(),
    chat_id: z.string(),
    message_id: z.string(),
    requested_at: z.number(),
  })
  .transform((row) => ({
    accountId: row.account_id,
    request: MediaRequest.parse({
      chatId: row.chat_id,
      messageId: row.message_id,
      requestedAt: row.requested_at,
    }),
  }))

/** The listed requests per account, oldest first. */
export function requestsByAccount(rows: unknown) {
  const byAccount = new Map<string, MediaRequest[]>()
  for (const { accountId, request } of z.array(OpenRequestRow).parse(rows)) {
    byAccount.set(accountId, [...(byAccount.get(accountId) ?? []), request])
  }
  return byAccount
}
