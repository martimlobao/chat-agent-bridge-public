import { backoffMs, describeError, type Logger, sleep } from '@bridge/collector-core'
import { z } from 'zod'
import { type ChatRef, chatIdOf, parseChatId } from './ids'
import { rpcError } from './link'
import { readJson, writeFileAtomic } from './store'

/** Messages per `messages.getHistory` call: Telegram's maximum. */
export const HISTORY_PAGE = 100
/** At most one history call per second per account, so the import never trips flood limits. */
export const HISTORY_INTERVAL_MS = 1_000
/** Large public supergroups are only imported this far back. */
export const LARGE_GROUP_HISTORY_SECONDS = 30 * 24 * 60 * 60
export const LARGE_GROUP_MEMBERS = 1000
/**
 * How often every dialog is checked for messages past its cursor while connected: GramJS does not
 * recover update gaps, so this is the backstop for anything its update stream dropped.
 */
export const SWEEP_EVERY_MS = 10 * 60_000
/** The longest a failing chat waits before its next try. */
const RETRY_CAP_MS = 30 * 60_000

/** Errors that mean the account can no longer read a chat: it is parked, not retried. */
const LOST_ACCESS_ERRORS = new Set([
  'CHANNEL_PRIVATE',
  'CHANNEL_INVALID',
  'CHANNEL_PUBLIC_GROUP_NA',
  'CHAT_FORBIDDEN',
  'CHAT_ID_INVALID',
  'PEER_ID_INVALID',
  'USER_BANNED_IN_CHANNEL',
])

const MessageId = z.number().int().nonnegative()

const ChatCursor = z.strictObject({
  /** Every message up to this id has reached the outbox; a reconnect catches up from here. */
  newestId: MessageId,
  /** The oldest message imported so far; null before the first page. */
  oldestId: MessageId.nullable(),
  /** Older messages are not imported (unix seconds); null imports everything. */
  since: z.number().int().positive().nullable(),
  done: z.boolean(),
  /** The account lost access (left, banned, made private): skipped until a message shows up. */
  parked: z.boolean(),
})
export type ChatCursor = z.infer<typeof ChatCursor>

const CursorFile = z.record(z.string(), ChatCursor)

/** A dialog as listed by `messages.getDialogs`, reduced to what history needs. */
export type DialogInfo = {
  chat: ChatRef
  /** The id of the newest message in it (0 when empty). */
  topMessage: number
  /** Supergroups: whether it has a public username, and its member count when listed. */
  public: boolean
  members: number | null
}

export type PageMessage = { id: number; date: number }

/**
 * Where the backfill stands after a page (newest first, below `oldestId`). It is done once a page
 * comes back empty or reaches back past `since`; messages older than `since` are left out.
 */
export function afterBackfillPage<M extends PageMessage>(
  cursor: ChatCursor,
  page: M[],
): { cursor: ChatCursor; keep: M[] } {
  const keep = page.filter((message) => cursor.since === null || message.date >= cursor.since)
  const oldest = page.reduce(
    (min, message) => Math.min(min, message.id),
    cursor.oldestId ?? Infinity,
  )
  const done = page.length === 0 || keep.length < page.length || oldest <= 1
  return {
    cursor: {
      ...cursor,
      oldestId: Number.isFinite(oldest) ? oldest : cursor.oldestId,
      newestId: Math.max(cursor.newestId, ...page.map((message) => message.id)),
      done,
    },
    keep,
  }
}

/** The id to catch up from (exclusive) when a dialog's newest message is past it; else null. */
export function catchUpFrom(cursor: ChatCursor | undefined, topMessage: number): number | null {
  if (!cursor) return null
  return topMessage > cursor.newestId ? cursor.newestId : null
}

/** Large public supergroups only keep a month; whether one is large may take a lookup. */
export function needsSizeLookup(dialog: DialogInfo) {
  return dialog.chat.kind === 'supergroup' && !dialog.public && dialog.members === null
}

export function historySince(dialog: DialogInfo, members: number | null, nowSeconds: number) {
  const large =
    dialog.chat.kind === 'supergroup' &&
    (dialog.public || (members ?? dialog.members ?? 0) > LARGE_GROUP_MEMBERS)
  return large ? nowSeconds - LARGE_GROUP_HISTORY_SECONDS : null
}

/**
 * The per-chat import state of one account, in `history.json`. It only ever moves forward once
 * the messages it counts are in the outbox, so a restart resumes without losing any.
 */
export class HistoryCursors {
  /** Chats caught up since the current connection opened: only those follow live messages. */
  private readonly caughtUp = new Set<string>()
  /**
   * Bumped whenever catch-up has to start over (a disconnect, a gap). A catch-up that began
   * before cannot mark a chat caught up: it may have looked before the gap.
   */
  private epochValue = 0
  private lastBackfilled: string | null = null
  private closed = false

  private constructor(
    private readonly file: string,
    private readonly cursors: Record<string, ChatCursor>,
  ) {}

  static async open(file: string) {
    return new HistoryCursors(file, (await readJson(file, CursorFile)) ?? {})
  }

  get epoch() {
    return this.epochValue
  }

  get(chatId: string): ChatCursor | undefined {
    return this.cursors[chatId]
  }

  set(chatId: string, cursor: ChatCursor) {
    this.cursors[chatId] = cursor
  }

  /** Every chat waits for its catch-up again (a new connection, or Telegram dropped updates). */
  resetCatchUp() {
    this.caughtUp.clear()
    this.epochValue++
  }

  /** One chat waits for its catch-up again (Telegram dropped its updates). */
  resetChat(chatId: string) {
    this.caughtUp.delete(chatId)
    this.epochValue++
  }

  /** Marks a chat caught up, unless catch-up started over since `epoch`. */
  markCaughtUp(chatId: string, epoch: number) {
    if (epoch === this.epochValue) this.caughtUp.add(chatId)
  }

  isCaughtUp(chatId: string) {
    return this.caughtUp.has(chatId)
  }

  /**
   * A live message reached the outbox. Before its chat is caught up, earlier messages may still
   * be missing, so the cursor stays put (else a restart would skip them). Returns false when the
   * chat needs the dialog list first: it is new (how far back to import depends on what it is),
   * or it was parked and has come back.
   */
  noteLive(chatId: string, messageId: number): boolean {
    const cursor = this.cursors[chatId]
    if (!cursor) return false
    if (cursor.parked) {
      this.cursors[chatId] = { ...cursor, parked: false }
      return false
    }
    if (this.caughtUp.has(chatId)) cursor.newestId = Math.max(cursor.newestId, messageId)
    return true
  }

  park(chatId: string) {
    const cursor = this.cursors[chatId]
    if (cursor) this.cursors[chatId] = { ...cursor, parked: true }
    this.caughtUp.delete(chatId)
  }

  /**
   * The next chat to import a page of, taking turns so every chat's recent past comes first.
   * `ready` leaves out chats waiting to retry.
   */
  nextBackfill(ready: (chatId: string) => boolean = () => true): string | null {
    const pending = Object.keys(this.cursors).filter((chatId) => {
      const cursor = this.cursors[chatId]
      return cursor !== undefined && !cursor.done && !cursor.parked && ready(chatId)
    })
    if (pending.length === 0) return null
    const after = this.lastBackfilled === null ? -1 : pending.indexOf(this.lastBackfilled)
    const next = pending.find((chatId) => pending.indexOf(chatId) > after) ?? pending[0] ?? null
    this.lastBackfilled = next
    return next
  }

  async save() {
    // After `close` the account's directory may be gone; writing would bring it back.
    if (this.closed) return
    await writeFileAtomic(this.file, JSON.stringify(this.cursors))
  }

  /** Saves one last time and stops saving. */
  async close() {
    await this.save()
    this.closed = true
  }
}

/** What history needs from Telegram and the outbox; the session provides it. */
export type HistoryApi = {
  dialogs: () => Promise<DialogInfo[]>
  /**
   * `messages.getHistory`: newest first, below `offsetId` (0: from the top), above `minId`.
   * Throws when the chat cannot be addressed (yet).
   */
  history: (chat: ChatRef, offsetId: number, minId: number) => Promise<PageMessage[]>
  memberCount: (chat: ChatRef) => Promise<number | null>
  /** Resolves once the messages are durably in the outbox. */
  ingest: (lane: 'live' | 'history', chat: ChatRef, messages: PageMessage[]) => Promise<void>
  /** Resolves once everything ingested with `history` so far reached the Worker. */
  historyDelivered: () => Promise<void>
}

/** `FLOOD_WAIT_X`: how long Telegram asks to wait, if that is what failed. */
export function floodWaitSeconds(error: unknown): number | null {
  if (!(error instanceof Error)) return null
  const seconds = Reflect.get(error, 'seconds')
  return typeof seconds === 'number' && /FLOOD/.test(String(Reflect.get(error, 'errorMessage')))
    ? seconds
    : null
}

/**
 * Imports one account's history while it is connected: each dialog is caught up from its newest
 * known message on connect and every `SWEEP_EVERY_MS` (so neither downtime nor a dropped update
 * depends on Telegram's gap recovery), and all text history is backfilled, newest first, one
 * paced call at a time. Live events never wait for it: they go through the outbox's live lane.
 * A failing chat only holds up itself.
 */
export class HistorySync {
  private lastCallAt = 0
  /** Bumped on every connect and disconnect; a run for an older connection stops. */
  private generation = 0
  private sweepRequested = false
  private wake: (() => void) | null = null
  private readonly failures = new Map<string, { attempt: number; retryAt: number }>()

  constructor(
    private readonly cursors: HistoryCursors,
    private readonly api: HistoryApi,
    private readonly log: Logger,
    private readonly signal: AbortSignal,
    private readonly now: () => number = Date.now,
  ) {}

  /** The connection dropped: stop, and make every chat wait for catch-up again. */
  disconnected() {
    this.generation++
    this.cursors.resetCatchUp()
    this.wake?.()
  }

  /** Telegram dropped updates (one chat's, or all of them): catch up again soon. */
  resync(chatId: string | null) {
    if (chatId === null) this.cursors.resetCatchUp()
    else this.cursors.resetChat(chatId)
    this.requestSweep()
  }

  /** Lists the dialogs again soon, e.g. for a chat seen for the first time. */
  requestSweep() {
    this.sweepRequested = true
    this.wake?.()
  }

  /** Runs for as long as this connection lasts: sweeps, and backfill pages in between. */
  async run() {
    this.disconnected()
    const generation = this.generation
    const current = () => generation === this.generation && !this.signal.aborted
    let nextSweepAt = 0
    let sweepFailures = 0
    while (current()) {
      if (this.sweepRequested || this.now() >= nextSweepAt) {
        this.sweepRequested = false
        try {
          nextSweepAt = await this.sweep(current)
          sweepFailures = 0
        } catch (error) {
          if (!current()) return
          const delay = backoffMs(sweepFailures++, SWEEP_EVERY_MS)
          this.log.warn({ err: describeError(error), delayMs: delay }, 'listing dialogs failed')
          nextSweepAt = this.now() + delay
        }
        continue
      }
      const chatId = this.cursors.nextBackfill((id) => this.ready(id))
      if (chatId === null) {
        await this.idle(Math.min(nextSweepAt, ...this.retryTimes()) - this.now())
        continue
      }
      await this.forChat(chatId, () => this.backfillPage(chatId))
    }
  }

  private ready(chatId: string) {
    return (this.failures.get(chatId)?.retryAt ?? 0) <= this.now()
  }

  private retryTimes() {
    return [...this.failures.values()].map((failure) => failure.retryAt)
  }

  /** Waits up to `ms`, or until a sweep is requested or the run ends. */
  private async idle(ms: number) {
    if (ms <= 0) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.signal.removeEventListener('abort', done)
        this.wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.signal.addEventListener('abort', done, { once: true })
      this.wake = done
    })
  }

  /**
   * Catches up every dialog with messages past its cursor (or not caught up on this connection)
   * and starts tracking new ones. Returns when the next sweep is due.
   */
  private async sweep(current: () => boolean): Promise<number> {
    const epoch = this.cursors.epoch
    const dialogs = await this.call(() => this.api.dialogs())
    const nowSeconds = Math.floor(this.now() / 1000)
    let next = this.now() + SWEEP_EVERY_MS
    for (const dialog of dialogs) {
      if (!current()) break
      const chatId = chatIdOf(dialog.chat)
      const cursor = this.cursors.get(chatId)
      if (cursor?.parked) continue
      if (cursor && this.cursors.isCaughtUp(chatId) && dialog.topMessage <= cursor.newestId) {
        continue
      }
      const ok = await this.forChat(chatId, async () => {
        if (!cursor) {
          const members = needsSizeLookup(dialog)
            ? await this.call(() => this.api.memberCount(dialog.chat))
            : null
          this.cursors.set(chatId, {
            newestId: dialog.topMessage,
            oldestId: null,
            since: historySince(dialog, members, nowSeconds),
            done: dialog.topMessage === 0,
            parked: false,
          })
          return
        }
        const from = catchUpFrom(cursor, dialog.topMessage)
        if (from !== null) await this.catchUpChat(dialog.chat, from)
        const latest = this.cursors.get(chatId) ?? cursor
        this.cursors.set(chatId, {
          ...latest,
          newestId: Math.max(latest.newestId, dialog.topMessage),
        })
      })
      if (ok) this.cursors.markCaughtUp(chatId, epoch)
      // A chat whose catch-up failed is retried by an earlier sweep.
      else next = Math.min(next, this.failures.get(chatId)?.retryAt ?? next)
    }
    await this.cursors.save()
    return next
  }

  /** Every message above `minId`, newest page first, into the live lane. */
  private async catchUpChat(chat: ChatRef, minId: number) {
    let offsetId = 0
    for (;;) {
      const page = await this.call(() => this.api.history(chat, offsetId, minId))
      const fresh = page.filter((message) => message.id > minId)
      if (fresh.length === 0) return
      await this.api.ingest('live', chat, fresh)
      offsetId = Math.min(...fresh.map((message) => message.id))
      if (offsetId <= minId + 1) return
    }
  }

  private async backfillPage(chatId: string) {
    const cursor = this.cursors.get(chatId)
    const chat = parseChatId(chatId)
    if (!cursor || !chat) return
    // One page in flight at a time keeps the Worker's database load flat.
    await this.api.historyDelivered()
    const page = await this.call(() => this.api.history(chat, cursor.oldestId ?? 0, 0))
    const { cursor: next, keep } = afterBackfillPage(cursor, page)
    if (keep.length > 0) await this.api.ingest('history', chat, keep)
    // A live message may have moved the cursor on meanwhile.
    const latest = this.cursors.get(chatId)?.newestId ?? 0
    this.cursors.set(chatId, { ...next, newestId: Math.max(next.newestId, latest) })
    await this.cursors.save()
  }

  /**
   * Runs one chat's work. A failure only affects that chat: lost access parks it, anything else
   * is retried later with backoff. False when it failed.
   */
  private async forChat(chatId: string, work: () => Promise<void>): Promise<boolean> {
    try {
      await work()
      this.failures.delete(chatId)
      return true
    } catch (error) {
      if (this.signal.aborted) return false
      const name = rpcError(error)
      if (name !== null && LOST_ACCESS_ERRORS.has(name)) {
        this.log.info({ chatId, error: name }, 'no access to chat; parked')
        this.cursors.park(chatId)
        this.failures.delete(chatId)
        return false
      }
      const attempt = this.failures.get(chatId)?.attempt ?? 0
      const delay = backoffMs(attempt, RETRY_CAP_MS)
      this.failures.set(chatId, { attempt: attempt + 1, retryAt: this.now() + delay })
      this.log.warn({ chatId, err: describeError(error), delayMs: delay }, 'chat import failed')
      return false
    }
  }

  /** One Telegram call, paced, sleeping through any flood wait it is answered with. */
  private async call<T>(request: () => Promise<T>): Promise<T> {
    for (;;) {
      const wait = this.lastCallAt + HISTORY_INTERVAL_MS - this.now()
      if (wait > 0) await sleep(wait, this.signal)
      if (this.signal.aborted) throw new Error('stopped')
      this.lastCallAt = this.now()
      try {
        return await request()
      } catch (error) {
        const seconds = floodWaitSeconds(error)
        if (seconds === null) throw error
        this.log.info({ seconds }, 'Telegram asked to slow down')
        await sleep(seconds * 1000, this.signal)
      }
    }
  }
}
