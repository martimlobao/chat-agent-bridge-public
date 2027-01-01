import type { CacheStore, SocketConfig } from '@whiskeysockets/baileys'

/**
 * Things that make the owner's phone do work for this linked device; iOS shows "Finished syncing
 * with WhatsApp on …" each time it is woken for one. `historyChunk` is pushed by the phone rather
 * than asked for, and is counted to tell an initial sync apart from requests. `messageSent`: every
 * message sent from here is also delivered to the owner's own devices.
 */
export type PhoneRequest =
  | 'mediaReupload'
  | 'retryReceipt'
  | 'placeholderResendBlocked'
  | 'historyChunk'
  | 'messageSent'

/** Counts per kind; `take` hands over what was counted since the last call. */
export class PhoneRequests {
  private counts: Partial<Record<PhoneRequest, number>> = {}

  readonly count = (kind: PhoneRequest) => {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1
  }

  take(): Partial<Record<PhoneRequest, number>> | null {
    const counts = this.counts
    this.counts = {}
    return Object.keys(counts).length > 0 ? counts : null
  }
}

/** Baileys log messages (matched exactly) that mark a request it made of a phone. */
const BAILEYS_MESSAGES = new Map<string, PhoneRequest>([
  ['sent retry receipt', 'retryReceipt'],
  // Logged instead of a placeholder resend, because `noPlaceholderResends` claims one is pending.
  ['already requested resend', 'placeholderResendBlocked'],
])

type BaileysLogger = SocketConfig['logger']

/**
 * A logger for Baileys that drops everything (its logs can include message payloads) except a
 * count of the allowlisted messages; their fields are never read.
 */
export function countingLogger(count: (kind: PhoneRequest) => void): BaileysLogger {
  const log = (_fields: unknown, message?: string) => {
    const kind = message === undefined ? undefined : BAILEYS_MESSAGES.get(message)
    if (kind) count(kind)
  }
  const logger: BaileysLogger = {
    // Baileys only compares this with 'trace' and 'debug', to decide whether to build costly logs.
    level: 'info',
    child: () => logger,
    trace: log,
    debug: log,
    info: log,
    warn: log,
    error: log,
  }
  return logger
}

/**
 * For every message it cannot decrypt, Baileys asks the phone to resend it with a high-priority
 * push, unless this cache says a request is already pending. There is no option to turn that off,
 * so this cache always says so. Such a message then stays undecryptable unless its sender's own
 * retry succeeds.
 */
export const noPlaceholderResends: CacheStore = {
  get: <T>() => true as T,
  set: () => undefined,
  del: () => undefined,
  flushAll: () => undefined,
}
