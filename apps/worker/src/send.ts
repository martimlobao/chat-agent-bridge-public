import {
  type AccountId,
  isGroupChatId,
  MAX_OUTGOING_PER_SYNC,
  OUTGOING_MAX_AGE_SECONDS,
  OutgoingMessage,
  type OutgoingOutcome,
  PLATFORMS,
  type Platform,
} from '@bridge/shared'
import { z } from 'zod'

// Sending on the account owner's behalf, for MCP. The collector picks pending rows up from the
// sync response and reports outcomes in its next sync request; see packages/shared/src/sync.ts.

export const SEND_LIMIT = 20
export const SEND_LIMIT_WINDOW_SECONDS = 60 * 60
const EXPIRED = 'expired'

export async function isSendEnabled(db: D1Database, accountId: AccountId) {
  const enabled = await db
    .prepare('SELECT send_enabled FROM accounts WHERE id = ?')
    .bind(accountId)
    .first('send_enabled')
  return enabled === 1
}

/** Turning sending off also stops anything still waiting to go out. */
export const setSendEnabled = (db: D1Database, accountId: AccountId, enabled: boolean) =>
  db.batch([
    db
      .prepare('UPDATE accounts SET send_enabled = ? WHERE id = ?')
      .bind(enabled ? 1 : 0, accountId),
    ...(enabled ? [] : [failPendingStatement(db, accountId, 'sending was turned off')]),
  ])

/** The id an outgoing message is queued under; see `OutgoingMessage.messageId`. */
const NEW_MESSAGE_ID = {
  /** Same format as Baileys' `generateMessageID`: `3EB0` and 18 uppercase hex digits. */
  whatsapp: () =>
    `3EB0${Array.from(crypto.getRandomValues(new Uint8Array(9)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    )
      .join('')
      .toUpperCase()}`,
  /** MTProto's `random_id` is an int64; positive and nonzero keeps it unambiguous. */
  telegram: () => {
    const [random = 0n] = crypto.getRandomValues(new BigUint64Array(1))
    return String(random & 0x7fff_ffff_ffff_ffffn || 1n)
  },
} satisfies Record<Platform, () => string>

export type QueueRequest = Pick<OutgoingMessage, 'to' | 'text' | 'quoted'>

/**
 * Queues a message unless sending is off or the rate limit is reached, in one statement so
 * concurrent calls cannot overshoot. Returns the message id, or when the next send is allowed.
 */
export async function queueOutgoing(
  db: D1Database,
  accountId: AccountId,
  platform: Platform,
  { to, text, quoted }: QueueRequest,
  now: number,
): Promise<
  | { queued: true; messageId: string }
  | { queued: false; reason: 'disabled' | 'rate_limited'; retryAt: number }
> {
  const messageId = NEW_MESSAGE_ID[platform]()
  const windowStart = now - SEND_LIMIT_WINDOW_SECONDS
  const [, insert] = await db.batch([
    // Older rows no longer count towards the limit and nothing reads them.
    db
      .prepare(
        'DELETE FROM outgoing_messages WHERE account_id = ? AND created_at <= ? AND status != ?',
      )
      .bind(accountId, windowStart, 'pending'),
    db
      .prepare(
        `INSERT INTO outgoing_messages (account_id, message_id, chat_id, phone, body, quoted, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
         WHERE (SELECT send_enabled FROM accounts WHERE id = ?1) = 1
           AND (SELECT count(*) FROM outgoing_messages WHERE account_id = ?1 AND created_at > ?8) < ?9`,
      )
      .bind(
        accountId,
        messageId,
        to.kind === 'chat' ? to.chatId : null,
        to.kind === 'phone' ? to.phone : null,
        text,
        quoted && JSON.stringify(quoted),
        now,
        windowStart,
        SEND_LIMIT,
      ),
  ])
  if (insert?.meta.changes === 1) return { queued: true, messageId }
  if (!(await isSendEnabled(db, accountId)))
    return { queued: false, reason: 'disabled', retryAt: now }
  const oldest = await db
    .prepare(
      'SELECT min(created_at) AS oldest FROM outgoing_messages WHERE account_id = ? AND created_at > ?',
    )
    .bind(accountId, windowStart)
    .first('oldest')
  const retryAt = (typeof oldest === 'number' ? oldest : now) + SEND_LIMIT_WINDOW_SECONDS + 1
  return { queued: false, reason: 'rate_limited', retryAt }
}

const OutgoingStatus = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z
    .object({
      status: z.literal('sent'),
      chat_id: z.string(),
      sent_at: z.number(),
      sent_message_id: z.string(),
    })
    .transform(({ status, chat_id, sent_at, sent_message_id }) => ({
      status,
      chatId: chat_id,
      sentAt: sent_at,
      sentMessageId: sent_message_id,
    })),
  z
    .object({ status: z.literal('failed'), failure: z.string() })
    .transform(({ status, failure }) => ({ status, reason: failure })),
])

export async function getOutgoingStatus(db: D1Database, accountId: AccountId, messageId: string) {
  const row = await db
    .prepare(
      `SELECT status, chat_id, failure, sent_at,
              -- Null only on WhatsApp rows marked sent by the Worker before 0006, where they match.
              coalesce(sent_message_id, message_id) AS sent_message_id
       FROM outgoing_messages
       WHERE account_id = ? AND message_id = ?`,
    )
    .bind(accountId, messageId)
    .first()
  return row ? OutgoingStatus.parse(row) : null
}

export const failPendingStatement = (db: D1Database, accountId: AccountId, reason: string) =>
  db
    .prepare(
      `UPDATE outgoing_messages SET status = 'failed', failure = ? WHERE account_id = ? AND status = 'pending'`,
    )
    .bind(reason, accountId)

/**
 * Applies the collector's outcomes, then expires what waited too long. Unknown and already
 * settled ids are ignored, except that `sent` overrides an expiry: the message did go out.
 */
export function outcomeStatements(db: D1Database, outcomes: OutgoingOutcome[], now: number) {
  const statements = outcomes.map((outcome) =>
    outcome.status === 'sent'
      ? db
          .prepare(
            `UPDATE outgoing_messages SET status = 'sent', failure = NULL, chat_id = ?, sent_at = ?,
               sent_message_id = ?
             WHERE account_id = ? AND message_id = ?
               AND (status = 'pending' OR (status = 'failed' AND failure = ?))`,
          )
          .bind(
            outcome.chatId,
            outcome.sentAt,
            outcome.sentMessageId,
            outcome.accountId,
            outcome.messageId,
            EXPIRED,
          )
      : db
          .prepare(
            `UPDATE outgoing_messages SET status = 'failed', failure = ?
             WHERE account_id = ? AND message_id = ? AND status = 'pending'`,
          )
          .bind(outcome.reason, outcome.accountId, outcome.messageId),
  )
  // A new number that was sent to gets a contact, so its chat shows the number rather than nobody.
  for (const outcome of outcomes) {
    if (outcome.status !== 'sent') continue
    statements.push(
      db
        .prepare(
          `INSERT INTO contacts (account_id, jid, name, phone, is_group, updated_at)
           SELECT account_id, chat_id, NULL, phone, 0, ? FROM outgoing_messages
           WHERE account_id = ? AND message_id = ? AND status = 'sent' AND phone IS NOT NULL
           ON CONFLICT (account_id, jid) DO NOTHING`,
        )
        .bind(now, outcome.accountId, outcome.messageId),
    )
  }
  statements.push(
    db
      .prepare(
        `UPDATE outgoing_messages SET status = 'failed', failure = ?
         WHERE status = 'pending' AND created_at <= ?`,
      )
      .bind(EXPIRED, now - OUTGOING_MAX_AGE_SECONDS),
  )
  return statements
}

export const selectPendingStatement = (db: D1Database) =>
  db.prepare(
    `SELECT account_id, message_id, chat_id, phone, body, quoted, created_at FROM outgoing_messages
     WHERE status = 'pending' ORDER BY account_id, created_at, message_id`,
  )

const PendingRow = z
  .object({
    account_id: z.string(),
    message_id: z.string(),
    chat_id: z.string().nullable(),
    phone: z.string().nullable(),
    body: z.string(),
    quoted: z.string().nullable(),
    created_at: z.number(),
  })
  .transform((row) => ({
    accountId: row.account_id,
    message: OutgoingMessage.parse({
      messageId: row.message_id,
      to:
        row.chat_id !== null
          ? { kind: 'chat', chatId: row.chat_id }
          : { kind: 'phone', phone: row.phone },
      text: row.body,
      quoted: row.quoted === null ? null : JSON.parse(row.quoted),
      createdAt: row.created_at,
    }),
  }))

/** Pending messages per account, oldest first and bounded. */
export function pendingByAccount(rows: unknown) {
  const byAccount = new Map<string, OutgoingMessage[]>()
  for (const { accountId, message } of z.array(PendingRow).parse(rows)) {
    const list = byAccount.get(accountId) ?? []
    if (list.length < MAX_OUTGOING_PER_SYNC) list.push(message)
    byAccount.set(accountId, list)
  }
  return byAccount
}

export async function chatExists(db: D1Database, accountId: AccountId, chatId: string) {
  const row = await db
    .prepare('SELECT 1 FROM chats WHERE account_id = ? AND chat_id = ?')
    .bind(accountId, chatId)
    .first()
  return row !== null
}

/** The chat of a contact with this phone number (E.164), most recently active first. */
export async function chatOfContactPhone(db: D1Database, accountId: AccountId, phone: string) {
  const chatId = await db
    .prepare(
      `SELECT c.chat_id FROM contacts ct
       JOIN chats c ON c.account_id = ct.account_id AND c.chat_id = ct.jid
       WHERE ct.account_id = ? AND ct.phone = ? AND ct.is_group = 0
       ORDER BY c.last_sent_at DESC LIMIT 1`,
    )
    .bind(accountId, phone)
    .first('chat_id')
  return typeof chatId === 'string' ? chatId : null
}

const QuotedRow = z.object({
  from_me: z.union([z.literal(0), z.literal(1)]),
  sender_id: z.string(),
  body: z.string().nullable(),
})

/** The quote for a reply to `messageId`; null unless it is a message (not deleted) in `chatId`. */
export async function quoteFor(
  db: D1Database,
  accountId: AccountId,
  platform: Platform,
  chatId: string,
  messageId: string,
): Promise<OutgoingMessage['quoted']> {
  const row = await db
    .prepare(
      `SELECT from_me, sender_id, body FROM messages
       WHERE account_id = ? AND chat_id = ? AND message_id = ? AND deleted_at IS NULL`,
    )
    .bind(accountId, chatId, messageId)
    .first()
  if (!row) return null
  const quoted = QuotedRow.parse(row)
  const fromMe = quoted.from_me === 1
  return {
    messageId,
    fromMe,
    participant: isGroupChatId(PLATFORMS[platform], chatId) && !fromMe ? quoted.sender_id : null,
    text: quoted.body ?? '',
  }
}
