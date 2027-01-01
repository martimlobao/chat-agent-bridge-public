import { createHash } from 'node:crypto'
import {
  type ContactCard,
  type IngestEvent,
  MAX_POLL_OPTIONS,
  type MediaInfo,
  type MediaKind,
  type MessageDetails,
  type MessageType,
  Mime,
} from '@bridge/shared'
import {
  type Chat,
  type Contact,
  type GroupMetadata,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  type LIDMapping,
  proto,
  toNumber,
  type WAMessage,
  type WAMessageKey,
} from '@whiskeysockets/baileys'

type MessageEvent = Extract<IngestEvent, { kind: 'message' }>
type ContactEvent = Extract<IngestEvent, { kind: 'contact' }>
type PollVoteEvent = Extract<IngestEvent, { kind: 'pollVote' }>
type ReactionEvent = Extract<IngestEvent, { kind: 'reaction' }>

/** Phone-number JID for a LID, if known right now. Keys and values are device-free. */
export type PnForLid = (lid: string) => string | undefined

const MAX_TEXT = 16384
const MAX_NAME = 256

/** Strips device/agent suffixes and maps a LID to its phone-number JID when known. */
export function canonicalJid(jid: string, pnForLid: PnForLid): string {
  const normalized = jidNormalizedUser(jid)
  if (!normalized) return jid
  return (isLidUser(normalized) && pnForLid(normalized)) || normalized
}

/** Status updates, broadcast lists and channels are not private conversations. */
export const isArchivedChat = (jid: string) => !isJidBroadcast(jid) && !isJidNewsletter(jid)

export function phoneFromJid(jid: string | null | undefined): string | null {
  if (!jid || !isPnUser(jid)) return null
  const user = jidDecode(jid)?.user
  return user && /^\d{5,20}$/.test(user) ? `+${user}` : null
}

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text)

function displayName(...candidates: (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed) return clip(trimmed, MAX_NAME)
  }
  return null
}

export function unixSeconds(value: Parameters<typeof toNumber>[0]): number | null {
  if (value === null || value === undefined) return null
  const seconds = toNumber(value)
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null
}

type Unwrapped = {
  content: proto.IMessage
  viewOnce: boolean
  /** Per-message key WhatsApp derives poll-vote encryption from; set on wrapper levels too. */
  messageSecret: Uint8Array | null
}

/**
 * Peels ephemeral, view-once, document-with-caption, edit and future-proof
 * wrappers (album children, Lottie stickers, newer poll versions).
 */
export function unwrapMessage(message: proto.IMessage): Unwrapped {
  let content = message
  let viewOnce = false
  let messageSecret: Uint8Array | null = null
  for (let depth = 0; depth < 6; depth++) {
    const secret = content.messageContextInfo?.messageSecret
    if (secret?.length) messageSecret = secret
    const viewOnceInner =
      content.viewOnceMessage ?? content.viewOnceMessageV2 ?? content.viewOnceMessageV2Extension
    const inner =
      viewOnceInner ??
      content.ephemeralMessage ??
      content.documentWithCaptionMessage ??
      content.editedMessage ??
      content.associatedChildMessage ??
      content.lottieStickerMessage ??
      content.pollCreationMessageV4
    if (!inner?.message) break
    viewOnce ||= viewOnceInner !== undefined && viewOnceInner !== null
    content = inner.message
  }
  return { content, viewOnce, messageSecret }
}

const MESSAGE_TYPES: [keyof proto.IMessage, MessageType][] = [
  ['conversation', 'text'],
  ['extendedTextMessage', 'text'],
  // An invitation link with a caption: closest to text.
  ['groupInviteMessage', 'text'],
  ['imageMessage', 'image'],
  ['videoMessage', 'video'],
  ['ptvMessage', 'video'],
  ['audioMessage', 'audio'],
  ['documentMessage', 'document'],
  ['stickerMessage', 'sticker'],
  ['locationMessage', 'location'],
  ['liveLocationMessage', 'location'],
  ['contactMessage', 'contact'],
  ['contactsArrayMessage', 'contact'],
  ['pollCreationMessage', 'poll'],
  ['pollCreationMessageV2', 'poll'],
  ['pollCreationMessageV3', 'poll'],
  ['pollCreationMessageV5', 'poll'],
  ['eventMessage', 'event'],
  // Business and bot messages, and the replies tapped on them: their text is what matters.
  ['buttonsMessage', 'text'],
  ['listMessage', 'text'],
  ['templateMessage', 'text'],
  ['interactiveMessage', 'text'],
  ['buttonsResponseMessage', 'text'],
  ['listResponseMessage', 'text'],
  ['templateButtonReplyMessage', 'text'],
  ['interactiveResponseMessage', 'text'],
]

/** Keys that carry no user-visible message: key distribution, protocol, receipts of other actions. */
const NOISE_KEYS = new Set<string>([
  'senderKeyDistributionMessage',
  'fastRatchetKeySenderKeyDistributionMessage',
  'messageContextInfo',
  'protocolMessage',
  'reactionMessage',
  'encReactionMessage',
  'pollUpdateMessage',
  'encEventResponseMessage',
  'encCommentMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'stickerSyncRmrMessage',
  'placeholderMessage',
  'secretEncryptedMessage',
  'messageHistoryBundle',
  'messageHistoryNotice',
  'deviceSentMessage',
  // Announces an album whose photos and videos arrive as their own messages.
  'albumMessage',
  'call',
  'chat',
])

function messageType(content: proto.IMessage): MessageType | null {
  for (const [key, type] of MESSAGE_TYPES) {
    if (content[key] !== null && content[key] !== undefined) return type
  }
  const meaningful = Object.entries(content).some(
    ([key, value]) => value !== null && value !== undefined && !NOISE_KEYS.has(key),
  )
  return meaningful ? 'other' : null
}

const pollCreation = (content: proto.IMessage) =>
  content.pollCreationMessage ??
  content.pollCreationMessageV2 ??
  content.pollCreationMessageV3 ??
  content.pollCreationMessageV5

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * The poll's options as WhatsApp identifies them in votes: the SHA-256 of
 * each raw option name, in display order.
 */
export function pollOptions(poll: proto.Message.IPollCreationMessage) {
  const raw = (poll.options ?? [])
    .flatMap((option) => (option.optionName?.trim() ? [option.optionName] : []))
    .slice(0, MAX_POLL_OPTIONS)
  return { names: raw.map((name) => clip(name.trim(), 256)), hashes: raw.map(sha256Hex) }
}

function pollDetails(content: proto.IMessage): MessageDetails | null {
  const poll = pollCreation(content)
  const question = displayName(poll?.name)
  if (!poll || !question) return null
  const { names } = pollOptions(poll)
  if (names.length === 0) return null
  // 0 means "any number"; Baileys sends single-choice polls as V3 without always setting it.
  const selectable = poll.selectableOptionsCount ?? (content.pollCreationMessageV3 ? 1 : 0)
  return {
    kind: 'poll',
    question: clip(question, 1024),
    options: names,
    multipleAnswers: selectable !== 1,
  }
}

const coordinate = (value: number | null | undefined, limit: number) =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit ? value : null

function locationDetails(content: proto.IMessage): MessageDetails | null {
  const live = content.liveLocationMessage
  const location = content.locationMessage ?? live
  if (!location) return null
  const latitude = coordinate(location.degreesLatitude, 90)
  const longitude = coordinate(location.degreesLongitude, 180)
  if (latitude === null || longitude === null) return null
  const place = content.locationMessage
  return {
    kind: 'location',
    latitude,
    longitude,
    name: displayName(place?.name),
    address: place?.address?.trim() ? clip(place.address.trim(), 512) : null,
    live: Boolean(live) || place?.isLive === true,
  }
}

const unescapeVcard = (value: string) =>
  value.replace(/\\([,;:nN\\])/g, (_, char: string) => (char.toLowerCase() === 'n' ? ' ' : char))

/**
 * Name and phone numbers from a vCard. Cards come from other people's phones,
 * so anything unexpected is skipped rather than trusted.
 */
export function parseVcard(vcard: string): ContactCard {
  const lines = vcard
    .slice(0, 64 * 1024)
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n')
  let name: string | null = null
  const phones: string[] = []
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const property = (line.slice(0, colon).split(';')[0] ?? '').split('.').at(-1)?.toUpperCase()
    const value = unescapeVcard(line.slice(colon + 1)).trim()
    if (property === 'FN' && !name) name = displayName(value)
    if (property === 'TEL' && /\d/.test(value) && /^[+\d\s().-]+$/.test(value)) {
      const phone = clip(value, 64)
      if (!phones.includes(phone) && phones.length < 20) phones.push(phone)
    }
  }
  return { name, phones }
}

function contactsDetails(content: proto.IMessage): MessageDetails | null {
  const messages = content.contactMessage
    ? [content.contactMessage]
    : (content.contactsArrayMessage?.contacts ?? [])
  const cards = messages.slice(0, 50).flatMap((card) => {
    const parsed = parseVcard(card.vcard ?? '')
    const name = displayName(card.displayName) ?? parsed.name
    return name || parsed.phones.length ? [{ name, phones: parsed.phones }] : []
  })
  return cards.length ? { kind: 'contacts', cards } : null
}

function eventDetails(content: proto.IMessage): MessageDetails | null {
  const event = content.eventMessage
  const name = displayName(event?.name)
  if (!event || !name) return null
  return {
    kind: 'event',
    name,
    startsAt: unixSeconds(event.startTime),
    place: displayName(event.location?.name, event.location?.address),
    canceled: event.isCanceled === true,
  }
}

const DETAILS: Partial<Record<MessageType, (content: proto.IMessage) => MessageDetails | null>> = {
  poll: pollDetails,
  location: locationDetails,
  contact: contactsDetails,
  event: eventDetails,
}

function locationText(
  location: proto.Message.ILocationMessage | proto.Message.ILiveLocationMessage,
  label: string | null,
) {
  const lat = location.degreesLatitude
  const lng = location.degreesLongitude
  const coordinates = typeof lat === 'number' && typeof lng === 'number' ? `${lat}, ${lng}` : null
  return ['Location:', label, coordinates && `(${coordinates})`].filter(Boolean).join(' ')
}

const lines = (...parts: (string | null | undefined)[]) =>
  parts.flatMap((part) => (part?.trim() ? [part.trim()] : [])).join('\n')

const interactiveText = (message: proto.Message.IInteractiveMessage) =>
  lines(message.header?.title, message.header?.subtitle, message.body?.text, message.footer?.text)

function businessText(content: proto.IMessage): string | null {
  const buttons = content.buttonsMessage
  const list = content.listMessage
  const template = content.templateMessage
  const hydrated = template?.hydratedTemplate ?? template?.hydratedFourRowTemplate
  const interactive = content.interactiveMessage ?? template?.interactiveMessageTemplate
  return (
    (buttons && lines(buttons.text, buttons.contentText, buttons.footerText)) ||
    (list && lines(list.title, list.description, list.footerText)) ||
    (hydrated &&
      lines(
        hydrated.hydratedTitleText,
        hydrated.hydratedContentText,
        hydrated.hydratedFooterText,
      )) ||
    (interactive && interactiveText(interactive)) ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    content.interactiveResponseMessage?.body?.text ||
    null
  )
}

export function messageText(content: proto.IMessage): string | null {
  const poll = pollCreation(content)
  const contacts = content.contactsArrayMessage
  const invite = content.groupInviteMessage
  const event = content.eventMessage
  const place = content.locationMessage
  const live = content.liveLocationMessage
  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.ptvMessage?.caption ||
    content.documentMessage?.caption ||
    content.documentMessage?.fileName ||
    (poll && lines(poll.name, ...pollOptions(poll).names.map((name) => `- ${name}`))) ||
    (place && locationText(place, displayName(place.name, place.address))) ||
    (live && locationText(live, displayName(live.caption))) ||
    (content.contactMessage?.displayName && `Contact: ${content.contactMessage.displayName}`) ||
    (contacts &&
      `Contacts: ${(contacts.contacts ?? []).flatMap((card) => card.displayName ?? []).join(', ')}`) ||
    (invite && lines(`Group invite: ${invite.groupName?.trim() || 'a group'}`, invite.caption)) ||
    (event && lines(event.name, event.description)) ||
    businessText(content)
  return text ? clip(text, MAX_TEXT) : null
}

function quotedMessageId(content: proto.IMessage): string | null {
  const contextInfo =
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.ptvMessage?.contextInfo ??
    content.audioMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    content.stickerMessage?.contextInfo ??
    content.locationMessage?.contextInfo ??
    content.liveLocationMessage?.contextInfo ??
    content.contactMessage?.contextInfo ??
    content.contactsArrayMessage?.contextInfo ??
    content.groupInviteMessage?.contextInfo ??
    content.eventMessage?.contextInfo ??
    pollCreation(content)?.contextInfo ??
    content.buttonsResponseMessage?.contextInfo ??
    content.listResponseMessage?.contextInfo ??
    content.templateButtonReplyMessage?.contextInfo ??
    content.interactiveResponseMessage?.contextInfo
  return contextInfo?.stanzaId || null
}

/** WhatsApp sometimes omits the type; these are what each kind is in practice. */
const DEFAULT_MIME: Record<MediaKind, string> = {
  image: 'image/jpeg',
  sticker: 'image/webp',
  video: 'video/mp4',
  audio: 'audio/ogg',
  document: 'application/octet-stream',
}

const positiveInt = (value: number | null | undefined, max: number) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max ? value : null

function byteSize(value: Parameters<typeof toNumber>[0]): number | null {
  if (value === null || value === undefined) return null
  const size = toNumber(value)
  return Number.isSafeInteger(size) && size >= 0 ? size : null
}

export type MediaSource = {
  kind: MediaKind
  info: MediaInfo
  /**
   * Just the media part, in the shape `downloadMediaMessage` and the phone
   * re-upload request accept (a video note is a video to both).
   */
  content: proto.IMessage
}

/** The message's file, unless it is view-once (meant to disappear, so never archived). */
export function mediaSource({ content, viewOnce }: Unwrapped): MediaSource | null {
  const image = content.imageMessage
  const sticker = content.stickerMessage
  const video = content.videoMessage ?? content.ptvMessage
  const audio = content.audioMessage
  const document = content.documentMessage
  const found: [MediaKind, proto.IMessage] | null = image
    ? ['image', { imageMessage: image }]
    : sticker
      ? ['sticker', { stickerMessage: sticker }]
      : video
        ? ['video', { videoMessage: video }]
        : audio
          ? ['audio', { audioMessage: audio }]
          : document
            ? ['document', { documentMessage: document }]
            : null
  const media = image ?? sticker ?? video ?? audio ?? document
  if (!found || !media || viewOnce || ('viewOnce' in media && media.viewOnce)) return null
  const [kind, part] = found
  const declared = Mime.safeParse((media.mimetype ?? '').split(';')[0]?.trim().toLowerCase())
  // Same precedence as `found`, so only the chosen part's fields are read.
  const visual = kind === 'audio' || kind === 'document' ? null : (image ?? sticker ?? video)
  const timed = kind === 'video' ? video : kind === 'audio' ? audio : null
  const fileName = kind === 'document' ? document?.fileName?.trim() : null
  const info: MediaInfo = {
    mime: declared.success ? declared.data : DEFAULT_MIME[kind],
    size: byteSize(media.fileLength),
    fileName: fileName ? clip(fileName, 255) : null,
    width: positiveInt(visual?.width, 100_000),
    height: positiveInt(visual?.height, 100_000),
    durationSeconds:
      timed && typeof timed.seconds === 'number' && timed.seconds >= 0
        ? Math.floor(timed.seconds)
        : null,
    voiceNote: kind === 'audio' ? audio?.ptt === true : null,
  }
  return { kind, info, content: part }
}

/** Group participant (history messages keep it outside the key), or the direct chat itself. */
const rawSender = (message: WAMessage, chatJid: string) =>
  isJidGroup(chatJid) ? (message.key.participant ?? message.participant ?? null) : chatJid

/**
 * Votes WhatsApp already decrypted and attached to a poll in history sync.
 * Live votes arrive encrypted instead; see `polls.ts`.
 */
function historyVotes(
  message: WAMessage,
  poll: proto.Message.IPollCreationMessage,
  chatId: string,
  pnForLid: PnForLid,
): PollVoteEvent[] {
  const { hashes } = pollOptions(poll)
  const messageId = message.key.id
  if (!messageId) return []
  return (message.pollUpdates ?? []).flatMap((update) => {
    const key = update.pollUpdateMessageKey
    const voter = key?.fromMe ? 'me' : (key?.participant ?? key?.remoteJid)
    const votedAtMs = unixMillis(update.senderTimestampMs) ?? unixMillis(update.serverTimestampMs)
    if (!voter || !votedAtMs) return []
    return [
      {
        kind: 'pollVote',
        chatId,
        messageId,
        voterId: voter === 'me' ? 'me' : canonicalJid(voter, pnForLid),
        selectedOptions: optionIndexes(update.vote?.selectedOptions ?? [], hashes),
        votedAtMs,
      },
    ]
  })
}

function reactionEvent(
  chatId: string,
  messageId: string,
  fromMe: boolean,
  sender: string | null,
  text: string | null | undefined,
  pnForLid: PnForLid,
): ReactionEvent | null {
  const emoji = text ?? ''
  if (emoji.length > 64 || (!fromMe && !sender)) return null
  const reactorId = fromMe || !sender ? 'me' : canonicalJid(sender, pnForLid)
  return { kind: 'reaction', chatId, messageId, reactorId, emoji }
}

/**
 * Reactions WhatsApp attaches to the target message in history sync (and Baileys to a
 * buffered upsert). Live reactions arrive as their own `reactionMessage` instead.
 */
function attachedReactions(
  message: WAMessage,
  remoteJid: string,
  chatId: string,
  pnForLid: PnForLid,
): ReactionEvent[] {
  const messageId = message.key.id
  if (!messageId) return []
  return (message.reactions ?? []).flatMap(({ key, text }) => {
    if (!key) return []
    const sender = isJidGroup(remoteJid) ? (key.participant ?? null) : remoteJid
    const event = reactionEvent(chatId, messageId, key.fromMe === true, sender, text, pnForLid)
    return event ? [event] : []
  })
}

/** Selected option hashes to indexes; hashes of unknown options are dropped. */
export function optionIndexes(selected: Uint8Array[], hashes: string[]): number[] {
  const indexes = selected.flatMap((hash) => {
    const index = hashes.indexOf(Buffer.from(hash).toString('hex'))
    return index >= 0 ? [index] : []
  })
  return [...new Set(indexes)].sort((a, b) => a - b)
}

export function unixMillis(value: Parameters<typeof toNumber>[0]): number | null {
  if (value === null || value === undefined) return null
  const ms = toNumber(value)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null
}

/**
 * Converts one WhatsApp message (live or history) into ingest events. Edits,
 * revokes and reactions arrive as messages too, which is why this can return
 * a non-`message` event. Returns `[]` for anything that is not archived.
 */
export function normalizeMessage(message: WAMessage, pnForLid: PnForLid): IngestEvent[] {
  const { remoteJid, id: messageId } = message.key
  if (!remoteJid || !messageId || !message.message || !isArchivedChat(remoteJid)) return []
  const chatId = canonicalJid(remoteJid, pnForLid)
  const fromMe = message.key.fromMe === true
  const sentAt = unixSeconds(message.messageTimestamp)
  const unwrapped = unwrapMessage(message.message)
  const { content, viewOnce } = unwrapped

  const protocol = content.protocolMessage
  if (protocol) {
    const targetId = protocol.key?.id
    if (!targetId) return []
    if (protocol.type === proto.Message.ProtocolMessage.Type.REVOKE) {
      return sentAt
        ? [{ kind: 'messageDelete', chatId, messageId: targetId, deletedAt: sentAt }]
        : []
    }
    if (protocol.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) {
      const edited =
        protocol.editedMessage && messageText(unwrapMessage(protocol.editedMessage).content)
      const editedMs = protocol.timestampMs ? toNumber(protocol.timestampMs) : 0
      const editedAt = unixSeconds(Math.floor(editedMs / 1000)) ?? sentAt
      if (!edited || !editedAt) return []
      return [{ kind: 'messageEdit', chatId, messageId: targetId, text: edited, editedAt }]
    }
    return []
  }

  const sender = rawSender(message, remoteJid)

  const reaction = content.reactionMessage
  if (reaction) {
    const targetId = reaction.key?.id
    const event =
      targetId && reactionEvent(chatId, targetId, fromMe, sender, reaction.text, pnForLid)
    return event ? [event] : []
  }

  const type = messageType(content)
  if (!type || !sentAt || (!fromMe && !sender)) return []
  // View-once content is meant to disappear; only its type is archived.
  const event: MessageEvent = {
    kind: 'message',
    chatId,
    messageId,
    senderId: fromMe || !sender ? 'me' : canonicalJid(sender, pnForLid),
    fromMe,
    sentAt,
    type,
    text: viewOnce ? null : messageText(content),
    quotedMessageId: quotedMessageId(content),
    senderName: fromMe ? null : displayName(message.pushName),
    media: mediaSource(unwrapped)?.info ?? null,
    details: viewOnce ? null : (DETAILS[type]?.(content) ?? null),
  }
  const poll = pollCreation(content)
  return [
    event,
    ...(poll && event.details ? historyVotes(message, poll, chatId, pnForLid) : []),
    ...attachedReactions(message, remoteJid, chatId, pnForLid),
  ]
}

/** LID↔phone pairs WhatsApp attaches to message keys when it addresses someone by LID. */
export function mappingsFromKey(key: WAMessageKey): LIDMapping[] {
  const pairs: LIDMapping[] = []
  for (const [id, alt] of [
    [key.remoteJid, key.remoteJidAlt],
    [key.participant, key.participantAlt],
  ]) {
    if (!id || !alt) continue
    if (isLidUser(id) && isPnUser(alt)) pairs.push({ lid: id, pn: alt })
    else if (isPnUser(id) && isLidUser(alt)) pairs.push({ lid: alt, pn: id })
  }
  return pairs
}

/** Contacts may name the same person by LID and by phone number. */
export function mappingsFromContact({ id, lid, phoneNumber }: Partial<Contact>): LIDMapping[] {
  const lidJid = [id, lid].find((jid) => jid && isLidUser(jid))
  const pnJid = [phoneNumber, id].find((jid) => jid && isPnUser(jid))
  return lidJid && pnJid ? [{ lid: lidJid, pn: pnJid }] : []
}

/** Device-free mapping, or null if either side is not the expected kind of JID. */
export function normalizeMapping({ lid, pn }: LIDMapping): LIDMapping | null {
  const normalizedLid = jidNormalizedUser(lid)
  const normalizedPn = jidNormalizedUser(pn)
  return isLidUser(normalizedLid) && isPnUser(normalizedPn)
    ? { lid: normalizedLid, pn: normalizedPn }
    : null
}

/** Records the phone on the LID contact, so senders stored under a LID still get a number. */
export function lidContact({ lid, pn }: LIDMapping): ContactEvent | null {
  const phone = phoneFromJid(pn)
  return phone ? { kind: 'contact', jid: lid, name: null, phone, isGroup: false } : null
}

export function normalizeContact(
  contact: Partial<Contact>,
  pnForLid: PnForLid,
): ContactEvent | null {
  if (!contact.id || !isArchivedChat(contact.id)) return null
  const jid = canonicalJid(contact.id, pnForLid)
  const name = displayName(contact.name, contact.verifiedName, contact.notify)
  const phone = phoneFromJid(contact.phoneNumber) ?? phoneFromJid(jid)
  if (!name && !phone) return null
  return { kind: 'contact', jid, name, phone, isGroup: isJidGroup(jid) === true }
}

export function normalizeGroup(group: Partial<GroupMetadata>): ContactEvent | null {
  const name = displayName(group.subject)
  if (!group.id || !name) return null
  return { kind: 'contact', jid: group.id, name, phone: null, isGroup: true }
}

export function normalizeChat(chat: Partial<Chat>, pnForLid: PnForLid): ContactEvent | null {
  const name = displayName(chat.name)
  if (!chat.id || !name || !isArchivedChat(chat.id)) return null
  const jid = canonicalJid(chat.id, pnForLid)
  return { kind: 'contact', jid, name, phone: phoneFromJid(jid), isGroup: isJidGroup(jid) === true }
}
