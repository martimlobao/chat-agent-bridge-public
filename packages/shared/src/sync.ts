import { z } from 'zod'
import { MAX_ON_DEMAND_BYTES } from './media'
import { AccountId, EntityId, PairingPhone, UnixSeconds } from './primitives'

/**
 * The collector must sync more often than this or every account reads as
 * `collector_offline`.
 */
export const COLLECTOR_OFFLINE_AFTER_SECONDS = 60

/** How long a pairing request stays open without the account connecting. */
export const PAIRING_WINDOW_SECONDS = 5 * 60

export const SessionState = z.enum(['idle', 'pairing', 'connecting', 'connected'])
export type SessionState = z.infer<typeof SessionState>

/**
 * What the collector waits for the user to type into the web app while linking (Telegram: the
 * login code it sent, or the account's two-step verification password). `rejected` means the
 * previous answer was wrong.
 */
export const LinkPrompt = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('code'), rejected: z.boolean() }),
  z.strictObject({
    kind: z.literal('password'),
    /** The hint the user set with the password. */
    hint: z.string().min(1).max(256).nullable(),
    rejected: z.boolean(),
  }),
])
export type LinkPrompt = z.infer<typeof LinkPrompt>

export const CollectorSession = z.strictObject({
  accountId: AccountId,
  state: SessionState,
  /** Raw QR payload (WhatsApp's, or Telegram's `tg://login?token=…`); the web app renders it. */
  qr: z.string().min(1).max(4096).nullable(),
  /** WhatsApp's code to type into the phone, e.g. `ABCD1234`. */
  pairingCode: z
    .string()
    .regex(/^[A-Z0-9]{8}$/)
    .nullable(),
  /** Null while there is nothing to type, including while an answer is being checked. */
  prompt: LinkPrompt.nullable(),
})
export type CollectorSession = z.infer<typeof CollectorSession>

/**
 * An outgoing message older than this is never sent: the Worker fails it as expired and the
 * collector refuses it, so an outage can never deliver a stale message much later.
 */
export const OUTGOING_MAX_AGE_SECONDS = 2 * 60

/** At most this many outgoing messages per account in one sync response, oldest first. */
export const MAX_OUTGOING_PER_SYNC = 10

/** E.164: `+` and the full international number. */
export const E164Phone = z.string().regex(/^\+[1-9]\d{6,14}$/)

export const OutgoingText = z.string().min(1).max(4096)

export const OutgoingMessage = z.strictObject({
  /**
   * Chosen by the Worker so a retry can never send a second message. WhatsApp sends with it as
   * the message's id; Telegram only dedupes on it (MTProto `random_id`) and picks its own id.
   */
  messageId: EntityId,
  /** A chat in the archive, or a phone number to look up on the platform first. */
  to: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('chat'), chatId: EntityId }),
    z.strictObject({ kind: z.literal('phone'), phone: E164Phone }),
  ]),
  text: OutgoingText,
  /** What a reply needs to quote; the collector keeps no messages of its own. */
  quoted: z
    .strictObject({
      messageId: EntityId,
      fromMe: z.boolean(),
      /** The quoted message's sender in a group; null in a direct chat. */
      participant: EntityId.nullable(),
      text: z.string(),
    })
    .nullable(),
  createdAt: UnixSeconds,
})
export type OutgoingMessage = z.infer<typeof OutgoingMessage>

export const OutgoingOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('sent'),
    accountId: AccountId,
    messageId: EntityId,
    /** The id the platform gave the sent message; equal to `messageId` on WhatsApp. */
    sentMessageId: EntityId,
    /** The chat it was delivered to; for a phone number, the chat it resolved to. */
    chatId: EntityId,
    sentAt: UnixSeconds,
  }),
  z.strictObject({
    status: z.literal('failed'),
    accountId: AccountId,
    messageId: EntityId,
    reason: z.string().min(1).max(200),
  }),
])
export type OutgoingOutcome = z.infer<typeof OutgoingOutcome>

/**
 * A media request with no word from the collector for this long is dropped (and reads as failed),
 * so a collector outage never ends in a burst of stale downloads. Progress reports keep a running
 * download fresh, however long it takes.
 */
export const MEDIA_REQUEST_MAX_AGE_SECONDS = 5 * 60

/** At most this many media requests per account in one sync response, oldest first. */
export const MAX_MEDIA_REQUESTS_PER_SYNC = 2

/**
 * A file to fetch from the platform and upload (on-demand platforms only). `requestedAt`
 * identifies the request: asking again after a failure starts a new one with a new value.
 */
export const MediaRequest = z.strictObject({
  chatId: EntityId,
  messageId: EntityId,
  requestedAt: UnixSeconds,
})
export type MediaRequest = z.infer<typeof MediaRequest>

const ByteCount = z.number().int().nonnegative().max(MAX_ON_DEMAND_BYTES)

/**
 * Why fetching a file failed. `timed_out` is the Worker's own: no word from the collector for
 * `MEDIA_REQUEST_MAX_AGE_SECONDS`.
 */
export const MediaFailure = z.enum([
  'timed_out',
  'not_found',
  'too_large',
  'download_failed',
  'upload_failed',
])
export type MediaFailure = z.infer<typeof MediaFailure>

/**
 * How a listed media request is going. A finished one needs no report: its upload completes it.
 * Reports for a request that is gone or was replaced (a different `requestedAt`) are ignored.
 */
export const MediaReport = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('downloading'),
    accountId: AccountId,
    chatId: EntityId,
    messageId: EntityId,
    requestedAt: UnixSeconds,
    receivedBytes: ByteCount,
    totalBytes: ByteCount.nullable(),
  }),
  z.strictObject({
    status: z.literal('failed'),
    accountId: AccountId,
    chatId: EntityId,
    messageId: EntityId,
    requestedAt: UnixSeconds,
    reason: MediaFailure.exclude(['timed_out']),
  }),
])
export type MediaReport = z.infer<typeof MediaReport>

/** The collector's report for every account it holds a session or socket for. */
export const SyncRequest = z.strictObject({
  sessions: z
    .array(CollectorSession)
    .max(1000)
    .refine((sessions) => new Set(sessions.map((s) => s.accountId)).size === sessions.length, {
      message: 'duplicate accountId',
    }),
  /** What became of outgoing messages since the last sync that got an answer. */
  outcomes: z.array(OutgoingOutcome).max(1000),
  /**
   * The latest state of each media request it is working on. Defaults to empty, so collectors
   * for eager platforms, which never get requests, can leave it out.
   */
  mediaReports: z.array(MediaReport).max(1000).default([]),
})
/** What a collector sends: fields added later may be left out. */
export type SyncRequest = z.input<typeof SyncRequest>

/** Telegram's login code, as the user read it from their Telegram app. */
export const LoginCode = z.string().regex(/^\d{4,8}$/)

/** Telegram's two-step verification ("cloud") password. */
export const CloudPassword = z.string().min(1).max(256)

/** The user's answer to a `LinkPrompt`. */
export const LinkAnswer = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('code'), code: LoginCode }),
  z.strictObject({ kind: z.literal('password'), password: CloudPassword }),
])
export type LinkAnswer = z.infer<typeof LinkAnswer>

/**
 * `requestedAt` identifies the request: when it changes the collector starts
 * over, so a code or QR from an earlier request is never shown for a new one.
 */
export const PairingRequest = z.strictObject({
  /** Set → link with this number (a pairing code, or a Telegram login code); null → QR. */
  phone: PairingPhone.nullable(),
  requestedAt: UnixSeconds,
})
export type PairingRequest = z.infer<typeof PairingRequest>

/**
 * Desired state for every account. Level-triggered: the collector converges
 * on this each sync, so there is nothing to acknowledge or get stuck.
 */
export const DesiredAccount = z.strictObject({
  accountId: AccountId,
  wantLinked: z.boolean(),
  /** Non-null only while a pairing window is open. */
  pairing: PairingRequest.nullable(),
  /**
   * What the user typed for the collector's prompt; only while pairing. The one exception to
   * level triggering: the Worker forgets it once a response carries it, so it is listed exactly
   * once. If that response is lost, the collector asks again. It is not tied to a request: the
   * collector drops it unless it has an open prompt of the same kind and `pairing.requestedAt`
   * did not change in this response, so a stale code never spends a login attempt.
   */
  answer: LinkAnswer.nullable(),
  /** Messages to send now; listed only while the account wants to be linked. */
  outgoing: z.array(OutgoingMessage).max(MAX_OUTGOING_PER_SYNC),
  /**
   * Files to fetch and upload now; listed only while the account wants to be linked. A request
   * missing from a later response was dropped (expired, or the message was deleted): the
   * collector stops working on it. Present exactly on on-demand platforms: eager ones leave the
   * key out, so their collectors' strict parse, which predates it, keeps working.
   */
  mediaRequests: z.array(MediaRequest).max(MAX_MEDIA_REQUESTS_PER_SYNC).optional(),
})
export type DesiredAccount = z.infer<typeof DesiredAccount>

export const SyncResponse = z.strictObject({
  accounts: z.array(DesiredAccount),
})
export type SyncResponse = z.infer<typeof SyncResponse>
