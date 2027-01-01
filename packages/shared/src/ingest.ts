import { z } from 'zod'
import { MEDIA_FIELDS, MediaInfo, MediaKind } from './media'
import { AccountId, EntityId, MessageText, UnixSeconds } from './primitives'

export const MessageType = z.enum([
  'text',
  'image',
  'video',
  'audio',
  'document',
  'sticker',
  'location',
  'contact',
  'poll',
  'event',
  'other',
])
export type MessageType = z.infer<typeof MessageType>

export const MAX_POLL_OPTIONS = 32
const Label = (max: number) => z.string().min(1).max(max)

export const PollDetails = z.strictObject({
  kind: z.literal('poll'),
  question: Label(1024),
  /** Votes refer to options by index into this list. */
  options: z.array(Label(256)).min(1).max(MAX_POLL_OPTIONS),
  multipleAnswers: z.boolean(),
})

export const LocationDetails = z.strictObject({
  kind: z.literal('location'),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  name: Label(256).nullable(),
  address: Label(512).nullable(),
  live: z.boolean(),
})

export const ContactCard = z.strictObject({
  name: Label(256).nullable(),
  phones: z.array(Label(64)).max(20),
})
export type ContactCard = z.infer<typeof ContactCard>

export const ContactsDetails = z.strictObject({
  kind: z.literal('contacts'),
  cards: z.array(ContactCard).min(1).max(50),
})

export const EventDetails = z.strictObject({
  kind: z.literal('event'),
  name: Label(256),
  startsAt: UnixSeconds.nullable(),
  place: Label(512).nullable(),
  canceled: z.boolean(),
})

/** Structured content for the message types that have more than text. */
export const MessageDetails = z.discriminatedUnion('kind', [
  PollDetails,
  LocationDetails,
  ContactsDetails,
  EventDetails,
])
export type MessageDetails = z.infer<typeof MessageDetails>

const DETAILS_TYPE: Record<MessageDetails['kind'], MessageType> = {
  poll: 'poll',
  location: 'location',
  contacts: 'contact',
  event: 'event',
}

export const MessageEvent = z
  .strictObject({
    kind: z.literal('message'),
    chatId: EntityId,
    messageId: EntityId,
    /** The sender's JID, or `"me"` exactly when `fromMe` is true. */
    senderId: EntityId,
    fromMe: z.boolean(),
    sentAt: UnixSeconds,
    type: MessageType,
    /** Caption or readable text; for polls the question and options, so they stay searchable. */
    text: MessageText.nullable(),
    quotedMessageId: EntityId.nullable(),
    /** WhatsApp push name; only fills in a contact name when none is stored. */
    senderName: z.string().min(1).max(256).nullable(),
    /** Declared metadata of the message's file; the file itself is uploaded separately. */
    media: MediaInfo.nullable(),
    details: MessageDetails.nullable(),
  })
  .superRefine((event, ctx) => {
    if (event.fromMe !== (event.senderId === 'me')) {
      ctx.addIssue({
        code: 'custom',
        message: 'senderId must be "me" exactly when fromMe is true',
        path: ['senderId'],
      })
    }
    if (event.details && DETAILS_TYPE[event.details.kind] !== event.type) {
      ctx.addIssue({ code: 'custom', message: 'details do not match type', path: ['details'] })
    }
    if (!event.media) return
    const kind = MediaKind.safeParse(event.type)
    if (!kind.success) {
      ctx.addIssue({ code: 'custom', message: 'media on a non-media type', path: ['media'] })
      return
    }
    const allowed = MEDIA_FIELDS[kind.data]
    const { fileName, width, height, durationSeconds, voiceNote, thumbnail } = event.media
    const misplaced = [
      !allowed.fileName && fileName !== null,
      !allowed.dimensions && (width !== null || height !== null),
      !allowed.durationSeconds && durationSeconds !== null,
      allowed.voiceNote !== (voiceNote !== null),
      !allowed.thumbnail && thumbnail !== null,
    ]
    if (misplaced.some(Boolean)) {
      ctx.addIssue({ code: 'custom', message: `fields do not fit ${kind.data}`, path: ['media'] })
    }
  })

export const MessageEditEvent = z.strictObject({
  kind: z.literal('messageEdit'),
  chatId: EntityId,
  messageId: EntityId,
  text: MessageText,
  editedAt: UnixSeconds,
})

export const MessageDeleteEvent = z.strictObject({
  kind: z.literal('messageDelete'),
  /**
   * Null only where message ids are unique per account (Telegram's `user:` and `group:` chats),
   * so the message id alone finds the message; Telegram reports those deletes without a chat.
   */
  chatId: EntityId.nullable(),
  messageId: EntityId,
  deletedAt: UnixSeconds,
})

export const ReactionEvent = z.strictObject({
  kind: z.literal('reaction'),
  chatId: EntityId,
  messageId: EntityId,
  reactorId: EntityId,
  /** Empty string removes the reactor's reaction. */
  emoji: z.string().max(64),
})

/** A voter's whole current selection on a poll; the latest `votedAtMs` wins. */
export const PollVoteEvent = z.strictObject({
  kind: z.literal('pollVote'),
  chatId: EntityId,
  /** The poll's message id. */
  messageId: EntityId,
  /** The voter's JID, or `"me"`. */
  voterId: EntityId,
  /** Indexes into the poll's options; empty means the vote was removed. */
  selectedOptions: z
    .array(
      z
        .number()
        .int()
        .min(0)
        .max(MAX_POLL_OPTIONS - 1),
    )
    .max(MAX_POLL_OPTIONS),
  /** Milliseconds: voters often change their mind within the same second. */
  votedAtMs: z.number().int().positive(),
})

export const ContactEvent = z.strictObject({
  kind: z.literal('contact'),
  jid: EntityId,
  name: z.string().min(1).max(256).nullable(),
  /** E.164; null keeps whatever phone is already stored. */
  phone: z
    .string()
    .regex(/^\+\d{5,20}$/)
    .nullable(),
  isGroup: z.boolean(),
})

export const IngestEvent = z.discriminatedUnion('kind', [
  MessageEvent,
  MessageEditEvent,
  MessageDeleteEvent,
  ReactionEvent,
  PollVoteEvent,
  ContactEvent,
])
/** What a collector sends: fields added later (with defaults) may be left out. */
export type IngestEvent = z.input<typeof IngestEvent>

export const MAX_INGEST_EVENTS = 500

export const IngestRequest = z.strictObject({
  accountId: AccountId,
  events: z.array(IngestEvent).min(1).max(MAX_INGEST_EVENTS),
})
export type IngestRequest = z.input<typeof IngestRequest>
