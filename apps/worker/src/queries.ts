import {
  type AccountId,
  type Cursor,
  encodeCursor,
  isGroupChatId,
  isInlineMedia,
  MediaKind,
  MessageDetails,
  MessageType,
  PLATFORMS,
  type Platform,
} from '@bridge/shared'
import { findMentions, type Mentions } from '@bridge/shared/mentions'
import { z } from 'zod'
import {
  joinRequest,
  type MediaContext,
  mediaAvailability,
  mediaRequestView,
  openRequestStatement,
  RequestColumns,
  requestColumns,
} from './media-requests'

// Read queries shared by the REST API and MCP so the two can never drift.

const SqlBool = z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1)
const Timestamp = z.number().int()

const jsonColumn = <Schema extends z.ZodType>(schema: Schema) =>
  z
    .string()
    .transform((json): unknown => JSON.parse(json))
    .pipe(schema)

const Reactions = jsonColumn(z.array(z.object({ emoji: z.string(), reactorId: z.string() })))
const Votes = jsonColumn(z.array(z.object({ voterId: z.string(), options: z.array(z.number()) })))
/** An edited or deleted message's earlier texts, oldest first; '' is stored for no text. */
const Versions = jsonColumn(
  z.array(
    z
      .object({ body: z.string(), written_at: Timestamp })
      .transform((version) => ({ text: version.body || null, writtenAt: version.written_at })),
  ),
)

const MediaColumns = z
  .object({
    media_kind: MediaKind.nullable(),
    media_mime: z.string().nullable(),
    media_size: z.number().int().nullable(),
    media_file_name: z.string().nullable(),
    media_width: z.number().int().nullable(),
    media_height: z.number().int().nullable(),
    media_duration: z.number().int().nullable(),
    media_voice_note: SqlBool.nullable(),
    media_thumbnail: z.string().nullable(),
    media_stored: SqlBool,
    /** Null on files the previous Worker uploaded; see `mediaAvailability`. */
    media_stored_at: z.number().int().nullable(),
  })
  .extend(RequestColumns.shape)

const MEDIA_COLUMNS = `m.media_kind, m.media_mime, m.media_size, m.media_file_name, m.media_width,
  m.media_height, m.media_duration, m.media_voice_note, m.media_thumbnail,
  m.media_key IS NOT NULL AS media_stored, m.media_stored_at,
  ${requestColumns('mr')}`

function mediaView(row: z.output<typeof MediaColumns>, context: MediaContext) {
  if (row.media_kind === null || row.media_mime === null) return null
  const availability = mediaAvailability(context, {
    stored: row.media_stored,
    storedAt: row.media_stored_at,
    size: row.media_size,
  })
  return {
    kind: row.media_kind,
    mime: row.media_mime,
    size: row.media_size,
    fileName: row.media_file_name,
    width: row.media_width,
    height: row.media_height,
    durationSeconds: row.media_duration,
    voiceNote: row.media_voice_note,
    /** Base64 JPEG preview, for showing a file that is not stored yet. */
    thumbnail: row.media_thumbnail,
    availability,
    /** The latest request for the file, while it can be fetched. */
    request: availability === 'on_demand' ? mediaRequestView(row, context.now) : null,
    /** Served with its own type (playable/viewable in a browser) rather than as a download. */
    inline: isInlineMedia(row.media_kind, row.media_mime),
  }
}
export type MediaView = NonNullable<ReturnType<typeof mediaView>>

// ---------------------------------------------------------------------------
// People. A person can be stored under a LID (`<number>@lid`) whose contact has
// no name, only the phone number it maps to; the name then lives on that
// number's own contact (`<phone>@s.whatsapp.net`). Every name shown resolves
// through both.

/** Joins `alias_pn`: the contact of the phone number stored on contact `alias`. */
const joinPhoneContact = (alias: string) => `
LEFT JOIN contacts ${alias}_pn ON ${alias}_pn.account_id = ${alias}.account_id
  AND ${alias}_pn.jid = substr(${alias}.phone, 2) || '@s.whatsapp.net'`

/** Joins the contact `alias` for `jid` (and its phone contact), for `contactName(alias)`. */
const joinContact = (alias: string, accountId: string, jid: string) => `
LEFT JOIN contacts ${alias} ON ${alias}.account_id = ${accountId} AND ${alias}.jid = ${jid}
${joinPhoneContact(alias)}`

const contactName = (alias: string) => `COALESCE(${alias}.name, ${alias}_pn.name)`

/** JID → name (else phone) and phone; present exactly when the JID is a contact of the account. */
type People = Map<string, { name: string | null; phone: string | null }>

/** One query, whatever the number of JIDs: they travel as a single JSON parameter. */
async function lookupPeople(db: D1Database, accountId: AccountId, jids: string[]): Promise<People> {
  const unique = [...new Set(jids)].filter((jid) => jid !== 'me')
  if (unique.length === 0) return new Map()
  const { results } = await db
    .prepare(
      `SELECT p.jid, COALESCE(${contactName('p')}, p.phone) AS name, p.phone
       FROM contacts p ${joinPhoneContact('p')}
       WHERE p.account_id = ? AND p.jid IN (SELECT value FROM json_each(?))`,
    )
    .bind(accountId, JSON.stringify(unique))
    .all()
  const rows = z
    .array(z.object({ jid: z.string(), name: z.string().nullable(), phone: z.string().nullable() }))
    .parse(results)
  return new Map(rows.map(({ jid, ...person }) => [jid, person]))
}

const phoneUser = (jid: string) => /^(\d+)@s\.whatsapp\.net$/.exec(jid)?.[1]

/** The stored phone (a LID's comes from its contact), else the one in a phone-number JID. */
function personPhone(people: People, jid: string) {
  const user = phoneUser(jid)
  return people.get(jid)?.phone ?? (user ? `+${user}` : null)
}

/** Contact name, else phone number; null for "me" and for a LID nothing is known about. */
const personName = (people: People, jid: string) =>
  people.get(jid)?.name ?? personPhone(people, jid)

/** A mention can name a LID or a phone number; both JIDs are looked up. */
const mentionJids = (text: string | null) =>
  text === null
    ? []
    : findMentions(text).flatMap(({ user }) => [`${user}@lid`, `${user}@s.whatsapp.net`])

/** Only mentions of the account's own contacts resolve: digits in ordinary text stay as they are. */
function mentionsIn(texts: (string | null)[], people: People): Mentions {
  const mentions: Mentions = {}
  for (const { user } of texts.flatMap((text) => (text === null ? [] : findMentions(text)))) {
    const lid = `${user}@lid`
    const pn = `${user}@s.whatsapp.net`
    const name = people.get(lid)?.name ?? (people.has(pn) ? personName(people, pn) : null)
    if (name !== null) mentions[user] = name
  }
  return mentions
}

/** Polls carry each option's current voters; votes for unknown options are ignored. */
function detailsView(
  details: MessageDetails | null,
  votes: z.output<typeof Votes>,
  people: People,
) {
  if (details?.kind !== 'poll') return details
  return {
    kind: details.kind,
    question: details.question,
    multipleAnswers: details.multipleAnswers,
    options: details.options.map((name, index) => ({
      name,
      voters: votes
        .filter((vote) => vote.options.includes(index))
        .map(({ voterId }) => ({
          voterId,
          voterName: personName(people, voterId),
          voterPhone: personPhone(people, voterId),
        })),
    })),
  }
}

const MessageRow = z
  .object({
    chat_id: z.string(),
    chat_name: z.string().nullable(),
    message_id: z.string(),
    sender_id: z.string(),
    sender_name: z.string().nullable(),
    sender_phone: z.string().nullable(),
    from_me: SqlBool,
    sent_at: Timestamp,
    type: MessageType,
    body: z.string().nullable(),
    details: jsonColumn(MessageDetails).nullable(),
    edited_at: Timestamp.nullable(),
    deleted_at: Timestamp.nullable(),
    quoted_message_id: z.string().nullable(),
    reactions: Reactions,
    votes: Votes,
    versions: Versions,
  })
  .extend(MediaColumns.shape)
  .transform((row) => ({
    chatId: row.chat_id,
    chatName: row.chat_name,
    messageId: row.message_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderPhone: row.sender_phone,
    fromMe: row.from_me,
    sentAt: row.sent_at,
    type: row.type,
    text: row.body,
    editedAt: row.edited_at,
    deletedAt: row.deleted_at,
    quotedMessageId: row.quoted_message_id,
    media: row,
    details: row.details,
    votes: row.votes,
    reactions: row.reactions,
    previousVersions: row.versions,
  }))
const MessageRows = z.array(MessageRow)
type MessageRow = z.output<typeof MessageRow>

const messageTexts = (row: Pick<MessageRow, 'text' | 'previousVersions'>) => [
  row.text,
  ...row.previousVersions.map((version) => version.text),
]

const messagePeople = (row: MessageRow) => [
  ...messageTexts(row).flatMap(mentionJids),
  ...row.reactions.map((reaction) => reaction.reactorId),
  ...row.votes.map((vote) => vote.voterId),
]

const messageView = ({ votes, ...row }: MessageRow, people: People, context: MediaContext) => ({
  ...row,
  media: mediaView(row.media, context),
  // One map for the current and earlier texts.
  mentions: mentionsIn(messageTexts(row), people),
  details: detailsView(row.details, votes, people),
  reactions: row.reactions.map((reaction) => ({
    ...reaction,
    reactorName: personName(people, reaction.reactorId),
    reactorPhone: personPhone(people, reaction.reactorId),
  })),
})
export type MessageView = ReturnType<typeof messageView>

async function messageViews(
  db: D1Database,
  accountId: AccountId,
  rows: MessageRow[],
  context: MediaContext,
) {
  const people = await lookupPeople(db, accountId, rows.flatMap(messagePeople))
  return rows.map((row) => messageView(row, people, context))
}

const selectMessages = (where: string) => `
SELECT
  m.chat_id, ${contactName('cc')} AS chat_name, m.message_id, m.sender_id,
  ${contactName('sc')} AS sender_name, sc.phone AS sender_phone, m.from_me, m.sent_at, m.type, m.body,
  m.details, m.edited_at, m.deleted_at, m.quoted_message_id, ${MEDIA_COLUMNS},
  (SELECT json_group_array(json_object('emoji', r.emoji, 'reactorId', r.reactor_id))
    FROM reactions r
    WHERE r.account_id = m.account_id AND r.chat_id = m.chat_id AND r.message_id = m.message_id
  ) AS reactions,
  CASE WHEN m.type = 'poll' THEN
    (SELECT json_group_array(json_object('voterId', v.voter_id, 'options', json(v.options)))
      FROM poll_votes v
      WHERE v.account_id = m.account_id AND v.chat_id = m.chat_id AND v.message_id = m.message_id)
  ELSE '[]' END AS votes,
  CASE WHEN m.edited_at IS NOT NULL OR m.deleted_at IS NOT NULL THEN
    (SELECT json_group_array(json_object('body', v.body, 'written_at', v.written_at))
      FROM (SELECT body, written_at FROM message_versions v
        WHERE v.account_id = m.account_id AND v.chat_id = m.chat_id AND v.message_id = m.message_id
        ORDER BY written_at) v)
  ELSE '[]' END AS versions
FROM messages m
${joinRequest('mr', 'm')}
${joinContact('cc', 'm.account_id', 'm.chat_id')}
${joinContact('sc', 'm.account_id', 'm.sender_id')}
WHERE ${where}`

const NEWEST_FIRST = 'ORDER BY m.sent_at DESC, m.message_id DESC'
const OLDEST_FIRST = 'ORDER BY m.sent_at ASC, m.message_id ASC'

const ChatRow = z
  .object({
    chat_id: z.string(),
    name: z.string().nullable(),
    phone: z.string().nullable(),
    is_group: SqlBool.nullable(),
    last_sent_at: Timestamp,
    last_message_id: z.string(),
    type: MessageType,
    body: z.string().nullable(),
    from_me: SqlBool,
    voice_note: SqlBool.nullable(),
  })
  .transform((row) => ({
    chatId: row.chat_id,
    name: row.name,
    phone: row.phone,
    isGroup: row.is_group,
    lastMessage: {
      messageId: row.last_message_id,
      type: row.type,
      text: row.body,
      sentAt: row.last_sent_at,
      fromMe: row.from_me,
      voiceNote: row.voice_note === true,
    },
  }))
const ChatRows = z.array(ChatRow)
type ChatRow = z.output<typeof ChatRow>

const chatView = (chat: ChatRow, people: People, platform: Platform) => ({
  ...chat,
  // A chat with no contact yet is a group if its id says so.
  isGroup: chat.isGroup ?? isGroupChatId(PLATFORMS[platform], chat.chatId),
  lastMessage: { ...chat.lastMessage, mentions: mentionsIn([chat.lastMessage.text], people) },
})
export type ChatSummary = ReturnType<typeof chatView>

const chatPeople = (chat: ChatRow) => mentionJids(chat.lastMessage.text)

const selectChats = (where: string) => `
SELECT
  c.chat_id, ${contactName('ct')} AS name, ct.phone,
  ct.is_group,
  c.last_sent_at, c.last_message_id, m.type, m.body, m.from_me, m.media_voice_note AS voice_note
FROM chats c
JOIN messages m
  ON m.account_id = c.account_id AND m.chat_id = c.chat_id AND m.message_id = c.last_message_id
${joinContact('ct', 'c.account_id', 'c.chat_id')}
WHERE ${where}
ORDER BY c.last_sent_at DESC, c.chat_id DESC`

const messageCursor = (message: MessageView) =>
  encodeCursor({ at: message.sentAt, id: message.messageId })

export async function listChats(
  db: D1Database,
  accountId: AccountId,
  { platform, cursor, limit }: { platform: Platform; cursor: Cursor | undefined; limit: number },
) {
  const statement = cursor
    ? db
        .prepare(
          `${selectChats('c.account_id = ?1 AND (c.last_sent_at, c.chat_id) < (?2, ?3)')} LIMIT ?4`,
        )
        .bind(accountId, cursor.at, cursor.id, limit + 1)
    : db.prepare(`${selectChats('c.account_id = ?1')} LIMIT ?2`).bind(accountId, limit + 1)
  const rows = ChatRows.parse((await statement.all()).results)
  const page = rows.slice(0, limit)
  const people = await lookupPeople(db, accountId, page.flatMap(chatPeople))
  const chats = page.map((chat) => chatView(chat, people, platform))
  const last = chats.at(-1)
  return {
    chats,
    nextCursor:
      rows.length > limit && last
        ? encodeCursor({ at: last.lastMessage.sentAt, id: last.chatId })
        : null,
  }
}

export type MessagePage =
  | { kind: 'latest' }
  | { kind: 'before'; cursor: Cursor }
  | { kind: 'after'; cursor: Cursor }
  | { kind: 'around'; messageId: string }

/**
 * Messages in one chat, oldest first. `olderCursor`/`newerCursor` are non-null
 * when more messages may exist in that direction; pass them back as
 * `before`/`after`.
 */
export async function getMessages(
  db: D1Database,
  accountId: AccountId,
  chatId: string,
  page: MessagePage,
  limit: number,
  context: MediaContext,
) {
  const inChat = 'm.account_id = ?1 AND m.chat_id = ?2'
  const fetchRows = async (statement: D1PreparedStatement) =>
    MessageRows.parse((await statement.all()).results)

  let older: MessageRow[] = []
  let newer: MessageRow[] = []
  let hasOlder = false
  let hasNewer = false

  switch (page.kind) {
    case 'latest':
    case 'before': {
      const rows =
        page.kind === 'latest'
          ? await fetchRows(
              db
                .prepare(`${selectMessages(inChat)} ${NEWEST_FIRST} LIMIT ?3`)
                .bind(accountId, chatId, limit + 1),
            )
          : await fetchRows(
              db
                .prepare(
                  `${selectMessages(`${inChat} AND (m.sent_at, m.message_id) < (?3, ?4)`)} ${NEWEST_FIRST} LIMIT ?5`,
                )
                .bind(accountId, chatId, page.cursor.at, page.cursor.id, limit + 1),
            )
      older = rows.slice(0, limit).reverse()
      hasOlder = rows.length > limit
      hasNewer = page.kind === 'before'
      break
    }
    case 'after': {
      const rows = await fetchRows(
        db
          .prepare(
            `${selectMessages(`${inChat} AND (m.sent_at, m.message_id) > (?3, ?4)`)} ${OLDEST_FIRST} LIMIT ?5`,
          )
          .bind(accountId, chatId, page.cursor.at, page.cursor.id, limit + 1),
      )
      newer = rows.slice(0, limit)
      hasNewer = rows.length > limit
      hasOlder = true
      break
    }
    case 'around': {
      const target = await db
        .prepare(
          'SELECT sent_at FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?',
        )
        .bind(accountId, chatId, page.messageId)
        .first('sent_at')
      if (typeof target !== 'number') return null
      const olderCount = Math.ceil(limit / 2)
      const newerCount = limit - olderCount
      const [olderResult, newerResult] = await db.batch([
        db
          .prepare(
            `${selectMessages(`${inChat} AND (m.sent_at, m.message_id) <= (?3, ?4)`)} ${NEWEST_FIRST} LIMIT ?5`,
          )
          .bind(accountId, chatId, target, page.messageId, olderCount + 1),
        db
          .prepare(
            `${selectMessages(`${inChat} AND (m.sent_at, m.message_id) > (?3, ?4)`)} ${OLDEST_FIRST} LIMIT ?5`,
          )
          .bind(accountId, chatId, target, page.messageId, newerCount + 1),
      ])
      const olderRows = MessageRows.parse(olderResult?.results)
      const newerRows = MessageRows.parse(newerResult?.results)
      older = olderRows.slice(0, olderCount).reverse()
      newer = newerRows.slice(0, newerCount)
      hasOlder = olderRows.length > olderCount
      hasNewer = newerRows.length > newerCount
      break
    }
  }

  const messages = await messageViews(db, accountId, [...older, ...newer], context)
  const first = messages.at(0)
  const last = messages.at(-1)
  return {
    messages,
    olderCursor: hasOlder && first ? messageCursor(first) : null,
    newerCursor: hasNewer && last ? messageCursor(last) : null,
  }
}

/** Newest first across all chats, optionally only those sent at or after `since`. */
export async function getRecentMessages(
  db: D1Database,
  accountId: AccountId,
  { since, limit }: { since: number | undefined; limit: number },
  context: MediaContext,
) {
  const { results } = await db
    .prepare(`${selectMessages('m.account_id = ?1 AND m.sent_at >= ?2')} ${NEWEST_FIRST} LIMIT ?3`)
    .bind(accountId, since ?? 0, limit)
    .all()
  return messageViews(db, accountId, MessageRows.parse(results), context)
}

const SEARCH_MESSAGE_LIMIT = 50
const SEARCH_CHAT_LIMIT = 20

const likePattern = (query: string) => `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`

/**
 * Trigram FTS needs at least three characters; two-character queries fall
 * back to LIKE, which scans the account's messages.
 */
export async function search(
  db: D1Database,
  accountId: AccountId,
  platform: Platform,
  query: string,
  context: MediaContext,
) {
  const messageStatement =
    [...query].length >= 3
      ? db
          .prepare(
            `${selectMessages('m.account_id = ?1 AND m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?2)')} ${NEWEST_FIRST} LIMIT ?3`,
          )
          .bind(accountId, `"${query.replaceAll('"', '""')}"`, SEARCH_MESSAGE_LIMIT)
      : db
          .prepare(
            `${selectMessages("m.account_id = ?1 AND m.body LIKE ?2 ESCAPE '\\'")} ${NEWEST_FIRST} LIMIT ?3`,
          )
          .bind(accountId, likePattern(query), SEARCH_MESSAGE_LIMIT)
  const chatStatement = db
    .prepare(
      `${selectChats(`c.account_id = ?1 AND (${contactName('ct')} LIKE ?2 ESCAPE '\\' OR ct.phone LIKE ?2 ESCAPE '\\')`)} LIMIT ?3`,
    )
    .bind(accountId, likePattern(query), SEARCH_CHAT_LIMIT)
  const [messageResult, chatResult] = await db.batch([messageStatement, chatStatement])
  const messages = MessageRows.parse(messageResult?.results)
  const chats = ChatRows.parse(chatResult?.results)
  const people = await lookupPeople(db, accountId, [
    ...messages.flatMap(messagePeople),
    ...chats.flatMap(chatPeople),
  ])
  return {
    messages: messages.map((row) => messageView(row, people, context)),
    chats: chats.map((chat) => chatView(chat, people, platform)),
  }
}

/** One message's media, as every message read shows it; null if it has none. */
export async function getMessageMedia(
  db: D1Database,
  accountId: AccountId,
  chatId: string,
  messageId: string,
  context: MediaContext,
) {
  const row = await db
    .prepare(
      `SELECT ${MEDIA_COLUMNS} FROM messages m ${joinRequest('mr', 'm')}
       WHERE m.account_id = ? AND m.chat_id = ? AND m.message_id = ? AND m.media_kind IS NOT NULL`,
    )
    .bind(accountId, chatId, messageId)
    .first()
  return row && mediaView(MediaColumns.parse(row), context)
}

/**
 * Asks for a file that is `on_demand` (see `openRequestStatement`) and returns its media as it
 * then is; anything else is returned untouched. Null if the message has no media.
 */
export async function requestMedia(
  db: D1Database,
  accountId: AccountId,
  chatId: string,
  messageId: string,
  context: MediaContext,
) {
  const media = await getMessageMedia(db, accountId, chatId, messageId, context)
  if (media?.availability !== 'on_demand') return media
  await openRequestStatement(db, accountId, chatId, messageId, context.now).run()
  return getMessageMedia(db, accountId, chatId, messageId, context)
}

const MediaRef = z.object({
  media_key: z.string(),
  media_kind: MediaKind,
  media_mime: z.string(),
  media_size: z.number().int().nonnegative(),
  media_file_name: z.string().nullable(),
  media_stored_at: z.number().int().nullable(),
})

/** The file of a message, if it is stored. */
export async function getMediaRef(
  db: D1Database,
  accountId: AccountId,
  chatId: string,
  messageId: string,
  context: MediaContext,
) {
  const row = await db
    .prepare(
      `SELECT media_key, media_kind, media_mime, media_size, media_file_name, media_stored_at
       FROM messages
       WHERE account_id = ? AND chat_id = ? AND message_id = ? AND media_key IS NOT NULL`,
    )
    .bind(accountId, chatId, messageId)
    .first()
  if (!row) return null
  const ref = MediaRef.parse(row)
  const file = { stored: true, storedAt: ref.media_stored_at, size: ref.media_size }
  if (mediaAvailability(context, file) !== 'stored') return null
  return {
    key: ref.media_key,
    kind: ref.media_kind,
    mime: ref.media_mime,
    size: ref.media_size,
    fileName: ref.media_file_name,
  }
}
