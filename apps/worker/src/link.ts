import {
  AccountId,
  COLLECTOR_OFFLINE_AFTER_SECONDS,
  type CollectorSession,
  type DesiredAccount,
  LinkAnswer,
  LinkPrompt,
  type LinkStatus,
  type MediaPolicy,
  type MediaReport,
  type OutgoingOutcome,
  PAIRING_WINDOW_SECONDS,
  type PairingRequest,
  SessionState,
} from '@bridge/shared'
import { z } from 'zod'
import {
  refreshQueuedStatement,
  reportStatements,
  requestsByAccount,
  selectOpenRequestsStatement,
} from './media-requests'
import { outcomeStatements, pendingByAccount, selectPendingStatement } from './send'

const PAIRING_CODE_LIMIT = 3
const PAIRING_CODE_LIMIT_WINDOW_SECONDS = 10 * 60

const jsonColumn = <Schema extends z.ZodType>(schema: Schema) =>
  z
    .string()
    .transform((json): unknown => JSON.parse(json))
    .pipe(schema)

const LinkRow = z.object({
  account_id: AccountId,
  want_linked: z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1),
  pairing_requested_at: z.number().nullable(),
  pairing_phone: z.string().nullable(),
  state: SessionState,
  qr: z.string().nullable(),
  pairing_code: z.string().nullable(),
  prompt: jsonColumn(LinkPrompt).nullable(),
  last_connected_at: z.number().nullable(),
})
type LinkRow = z.output<typeof LinkRow>
// Only the sync reads the answer: it is a secret on its way to the collector.
const SyncRows = z.array(LinkRow.extend({ answer: jsonColumn(LinkAnswer).nullable() }))

const LINK_COLUMNS =
  'account_id, want_linked, pairing_requested_at, pairing_phone, state, qr, pairing_code, prompt, last_connected_at'

function openPairingRequest(link: LinkRow, now: number): PairingRequest | null {
  const requestedAt = link.pairing_requested_at
  const open =
    link.want_linked &&
    link.state !== 'connected' &&
    requestedAt !== null &&
    requestedAt > now - PAIRING_WINDOW_SECONDS
  return open ? { phone: link.pairing_phone, requestedAt } : null
}

const LastSync = z.object({ last_sync_at: z.number() }).nullable()

export async function getLinkStatus(
  db: D1Database,
  accountId: AccountId,
  now: number,
): Promise<LinkStatus> {
  const [collector, link] = await db.batch([
    db.prepare('SELECT last_sync_at FROM collector WHERE id = 1'),
    db.prepare(`SELECT ${LINK_COLUMNS} FROM links WHERE account_id = ?`).bind(accountId),
  ])
  const row = LinkRow.parse(link?.results[0])
  const lastSync = LastSync.parse(collector?.results[0] ?? null)
  const lastConnectedAt = row.last_connected_at

  if (!lastSync || now - lastSync.last_sync_at > COLLECTOR_OFFLINE_AFTER_SECONDS) {
    return { status: 'collector_offline', linked: row.want_linked, lastConnectedAt }
  }
  // A requested disconnect reads as unlinked at once, before the collector has acted on it.
  if (!row.want_linked) return { status: 'unlinked', lastConnectedAt }
  if (row.state === 'connected') return { status: 'connected', lastConnectedAt }
  if (row.state === 'connecting') return { status: 'reconnecting', lastConnectedAt }
  if (openPairingRequest(row, now)) {
    return {
      status: 'pairing',
      qr: row.qr,
      pairingCode: row.pairing_code,
      prompt: row.prompt,
      lastConnectedAt,
    }
  }
  return { status: 'unlinked', lastConnectedAt }
}

const CLEAR_PAIRING_REPORT = 'qr = NULL, pairing_code = NULL, prompt = NULL, answer = NULL'

/** Opens (or refreshes) the pairing window. Returns false when rate limited. */
export async function requestPairing(
  db: D1Database,
  accountId: AccountId,
  phone: string | null,
  now: number,
): Promise<boolean> {
  if (phone !== null) {
    const { meta } = await db
      .prepare(
        `INSERT INTO pairing_code_requests (account_id, requested_at)
         SELECT ?1, ?2
         WHERE (SELECT count(*) FROM pairing_code_requests WHERE account_id = ?1 AND requested_at > ?3) < ?4`,
      )
      .bind(accountId, now, now - PAIRING_CODE_LIMIT_WINDOW_SECONDS, PAIRING_CODE_LIMIT)
      .run()
    if (meta.changes === 0) return false
  }
  await db.batch([
    db
      .prepare('DELETE FROM pairing_code_requests WHERE account_id = ? AND requested_at <= ?')
      .bind(accountId, now - PAIRING_CODE_LIMIT_WINDOW_SECONDS),
    // Clearing what the collector reported stops a previous attempt's values being shown.
    db
      .prepare(
        `UPDATE links SET want_linked = 1, pairing_requested_at = ?, pairing_phone = ?, ${CLEAR_PAIRING_REPORT}
         WHERE account_id = ?`,
      )
      .bind(now, phone, accountId),
  ])
  return true
}

/**
 * Keeps the user's answer to the collector's current prompt for the next sync to hand over.
 * Returns false unless the collector is waiting for exactly this kind of answer and is syncing:
 * with the collector offline nothing would collect the secret, so it would sit in D1. The prompt
 * is cleared meanwhile, so the app shows the answer being checked rather than asking again.
 */
export async function submitAnswer(
  db: D1Database,
  accountId: AccountId,
  answer: LinkAnswer,
  now: number,
) {
  const { meta } = await db
    .prepare(
      `UPDATE links SET answer = ?2, prompt = NULL
       WHERE account_id = ?1 AND want_linked = 1 AND state != 'connected'
         AND pairing_requested_at > ?3 AND json_extract(prompt, '$.kind') = ?4
         AND (SELECT last_sync_at FROM collector WHERE id = 1) >= ?5`,
    )
    .bind(
      accountId,
      JSON.stringify(answer),
      now - PAIRING_WINDOW_SECONDS,
      answer.kind,
      now - COLLECTOR_OFFLINE_AFTER_SECONDS,
    )
    .run()
  return meta.changes === 1
}

export const unlinkStatement = (db: D1Database, accountId: AccountId) =>
  db
    .prepare(
      `UPDATE links SET want_linked = 0, pairing_requested_at = NULL, pairing_phone = NULL, ${CLEAR_PAIRING_REPORT}
       WHERE account_id = ?`,
    )
    .bind(accountId)

/**
 * Records the collector's report and returns the desired state of every
 * account. Sessions for accounts that no longer exist are ignored; the
 * collector drops them because they are missing from the response.
 */
export async function syncCollector(
  db: D1Database,
  sessions: CollectorSession[],
  outcomes: OutgoingOutcome[],
  mediaReports: MediaReport[],
  policy: MediaPolicy,
  now: number,
): Promise<DesiredAccount[]> {
  const reported = JSON.stringify(sessions)
  const results = await db.batch([
    ...outcomeStatements(db, outcomes, now),
    ...reportStatements(db, mediaReports, now),
    db
      .prepare(
        'INSERT INTO collector (id, last_sync_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET last_sync_at = excluded.last_sync_at',
      )
      .bind(now),
    // The report is a full snapshot: an account the collector no longer knows about is idle.
    db
      .prepare(
        `UPDATE links SET state = 'idle', qr = NULL, pairing_code = NULL, prompt = NULL, reported_at = ?2
         WHERE account_id NOT IN (SELECT json_extract(value, '$.accountId') FROM json_each(?1))`,
      )
      .bind(reported, now),
    db
      .prepare(
        `UPDATE links SET
           state = s.state,
           qr = CASE WHEN s.state = 'connected' THEN NULL ELSE s.qr END,
           pairing_code = CASE WHEN s.state = 'connected' THEN NULL ELSE s.pairing_code END,
           -- An answer handed over in this response is not in this report yet: until the next
           -- one, it reads as being checked rather than as the prompt it answers.
           prompt = CASE WHEN s.state = 'connected' OR links.answer IS NOT NULL THEN NULL ELSE s.prompt END,
           pairing_requested_at = CASE WHEN s.state = 'connected' THEN NULL ELSE links.pairing_requested_at END,
           pairing_phone = CASE WHEN s.state = 'connected' THEN NULL ELSE links.pairing_phone END,
           last_connected_at = CASE WHEN s.state = 'connected' THEN ?2 ELSE links.last_connected_at END,
           reported_at = ?2
         FROM (
           SELECT
             json_extract(value, '$.accountId') AS account_id,
             json_extract(value, '$.state') AS state,
             json_extract(value, '$.qr') AS qr,
             json_extract(value, '$.pairingCode') AS pairing_code,
             json_extract(value, '$.prompt') AS prompt
           FROM json_each(?1)
         ) AS s
         WHERE links.account_id = s.account_id`,
      )
      .bind(reported, now),
    selectPendingStatement(db),
    refreshQueuedStatement(db, now),
    selectOpenRequestsStatement(db, now),
    db.prepare(`SELECT ${LINK_COLUMNS}, answer FROM links ORDER BY account_id`),
    // Every answer goes out in this response or not at all (its pairing window closed).
    db.prepare('UPDATE links SET answer = NULL WHERE answer IS NOT NULL'),
  ])

  const outgoing = pendingByAccount(results.at(-5)?.results)
  const mediaRequests = requestsByAccount(results.at(-3)?.results)
  return SyncRows.parse(results.at(-2)?.results).map((link) => {
    const pairing = openPairingRequest(link, now)
    return {
      accountId: link.account_id,
      wantLinked: link.want_linked,
      pairing,
      answer: pairing && link.answer,
      outgoing: link.want_linked ? (outgoing.get(link.account_id) ?? []) : [],
      // Left out on eager platforms; see `DesiredAccount.mediaRequests`.
      ...(policy === 'on_demand' && {
        mediaRequests: link.want_linked ? (mediaRequests.get(link.account_id) ?? []) : [],
      }),
    }
  })
}
