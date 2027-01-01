import type { AccountId, IngestEvent as IngestEventSchema } from '@bridge/shared'
import { z } from 'zod'
import { mediaKey } from './media'

/** As validated, with defaults filled in (the shared type is what a collector may send). */
type IngestEvent = z.output<typeof IngestEventSchema>

const sqlBool = (value: boolean | null) => (value === null ? null : value ? 1 : 0)

const CLEAR_CONTENT = `body = NULL, details = NULL, media_key = NULL, media_kind = NULL, media_mime = NULL,
  media_size = NULL, media_file_name = NULL, media_width = NULL, media_height = NULL,
  media_duration = NULL, media_voice_note = NULL, media_thumbnail = NULL, media_stored_at = NULL`

/** Binds `?1..?3` to the account, chat and message ids. */
const MESSAGE_KEY = 'account_id = ?1 AND chat_id = ?2 AND message_id = ?3'
const PENDING_FOR_MESSAGE = `pending_changes AS p
  WHERE p.account_id = ?1 AND p.chat_id = ?2 AND p.message_id = ?3
    AND messages.account_id = ?1 AND messages.chat_id = ?2 AND messages.message_id = ?3`
/** Binds `?4` to a text: whether the message already has it among its versions. */
const SAVED_TEXT = `SELECT 1 FROM message_versions WHERE ${MESSAGE_KEY} AND body = ?4`
/** The `message_versions` row for a message's current text, selected from `messages`. */
const ARCHIVED_TEXT = `messages.account_id, messages.chat_id, messages.message_id,
  COALESCE(messages.edited_at, messages.sent_at), COALESCE(messages.body, '')`

/**
 * Telegram reports deletes in `user:` and `group:` chats without the chat: message ids there are
 * unique per account, so the id alone finds the message, in the archive or earlier in this batch.
 * Supergroup message ids are only unique per chat and never match. A delete that overtakes its
 * message (unlike one with a chat) is dropped: there is no chat to keep it pending under.
 */
async function chatsOfAccountUniqueDeletes(
  db: D1Database,
  accountId: AccountId,
  events: IngestEvent[],
): Promise<Map<string, string>> {
  const accountUnique = (chatId: string) => !chatId.startsWith('supergroup:')
  const messageIds = events.flatMap((event) =>
    event.kind === 'messageDelete' && event.chatId === null ? [event.messageId] : [],
  )
  if (messageIds.length === 0) return new Map()
  const { results } = await db
    .prepare(
      `SELECT message_id, chat_id FROM messages
       WHERE account_id = ? AND message_id IN (SELECT value FROM json_each(?))
         AND chat_id NOT LIKE 'supergroup:%'`,
    )
    .bind(accountId, JSON.stringify(messageIds))
    .all()
  const stored = z.array(z.object({ message_id: z.string(), chat_id: z.string() })).parse(results)
  const batched = events.flatMap((event) =>
    event.kind === 'message' && accountUnique(event.chatId)
      ? [[event.messageId, event.chatId] as const]
      : [],
  )
  return new Map([...stored.map((row) => [row.message_id, row.chat_id] as const), ...batched])
}

/**
 * Statements per event, applied in order in a single D1 batch. Every
 * statement is idempotent so the collector can safely resend a batch.
 */
export async function ingest(
  db: D1Database,
  media: R2Bucket,
  accountId: AccountId,
  events: IngestEvent[],
  now: number,
) {
  const statements: D1PreparedStatement[] = []
  const deletedMediaKeys: Promise<string>[] = []
  const deleteChats = await chatsOfAccountUniqueDeletes(db, accountId, events)

  for (const event of events) {
    switch (event.kind) {
      case 'message': {
        const { media } = event
        const details = event.details && JSON.stringify(event.details)
        statements.push(
          db
            .prepare(
              `INSERT INTO messages (
                 account_id, chat_id, message_id, sender_id, from_me, sent_at, type, body, details,
                 quoted_message_id, media_kind, media_mime, media_size, media_file_name,
                 media_width, media_height, media_duration, media_voice_note, media_thumbnail)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (account_id, chat_id, message_id) DO NOTHING`,
            )
            .bind(
              accountId,
              event.chatId,
              event.messageId,
              event.senderId,
              event.fromMe ? 1 : 0,
              event.sentAt,
              event.type,
              event.text,
              details,
              event.quotedMessageId,
              media && event.type,
              media?.mime ?? null,
              media?.size ?? null,
              media?.fileName ?? null,
              media?.width ?? null,
              media?.height ?? null,
              media?.durationSeconds ?? null,
              sqlBool(media?.voiceNote ?? null),
              media?.thumbnail ?? null,
            ),
          db
            .prepare(
              `INSERT INTO chats (account_id, chat_id, last_sent_at, last_message_id) VALUES (?, ?, ?, ?)
               ON CONFLICT (account_id, chat_id) DO UPDATE SET
                 last_sent_at = excluded.last_sent_at, last_message_id = excluded.last_message_id
               WHERE (excluded.last_sent_at, excluded.last_message_id) > (chats.last_sent_at, chats.last_message_id)`,
            )
            .bind(accountId, event.chatId, event.sentAt, event.messageId),
        )
        if (!event.fromMe && event.senderName !== null) {
          statements.push(
            db
              .prepare(
                `INSERT INTO contacts (account_id, jid, name, phone, is_group, updated_at) VALUES (?, ?, ?, NULL, 0, ?)
                 ON CONFLICT (account_id, jid) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
                 WHERE contacts.name IS NULL`,
              )
              .bind(accountId, event.senderId, event.senderName, now),
          )
        }
        // Messages archived before media metadata or structured content existed get it
        // when they are sent again (every pairing re-imports the full history).
        if (media) {
          statements.push(
            db
              .prepare(
                `UPDATE messages SET media_kind = type, media_mime = ?, media_size = ?, media_file_name = ?,
                   media_width = ?, media_height = ?, media_duration = ?, media_voice_note = ?,
                   media_thumbnail = ?
                 WHERE account_id = ? AND chat_id = ? AND message_id = ?
                   AND media_kind IS NULL AND deleted_at IS NULL
                   AND type IN ('image', 'sticker', 'video', 'audio', 'document')`,
              )
              .bind(
                media.mime,
                media.size,
                media.fileName,
                media.width,
                media.height,
                media.durationSeconds,
                sqlBool(media.voiceNote),
                media.thumbnail,
                accountId,
                event.chatId,
                event.messageId,
              ),
          )
        }
        if (details) {
          statements.push(
            db
              .prepare(
                `UPDATE messages SET details = ?
                 WHERE account_id = ? AND chat_id = ? AND message_id = ? AND details IS NULL AND deleted_at IS NULL`,
              )
              .bind(details, accountId, event.chatId, event.messageId),
          )
        }
        statements.push(
          db
            .prepare(
              `INSERT INTO message_versions (account_id, chat_id, message_id, written_at, body)
               SELECT ${ARCHIVED_TEXT} FROM messages, ${PENDING_FOR_MESSAGE}
                 AND messages.deleted_at IS NULL
                 AND COALESCE(messages.body, '') != COALESCE(p.body, '')
                 AND (p.deleted_at IS NOT NULL OR messages.edited_at IS NULL
                   OR messages.edited_at < p.edited_at)
               ON CONFLICT DO NOTHING`,
            )
            .bind(accountId, event.chatId, event.messageId),
          db
            .prepare(
              `UPDATE messages SET body = p.body, edited_at = p.edited_at
               FROM ${PENDING_FOR_MESSAGE}
                 AND p.edited_at IS NOT NULL AND messages.deleted_at IS NULL
                 AND (messages.edited_at IS NULL OR messages.edited_at < p.edited_at)`,
            )
            .bind(accountId, event.chatId, event.messageId),
          db
            .prepare(
              `UPDATE messages SET deleted_at = p.deleted_at, ${CLEAR_CONTENT}
               FROM ${PENDING_FOR_MESSAGE}
                 AND p.deleted_at IS NOT NULL AND messages.deleted_at IS NULL`,
            )
            .bind(accountId, event.chatId, event.messageId),
          db
            .prepare(`DELETE FROM pending_changes WHERE ${MESSAGE_KEY}`)
            .bind(accountId, event.chatId, event.messageId),
        )
        break
      }
      // An edit or delete can overtake the message it targets (live events jump ahead of the
      // history import). It is then kept in pending_changes until the message arrives.
      // Whichever text loses to a newer one (the current text, an older edit arriving late, or a
      // pending edit) is kept in message_versions, unless the edit left the text as it was. An
      // edit to a message that is already deleted only adds a version, and only for a new text (its
      // last text was saved under the latest edit's time, which a resent older edit cannot match).
      case 'messageEdit':
        statements.push(
          db
            .prepare(
              `INSERT INTO message_versions (account_id, chat_id, message_id, written_at, body)
               SELECT ${ARCHIVED_TEXT} FROM messages
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL AND (edited_at IS NULL OR edited_at < ?5)
                 AND COALESCE(body, '') != ?4
               ON CONFLICT DO NOTHING`,
            )
            .bind(accountId, event.chatId, event.messageId, event.text, event.editedAt),
          db
            .prepare(
              `INSERT INTO message_versions (account_id, chat_id, message_id, written_at, body)
               SELECT ?1, ?2, ?3, ?5, ?4 FROM messages
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL AND edited_at > ?5 AND body != ?4
               UNION ALL
               SELECT ?1, ?2, ?3, ?5, ?4 WHERE NOT EXISTS (${SAVED_TEXT})
                 AND (EXISTS (SELECT 1 FROM messages WHERE ${MESSAGE_KEY} AND deleted_at IS NOT NULL)
                   OR EXISTS (SELECT 1 FROM pending_changes WHERE ${MESSAGE_KEY} AND deleted_at IS NOT NULL))
               UNION ALL
               SELECT ?1, ?2, ?3, MIN(edited_at, ?5), IIF(edited_at < ?5, body, ?4) FROM pending_changes
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL AND edited_at IS NOT NULL AND edited_at != ?5
                 AND body != ?4
               ON CONFLICT DO NOTHING`,
            )
            .bind(accountId, event.chatId, event.messageId, event.text, event.editedAt),
          db
            .prepare(
              `UPDATE messages SET body = ?4, edited_at = ?5
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL AND (edited_at IS NULL OR edited_at < ?5)`,
            )
            .bind(accountId, event.chatId, event.messageId, event.text, event.editedAt),
          db
            .prepare(
              `INSERT INTO pending_changes (account_id, chat_id, message_id, body, edited_at)
               SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM messages WHERE ${MESSAGE_KEY})
               ON CONFLICT (account_id, chat_id, message_id) DO UPDATE SET
                 body = excluded.body, edited_at = excluded.edited_at
               WHERE pending_changes.deleted_at IS NULL
                 AND (pending_changes.edited_at IS NULL OR pending_changes.edited_at < excluded.edited_at)`,
            )
            .bind(accountId, event.chatId, event.messageId, event.text, event.editedAt),
        )
        break
      case 'messageDelete': {
        const chatId = event.chatId ?? deleteChats.get(event.messageId)
        if (chatId === undefined) break
        // The text the message had is kept in message_versions; everything else is cleared.
        statements.push(
          db
            .prepare(
              `INSERT INTO message_versions (account_id, chat_id, message_id, written_at, body)
               SELECT ${ARCHIVED_TEXT} FROM messages
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL AND body != ''
               UNION ALL
               SELECT ?1, ?2, ?3, edited_at, body FROM pending_changes
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL AND edited_at IS NOT NULL
               ON CONFLICT DO NOTHING`,
            )
            .bind(accountId, chatId, event.messageId),
          db
            .prepare(
              `UPDATE messages SET deleted_at = ?4, ${CLEAR_CONTENT}
               WHERE ${MESSAGE_KEY} AND deleted_at IS NULL`,
            )
            .bind(accountId, chatId, event.messageId, event.deletedAt),
          db
            .prepare(
              `INSERT INTO pending_changes (account_id, chat_id, message_id, deleted_at)
               SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM messages WHERE ${MESSAGE_KEY})
               ON CONFLICT (account_id, chat_id, message_id) DO UPDATE SET
                 deleted_at = excluded.deleted_at, body = NULL, edited_at = NULL
               WHERE pending_changes.deleted_at IS NULL`,
            )
            .bind(accountId, chatId, event.messageId, event.deletedAt),
          db
            .prepare(`DELETE FROM poll_votes WHERE ${MESSAGE_KEY}`)
            .bind(accountId, chatId, event.messageId),
        )
        deletedMediaKeys.push(mediaKey(accountId, chatId, event.messageId))
        break
      }
      case 'reaction':
        statements.push(
          event.emoji === ''
            ? db
                .prepare(
                  'DELETE FROM reactions WHERE account_id = ? AND chat_id = ? AND message_id = ? AND reactor_id = ?',
                )
                .bind(accountId, event.chatId, event.messageId, event.reactorId)
            : db
                .prepare(
                  `INSERT INTO reactions (account_id, chat_id, message_id, reactor_id, emoji) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT (account_id, chat_id, message_id, reactor_id) DO UPDATE SET emoji = excluded.emoji`,
                )
                .bind(accountId, event.chatId, event.messageId, event.reactorId, event.emoji),
        )
        break
      case 'pollVote':
        statements.push(
          db
            .prepare(
              `INSERT INTO poll_votes (account_id, chat_id, message_id, voter_id, options, voted_at_ms)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (account_id, chat_id, message_id, voter_id) DO UPDATE SET
                 options = excluded.options, voted_at_ms = excluded.voted_at_ms
               WHERE excluded.voted_at_ms >= poll_votes.voted_at_ms`,
            )
            .bind(
              accountId,
              event.chatId,
              event.messageId,
              event.voterId,
              JSON.stringify(event.selectedOptions),
              event.votedAtMs,
            ),
        )
        break
      case 'contact':
        statements.push(
          db
            .prepare(
              `INSERT INTO contacts (account_id, jid, name, phone, is_group, updated_at) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (account_id, jid) DO UPDATE SET
                 name = COALESCE(excluded.name, contacts.name),
                 phone = COALESCE(excluded.phone, contacts.phone),
                 is_group = excluded.is_group,
                 updated_at = excluded.updated_at
               WHERE COALESCE(excluded.name, contacts.name) IS NOT contacts.name
                 OR COALESCE(excluded.phone, contacts.phone) IS NOT contacts.phone
                 OR excluded.is_group IS NOT contacts.is_group`,
            )
            .bind(accountId, event.jid, event.name, event.phone, event.isGroup ? 1 : 0, now),
        )
        break
    }
  }

  await db.batch(statements)
  const keys = await Promise.all(deletedMediaKeys)
  if (keys.length > 0) await media.delete(keys)
}
