import {
  backoffMs,
  describeError,
  type Lane,
  type Logger,
  type Outbox,
  type Runtime,
  type SendMessage,
  type SendResult,
  sleep,
} from '@bridge/collector-core'
import {
  type AccountId,
  type CollectorSession,
  IngestEvent,
  type LinkAnswer,
  type LinkPrompt,
  type MediaRequest,
  type OutgoingMessage,
  type PairingRequest,
} from '@bridge/shared'
import bigInt from 'big-integer'
import { Api, TelegramClient } from 'telegram'
import { Raw } from 'telegram/events/index.js'
import { Logger as GramLogger, LogLevel } from 'telegram/extensions/Logger.js'
import { UpdateConnectionState } from 'telegram/network/index.js'
import { computeCheck } from 'telegram/Password.js'
import {
  type DialogInfo,
  HISTORY_PAGE,
  type HistoryCursors,
  HistorySync,
  type PageMessage,
} from './history'
import { type ChatRef, chatIdOf, chatOfPeer, type Peers, parseChatId, parseMessageId } from './ids'
import { LOGGED_OUT_ERRORS, loginTokenUrl, qrRefreshDelayMs, rpcError } from './link'
import { MediaError, type OpenFile } from './media'
import {
  contactEvents,
  deleteEvents,
  editEvent,
  largestPhotoSize,
  listedVotes,
  messageChat,
  normalizeMessage,
  ownVote,
  pollOptions,
  reactionUpdate,
} from './normalize'
import type { PollStore } from './polls'
import type { AccountStore } from './store'

const LOGOUT_TIMEOUT_MS = 10_000
/** Telegram may show an account online while a client is active; keep saying it is not. */
const OFFLINE_EVERY_MS = 60_000
/** GramJS reconnects on its own; past this long without a connection, start over. */
const STUCK_AFTER_MS = 90_000
const WATCHDOG_MS = 15_000
/** Backoff only resets once a connection held this long. */
const STABLE_CONNECTION_MS = 60_000
const DOWNLOAD_REQUEST_BYTES = 512 * 1024
const POLL_VOTES_PAGE = 50
const POLL_VOTES_INTERVAL_MS = 1_000
/** Messages whose reactors are remembered, so a removed reaction can be cleared. */
const REACTION_MEMORY = 5_000
/** Contacts whose last queued value is remembered, so an unchanged one is not sent again. */
const CONTACT_MEMORY = 10_000
/** A login code that could not be requested is tried this many times before giving up. */
const SEND_CODE_ATTEMPTS = 3
/** Answers to `auth.sendCode` that no retry can change: this login attempt is over. */
const SEND_CODE_FINAL_ERRORS = new Set([
  'PHONE_NUMBER_INVALID',
  'PHONE_NUMBER_BANNED',
  'PHONE_NUMBER_FLOOD',
  'PHONE_NUMBER_UNOCCUPIED',
  'PHONE_PASSWORD_FLOOD',
  'API_ID_INVALID',
  'API_ID_PUBLISHED_FLOOD',
])

export type SessionDeps = {
  accountId: AccountId
  apiId: number
  apiHash: string
  store: AccountStore
  outbox: Outbox
  polls: PollStore
  cursors: HistoryCursors
  log: Logger
  /** Telegram ended the authorization. The owner must delete the account's data. */
  onLoggedOut: (session: AccountSession) => void
}

type LinkStep =
  | { kind: 'starting' }
  | { kind: 'qr'; url: string | null }
  | { kind: 'code'; phoneCodeHash: string; rejected: boolean }
  | { kind: 'password'; hint: string | null; rejected: boolean }
  /** An answer is being checked: nothing to show. */
  | { kind: 'waiting' }
  /**
   * The attempt cannot go on (no account for the number, a refused number…). It is reported as
   * idle until the user asks again, which starts a new attempt.
   */
  | { kind: 'ended' }

/**
 * One account's Telegram client: a linked session, or a login in progress that becomes one when
 * it completes. It never marks anything read, keeps the account offline, and only sends what the
 * Worker asks for.
 */
export class AccountSession {
  private client: TelegramClient | null = null
  private stopped = false
  private attempt = 0
  private open = false
  private openedAt: number | null = null
  private disconnectedAt: number | null = null
  private selfId: string | null = null
  private step: LinkStep = { kind: 'starting' }
  private qrTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private readonly timers: NodeJS.Timeout[] = []
  private events: Promise<void> = Promise.resolve()
  private readonly abort = new AbortController()
  private readonly history: HistorySync
  private readonly reactors = new Map<string, Set<string>>()
  private readonly contacts = new Map<string, string>()
  private readonly pendingVotes = new Set<string>()
  private votesRunning = false
  private readonly log: Logger

  constructor(
    private readonly deps: SessionDeps,
    /** The request this login is for; null for an already linked session. */
    private readonly pairing: PairingRequest | null,
  ) {
    this.log = deps.log.child({ accountId: deps.accountId })
    this.history = new HistorySync(deps.cursors, this.historyApi(), this.log, this.abort.signal)
    deps.store.onEntities = (entities) => {
      const events = contactEvents(entities).filter((event) => this.isNewContact(event))
      if (events.length === 0) return
      this.enqueue(async () => {
        await this.append('live', events)
        for (const event of events) this.rememberContact(event)
      })
    }
  }

  get hasCredentials() {
    return this.deps.store.linked
  }

  get runtime(): Runtime {
    return this.pairing && !this.hasCredentials
      ? { kind: 'pairing', request: this.pairing }
      : { kind: 'session' }
  }

  /** The prompt the web app shows, if the login waits for one. */
  get prompt(): LinkPrompt | null {
    if (this.hasCredentials) return null
    const { step } = this
    if (step.kind === 'code') return { kind: 'code', rejected: step.rejected }
    if (step.kind === 'password') {
      return { kind: 'password', hint: step.hint, rejected: step.rejected }
    }
    return null
  }

  report(): CollectorSession {
    const { accountId } = this.deps
    const base = { accountId, qr: null, pairingCode: null, prompt: null }
    if (this.hasCredentials) return { ...base, state: this.open ? 'connected' : 'connecting' }
    if (this.step.kind === 'ended') return { ...base, state: 'idle' }
    const qr = this.step.kind === 'qr' ? this.step.url : null
    return { ...base, state: 'pairing', qr, prompt: this.prompt }
  }

  start() {
    this.timers.push(
      setInterval(() => void this.stayOffline(), OFFLINE_EVERY_MS).unref(),
      setInterval(() => this.watchdog(), WATCHDOG_MS).unref(),
    )
    void this.connect()
  }

  /** Closes the client. With `logout`, first ends the authorization on Telegram's side. */
  async stop(logout: boolean) {
    this.stopped = true
    this.abort.abort()
    for (const timer of this.timers) clearInterval(timer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.qrTimer) clearTimeout(this.qrTimer)
    const client = this.client
    this.client = null
    this.open = false
    if (client && logout && this.hasCredentials) {
      const timeout = new Promise((resolve) => setTimeout(resolve, LOGOUT_TIMEOUT_MS).unref())
      await Promise.race([client.invoke(new Api.auth.LogOut()), timeout]).catch((error: unknown) =>
        this.log.warn({ err: describeError(error) }, 'Telegram logout failed; deleting locally'),
      )
    }
    await client?.destroy().catch(() => undefined)
    await this.deps.cursors.close().catch(() => undefined)
    await this.deps.store.closeStore()
  }

  /** Resolves when every event received so far has been written to the outbox. */
  drained() {
    return this.events
  }

  /** The user's answer to the open prompt; see `usableAnswer` for which ones get here. */
  answer(answer: LinkAnswer) {
    const client = this.client
    const step = this.step
    if (!client) return
    this.step = { kind: 'waiting' }
    if (answer.kind === 'code' && step.kind === 'code') {
      void this.checkCode(client, step.phoneCodeHash, answer.code)
    } else if (answer.kind === 'password' && step.kind === 'password') {
      void this.checkPassword(client, answer.password)
    } else {
      this.step = step
    }
  }

  // --- Connection ----------------------------------------------------------------------------

  private async connect() {
    this.reconnectTimer = null
    if (this.stopped) return
    const { store, apiId, apiHash } = this.deps
    const client = new TelegramClient(store, apiId, apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      // GramJS logs can include payloads; this collector logs on its own.
      baseLogger: new GramLogger(LogLevel.NONE),
      deviceModel: 'TG Bridge',
      systemVersion: 'Linux',
      appVersion: '1.0',
    })
    this.client = client
    client.addEventHandler((update: unknown) => this.onUpdate(client, update), new Raw({}))
    try {
      await client.connect()
      if (this.client !== client) return
      await store.flush()
      if (this.hasCredentials) await this.opened(client)
      else await this.startLogin(client)
    } catch (error) {
      if (this.client !== client) return
      if (this.isLoggedOut(error)) return
      this.log.warn({ err: describeError(error) }, 'Telegram connect failed')
      await this.restart(client)
    }
  }

  /** Drops the client and connects a new one after a backoff. */
  private async restart(client: TelegramClient) {
    if (this.client !== client || this.stopped) return
    this.client = null
    this.open = false
    this.disconnectedAt = null
    this.history.disconnected()
    if (this.openedAt !== null && Date.now() - this.openedAt >= STABLE_CONNECTION_MS) {
      this.attempt = 0
    }
    this.openedAt = null
    await client.destroy().catch(() => undefined)
    const delay = backoffMs(this.attempt++)
    this.log.info({ delayMs: delay }, 'reconnecting to Telegram')
    this.reconnectTimer = setTimeout(() => void this.connect(), delay)
  }

  private watchdog() {
    const client = this.client
    if (!client || this.disconnectedAt === null) return
    if (Date.now() - this.disconnectedAt > STUCK_AFTER_MS) void this.restart(client)
  }

  /** A linked client (re)connected: check it is still authorized, go offline, catch up. */
  private async opened(client: TelegramClient) {
    try {
      // Also tells Telegram to start sending updates.
      await client.invoke(new Api.updates.GetState())
      const me = await client.getMe(false)
      if (this.client !== client) return
      this.selfId = me.id.toString()
      this.open = true
      this.openedAt = Date.now()
      this.disconnectedAt = null
      this.log.info('Telegram connected')
      await this.stayOffline()
      void this.history.run()
    } catch (error) {
      if (this.isLoggedOut(error) || this.client !== client) return
      this.log.warn({ err: describeError(error) }, 'Telegram session check failed')
      await this.restart(client)
    }
  }

  private async stayOffline() {
    const client = this.client
    if (!client || !this.open) return
    await client
      .invoke(new Api.account.UpdateStatus({ offline: true }))
      .catch((error: unknown) => this.log.debug({ err: describeError(error) }, 'offline failed'))
  }

  /** True (and handled) when the error means Telegram ended this authorization. */
  private isLoggedOut(error: unknown) {
    const name = rpcError(error)
    if (!this.hasCredentials || name === null || !LOGGED_OUT_ERRORS.has(name)) return false
    if (!this.stopped) {
      this.log.warn({ error: name }, 'Telegram ended this session')
      this.stopped = true
      this.deps.onLoggedOut(this)
    }
    return true
  }

  // --- Login ---------------------------------------------------------------------------------

  private async startLogin(client: TelegramClient) {
    const phone = this.pairing?.phone
    if (!phone) {
      this.step = { kind: 'qr', url: null }
      await this.refreshQr(client)
      return
    }
    for (let attempt = 1; ; attempt++) {
      try {
        // GramJS follows PHONE_MIGRATE to the account's data center on its own.
        const sent = await client.sendCode(
          { apiId: this.deps.apiId, apiHash: this.deps.apiHash },
          phone,
        )
        if (this.client === client) {
          this.step = { kind: 'code', phoneCodeHash: sent.phoneCodeHash, rejected: false }
        }
        return
      } catch (error) {
        const name = rpcError(error)
        const reason = name ?? describeError(error).message
        if ((name !== null && SEND_CODE_FINAL_ERRORS.has(name)) || attempt >= SEND_CODE_ATTEMPTS) {
          await this.endLogin(client, `login code not sent: ${reason}`)
          return
        }
        this.log.warn({ error: reason, attempt }, 'login code not sent; retrying')
        await sleep(backoffMs(attempt), this.abort.signal)
        if (this.client !== client) return
      }
    }
  }

  /** This attempt cannot go on; a new request from the user starts another. */
  private async endLogin(client: TelegramClient, reason: string) {
    if (this.client !== client) return
    this.log.warn({ reason }, 'login attempt ended')
    if (this.qrTimer) clearTimeout(this.qrTimer)
    this.step = { kind: 'ended' }
    this.client = null
    await client.destroy().catch(() => undefined)
  }

  /**
   * `auth.exportLoginToken` shows a fresh QR until it is scanned; once it is, Telegram sends
   * `updateLoginToken` and the same call returns the authorization (or where to import it).
   */
  private async refreshQr(client: TelegramClient) {
    if (this.qrTimer) clearTimeout(this.qrTimer)
    this.qrTimer = null
    if (this.client !== client || this.hasCredentials || this.step.kind !== 'qr') return
    try {
      const result = await client.invoke(
        new Api.auth.ExportLoginToken({
          apiId: this.deps.apiId,
          apiHash: this.deps.apiHash,
          exceptIds: [],
        }),
      )
      if (this.client !== client) return
      if (result instanceof Api.auth.LoginToken) {
        this.step = { kind: 'qr', url: loginTokenUrl(result.token) }
        this.qrTimer = setTimeout(
          () => void this.refreshQr(client),
          qrRefreshDelayMs(result.expires, Date.now()),
        )
        return
      }
      if (result instanceof Api.auth.LoginTokenMigrateTo) {
        await client._switchDC(result.dcId)
        const imported = await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }))
        if (imported instanceof Api.auth.LoginTokenSuccess) {
          await this.linked(client)
          return
        }
        // Not accepted after all: show a fresh QR to scan again.
        this.log.info({ result: imported.className }, 'QR login not imported; new QR')
        this.step = { kind: 'qr', url: null }
        this.qrTimer = setTimeout(() => void this.refreshQr(client), 1_000)
        return
      }
      await this.linked(client)
    } catch (error) {
      if (rpcError(error) === 'SESSION_PASSWORD_NEEDED') {
        await this.askPassword(client, false)
        return
      }
      this.log.warn({ error: rpcError(error) ?? describeError(error).message }, 'QR login failed')
      this.qrTimer = setTimeout(() => void this.refreshQr(client), 5_000)
    }
  }

  private async checkCode(client: TelegramClient, phoneCodeHash: string, code: string) {
    const phone = this.pairing?.phone
    if (!phone) return
    try {
      const result = await client.invoke(
        new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }),
      )
      // Linking never creates a Telegram account.
      if (result instanceof Api.auth.AuthorizationSignUpRequired) {
        await this.endLogin(client, 'no Telegram account uses this number')
        return
      }
      await this.linked(client)
    } catch (error) {
      const name = rpcError(error)
      if (name === 'SESSION_PASSWORD_NEEDED') return await this.askPassword(client, false)
      if (name === 'PHONE_CODE_EXPIRED') {
        await this.startLogin(client)
        if (this.step.kind === 'code') this.step.rejected = true
        return
      }
      this.log.info({ error: name ?? describeError(error).message }, 'login code refused')
      this.step = { kind: 'code', phoneCodeHash, rejected: true }
    }
  }

  private async askPassword(client: TelegramClient, rejected: boolean) {
    try {
      const password = await client.invoke(new Api.account.GetPassword())
      const hint = password.hint?.trim() ? password.hint.trim().slice(0, 256) : null
      if (this.client === client) this.step = { kind: 'password', hint, rejected }
    } catch (error) {
      await this.endLogin(client, `password settings unavailable: ${describeError(error).message}`)
    }
  }

  private async checkPassword(client: TelegramClient, password: string) {
    try {
      // SRP: the password itself never leaves this process.
      const settings = await client.invoke(new Api.account.GetPassword())
      const check = await computeCheck(settings, password)
      await client.invoke(new Api.auth.CheckPassword({ password: check }))
      await this.linked(client)
    } catch (error) {
      const name = rpcError(error)
      this.log.info({ error: name ?? describeError(error).message }, 'password refused')
      await this.askPassword(client, name === 'PASSWORD_HASH_INVALID')
    }
  }

  private async linked(client: TelegramClient) {
    if (this.client !== client) return
    if (this.qrTimer) clearTimeout(this.qrTimer)
    await this.deps.store.markLinked()
    this.step = { kind: 'waiting' }
    this.log.info('Telegram login complete')
    await this.opened(client)
  }

  // --- Updates -------------------------------------------------------------------------------

  private onUpdate(client: TelegramClient, update: unknown) {
    if (this.client !== client) return
    if (update instanceof UpdateConnectionState) {
      if (update.state === UpdateConnectionState.connected) {
        if (this.hasCredentials && !this.open && this.openedAt !== null) void this.opened(client)
        return
      }
      this.open = false
      this.disconnectedAt ??= Date.now()
      // Whatever arrives before the next catch-up may follow a gap: no cursor moves until then.
      this.history.disconnected()
      // A broken auth key: start over, and the session check finds out if it is still valid.
      if (update.state === UpdateConnectionState.broken) void this.restart(client)
      return
    }
    if (update instanceof Api.UpdateLoginToken) {
      void this.refreshQr(client)
      return
    }
    if (!this.hasCredentials || this.selfId === null) return
    // Telegram dropped updates. Handled on arrival, before anything that follows the gap.
    if (update instanceof Api.UpdatesTooLong) {
      this.history.resync(null)
      return
    }
    if (update instanceof Api.UpdateChannelTooLong) {
      const chat = chatOfPeer(new Api.PeerChannel({ channelId: update.channelId }), this.peers)
      if (chat) this.history.resync(chatIdOf(chat))
      return
    }
    this.enqueue(() => this.handle(update))
  }

  private enqueue(work: () => Promise<void>) {
    this.events = this.events
      .then(work)
      .catch((error: unknown) =>
        this.log.error({ err: describeError(error) }, 'event handling failed'),
      )
  }

  private get peers(): Peers {
    const { store } = this.deps
    return { selfId: this.selfId ?? '', isBroadcast: (id) => store.isBroadcast(id) }
  }

  private async handle(update: unknown) {
    const peers = this.peers
    if (update instanceof Api.UpdateNewMessage || update instanceof Api.UpdateNewChannelMessage) {
      await this.ingestMessages('live', [update.message])
    } else if (update instanceof Api.UpdateShortMessage) {
      await this.ingestMessages('live', [shortMessage(update, peers.selfId)])
    } else if (update instanceof Api.UpdateShortChatMessage) {
      await this.ingestMessages('live', [shortChatMessage(update, peers.selfId)])
    } else if (
      update instanceof Api.UpdateEditMessage ||
      update instanceof Api.UpdateEditChannelMessage
    ) {
      await this.ingestMessages('live', [update.message])
      const edit = editEvent(update.message, peers)
      if (edit) await this.append('live', [edit])
    } else if (update instanceof Api.UpdateDeleteMessages) {
      await this.appendDeletes(deleteEvents(update.messages, null, nowSeconds()))
    } else if (update instanceof Api.UpdateDeleteChannelMessages) {
      const chat = chatOfPeer(new Api.PeerChannel({ channelId: update.channelId }), peers)
      if (chat) await this.appendDeletes(deleteEvents(update.messages, chat, nowSeconds()))
    } else if (update instanceof Api.UpdateMessageReactions) {
      const chat = chatOfPeer(update.peer, peers)
      if (chat) await this.reactionsChanged(chatIdOf(chat), String(update.msgId), update.reactions)
    } else if (update instanceof Api.UpdateMessagePoll) {
      await this.pollChanged(update)
    }
  }

  /**
   * Deletes go behind everything queued before them, history included: Telegram names private
   * and basic-group deletes by message id alone, and the Worker drops one that arrives before
   * its message.
   */
  private appendDeletes(events: IngestEvent[]) {
    return this.append('history', events)
  }

  private async append(lane: Lane, events: IngestEvent[]) {
    const valid = events.filter((event) => {
      const ok = IngestEvent.safeParse(event).success
      if (!ok) this.log.warn({ kind: event.kind }, 'dropping event that fails the contract')
      return ok
    })
    return this.deps.outbox.append(lane, valid)
  }

  /** Normalizes and queues messages; resolves once they are durably in the outbox. */
  private async ingestMessages(lane: Lane, messages: Api.TypeMessage[]) {
    const peers = this.peers
    const events: IngestEvent[] = []
    const live: { chatId: string; id: number }[] = []
    for (const message of messages) {
      const chat = messageChat(message, peers)
      if (!chat) continue
      if (lane === 'live') live.push({ chatId: chatIdOf(chat), id: message.id })
      const normalized = normalizeMessage(message, peers)
      events.push(...normalized)
      for (const event of normalized) {
        if (event.kind === 'reaction')
          this.rememberReactor(event.chatId, event.messageId, event.reactorId)
      }
      if (message instanceof Api.Message && message.media instanceof Api.MessageMediaPoll) {
        await this.rememberPoll(chatIdOf(chat), message.id, message.media.poll)
      }
    }
    await this.append(lane, events)
    for (const { chatId, id } of live) {
      // A chat seen for the first time is tracked from the dialog list, which says what it is.
      if (!this.deps.cursors.noteLive(chatId, id)) this.history.requestSweep()
    }
  }

  private rememberReactor(chatId: string, messageId: string, reactorId: string) {
    const key = `${chatId}|${messageId}`
    const known = this.reactors.get(key) ?? new Set<string>()
    known.add(reactorId)
    this.reactors.delete(key)
    this.reactors.set(key, known)
    for (const oldest of this.reactors.keys()) {
      if (this.reactors.size <= REACTION_MEMORY) break
      this.reactors.delete(oldest)
    }
  }

  private async reactionsChanged(
    chatId: string,
    messageId: string,
    reactions: Api.MessageReactions,
  ) {
    const key = `${chatId}|${messageId}`
    const previous = this.reactors.get(key) ?? new Set<string>(['me'])
    const { events, reactors } = reactionUpdate(
      { chatId, messageId },
      reactions,
      previous,
      this.peers,
    )
    this.reactors.delete(key)
    this.reactors.set(key, reactors)
    await this.append('live', events)
  }

  // --- Polls ---------------------------------------------------------------------------------

  private async rememberPoll(chatId: string, messageId: number, poll: Api.Poll) {
    const pollId = poll.id.toString()
    const existing = await this.deps.polls.load(pollId)
    await this.deps.polls.save(pollId, {
      chatId,
      messageId: String(messageId),
      options: pollOptions(poll).options,
      publicVoters: poll.publicVoters === true,
      voters: existing?.voters ?? [],
    })
    if (poll.publicVoters) this.queueVotes(pollId)
  }

  private async pollChanged(update: Api.UpdateMessagePoll) {
    const pollId = update.pollId.toString()
    const record = await this.deps.polls.load(pollId)
    if (!record) return
    const poll = update.poll
    if (poll) {
      const vote = ownVote(record.chatId, record.messageId, poll, update.results, Date.now())
      if (vote) await this.append('live', [vote])
    } else if (!update.results.min && update.results.results) {
      // Results without the poll: match options by the bytes remembered for it.
      const chosen = update.results.results
        .filter((result) => result.chosen)
        .map((result) => Buffer.from(result.option).toString('base64'))
      await this.append('live', [
        {
          kind: 'pollVote',
          chatId: record.chatId,
          messageId: record.messageId,
          voterId: 'me',
          selectedOptions: record.options.flatMap((option, index) =>
            chosen.includes(option) ? [index] : [],
          ),
          votedAtMs: Date.now(),
        },
      ])
    }
    if (record.publicVoters) this.queueVotes(pollId)
  }

  /** Public polls list their voters; fetched one poll a second, in the background. */
  private queueVotes(pollId: string) {
    this.pendingVotes.add(pollId)
    if (this.votesRunning) return
    this.votesRunning = true
    void (async () => {
      try {
        for (const next of this.pendingVotes) {
          if (this.stopped) return
          this.pendingVotes.delete(next)
          await this.fetchVotes(next).catch((error: unknown) =>
            this.log.debug({ err: describeError(error) }, 'poll voters unavailable'),
          )
          await new Promise((resolve) => setTimeout(resolve, POLL_VOTES_INTERVAL_MS))
        }
      } finally {
        this.votesRunning = false
      }
    })()
  }

  private async fetchVotes(pollId: string) {
    const client = this.client
    const record = await this.deps.polls.load(pollId)
    const chat = record && parseChatId(record.chatId)
    const peer = chat && this.deps.store.inputPeer(chat)
    const id = record && parseMessageId(record.messageId)
    if (!client || !record || !peer || id === null || !this.open) return
    const votes: Api.TypeMessagePeerVote[] = []
    let offset: string | undefined
    do {
      const page = await client.invoke(
        new Api.messages.GetPollVotes({
          peer,
          id,
          limit: POLL_VOTES_PAGE,
          ...(offset && { offset }),
        }),
      )
      votes.push(...page.votes)
      offset = page.nextOffset
    } while (offset)
    const target = { chatId: record.chatId, messageId: record.messageId }
    const events = listedVotes(target, record.options, votes, this.peers)
    const voters = events.map((event) => event.voterId)
    const now = Date.now()
    // Someone listed before and not now took their vote back. Our own vote comes from results.
    for (const voterId of record.voters) {
      if (voterId === 'me' || voters.includes(voterId)) continue
      events.push({ kind: 'pollVote', ...target, voterId, selectedOptions: [], votedAtMs: now })
    }
    await this.append('live', events)
    await this.deps.polls.save(pollId, { ...record, voters })
  }

  // --- Contacts ------------------------------------------------------------------------------

  /** False when exactly this contact was already queued recently. */
  private isNewContact(event: Extract<IngestEvent, { kind: 'contact' }>) {
    return this.contacts.get(event.jid) !== contactValue(event)
  }

  /** Remembers a queued contact; the least recently queued are forgotten first. */
  private rememberContact(event: Extract<IngestEvent, { kind: 'contact' }>) {
    this.contacts.delete(event.jid)
    this.contacts.set(event.jid, contactValue(event))
    for (const oldest of this.contacts.keys()) {
      if (this.contacts.size <= CONTACT_MEMORY) break
      this.contacts.delete(oldest)
    }
  }

  // --- History -------------------------------------------------------------------------------

  private historyApi() {
    const client = () => {
      if (!this.client || !this.open) throw new Error('not connected')
      return this.client
    }
    let lastHistorySeq: number | null = null
    return {
      dialogs: async (): Promise<DialogInfo[]> => {
        const dialogs: DialogInfo[] = []
        for await (const dialog of client().iterDialogs({})) {
          const chat = chatOfPeer(dialog.dialog.peer, this.peers)
          if (!chat) continue
          const entity = dialog.entity
          const channel = entity instanceof Api.Channel ? entity : null
          dialogs.push({
            chat,
            topMessage: dialog.dialog.topMessage,
            public: Boolean(channel?.username || channel?.usernames?.length),
            members: channel?.participantsCount ?? null,
          })
        }
        return dialogs
      },
      history: async (chat: ChatRef, offsetId: number, minId: number) => {
        const peer = this.deps.store.inputPeer(chat)
        // Retried later: the next dialog list usually brings the access hash.
        if (!peer) throw new Error('no access hash for this chat yet')
        const result = await client().invoke(
          new Api.messages.GetHistory({
            peer,
            offsetId,
            offsetDate: 0,
            addOffset: 0,
            limit: HISTORY_PAGE,
            maxId: 0,
            minId,
            hash: bigInt.zero,
          }),
        )
        return 'messages' in result ? result.messages.filter(isPageMessage) : []
      },
      memberCount: async (chat: ChatRef) => {
        const channel = chat.kind === 'supergroup' ? this.deps.store.inputChannel(chat.id) : null
        if (!channel) throw new Error('no access hash for this chat yet')
        const full = await client().invoke(new Api.channels.GetFullChannel({ channel }))
        return full.fullChat instanceof Api.ChannelFull
          ? (full.fullChat.participantsCount ?? null)
          : null
      },
      ingest: async (lane: 'live' | 'history', _chat: ChatRef, messages: PageMessage[]) => {
        await new Promise<void>((resolve, reject) => {
          this.enqueue(async () => {
            const page = messages.filter(isApiMessage)
            const seq = await this.ingestPage(lane, page).catch((error: unknown) => {
              reject(error)
              return undefined
            })
            if (seq === undefined) return
            if (lane === 'history' && seq !== null) lastHistorySeq = seq
            resolve()
          })
        })
      },
      historyDelivered: () =>
        lastHistorySeq === null
          ? Promise.resolve()
          : this.deps.outbox.whenSettled('history', lastHistorySeq),
    }
  }

  /** History pages go through the same event queue as updates, so they stay in order. */
  private async ingestPage(lane: Lane, messages: Api.TypeMessage[]) {
    const peers = this.peers
    const events = messages.flatMap((message) => normalizeMessage(message, peers))
    for (const message of messages) {
      const chat = messageChat(message, peers)
      if (chat && message instanceof Api.Message && message.media instanceof Api.MessageMediaPoll) {
        await this.rememberPoll(chatIdOf(chat), message.id, message.media.poll)
      }
    }
    return this.append(lane, events)
  }

  // --- Media ---------------------------------------------------------------------------------

  /** Opens a requested file; null while disconnected. */
  get openFile(): OpenFile | null {
    const client = this.open ? this.client : null
    if (!client) return null
    return async (request: MediaRequest) => {
      const message = await this.fetchMessage(client, request.chatId, request.messageId)
      const media = message?.media
      const location = media && fileLocation(media)
      if (!location) throw new MediaError('not_found')
      return {
        size: location.size,
        chunks: client.iterDownload({
          file: location.location,
          dcId: location.dcId,
          fileSize: bigInt(location.size),
          requestSize: DOWNLOAD_REQUEST_BYTES,
        }),
      }
    }
  }

  /** Re-fetches a message: file references expire, so a stored one cannot be trusted. */
  private async fetchMessage(client: TelegramClient, chatId: string, messageId: string) {
    const chat = parseChatId(chatId)
    const id = parseMessageId(messageId)
    if (!chat || id === null) return null
    const ids = [new Api.InputMessageID({ id })]
    const channel = chat.kind === 'supergroup' ? this.deps.store.inputChannel(chat.id) : null
    if (chat.kind === 'supergroup' && !channel) return null
    const result = channel
      ? await client.invoke(new Api.channels.GetMessages({ channel, id: ids }))
      : await client.invoke(new Api.messages.GetMessages({ id: ids }))
    const found = 'messages' in result ? result.messages[0] : undefined
    if (!(found instanceof Api.Message)) return null
    // Private and basic-group ids are per account, so check the message is in the chat asked for.
    return chatIdOf(messageChat(found, this.peers) ?? chat) === chatId ? found : null
  }

  // --- Sending -------------------------------------------------------------------------------

  /** Sends a text message; null while disconnected. */
  get send(): SendMessage | null {
    const client = this.open ? this.client : null
    if (!client) return null
    return (message) => this.sendMessage(client, message)
  }

  private async sendMessage(client: TelegramClient, message: OutgoingMessage): Promise<SendResult> {
    const target = await this.resolveTarget(client, message)
    if ('reason' in target) return { status: 'failed', reason: target.reason }
    const quoted = message.quoted && parseMessageId(message.quoted.messageId)
    const result = await client.invoke(
      new Api.messages.SendMessage({
        peer: target.peer,
        message: message.text,
        // Telegram drops a second message with the same random_id, so a retry cannot duplicate.
        randomId: bigInt(message.messageId),
        // A link preview would make Telegram's servers fetch whatever URL the text contains.
        noWebpage: true,
        ...(quoted && { replyTo: new Api.InputReplyToMessage({ replyToMsgId: quoted }) }),
      }),
    )
    const chatId = chatIdOf(target.chat)
    const sent = sentMessage(result, message, target.chat, this.peers.selfId)
    if (!sent) return { status: 'failed', reason: 'unknown outcome: no message id in the answer' }
    // Our own sends do not come back as updates; archive the message as it was sent.
    this.enqueue(() => this.ingestMessages('live', [sent]))
    return { status: 'sent', chatId, sentAt: sent.date, sentMessageId: String(sent.id) }
  }

  private async resolveTarget(
    client: TelegramClient,
    message: OutgoingMessage,
  ): Promise<{ chat: ChatRef; peer: Api.TypeInputPeer } | { reason: string }> {
    if (message.to.kind === 'chat') {
      const chat = parseChatId(message.to.chatId)
      const peer = chat && this.deps.store.inputPeer(chat)
      return chat && peer ? { chat, peer } : { reason: 'unknown chat' }
    }
    try {
      const resolved = await client.invoke(
        new Api.contacts.ResolvePhone({ phone: message.to.phone.slice(1) }),
      )
      const user = resolved.users.find((candidate) => candidate instanceof Api.User)
      if (resolved.peer instanceof Api.PeerUser && user instanceof Api.User && user.accessHash) {
        return {
          chat: { kind: 'user', id: user.id.toString() },
          peer: new Api.InputPeerUser({ userId: user.id, accessHash: user.accessHash }),
        }
      }
      return { reason: 'not on Telegram' }
    } catch (error) {
      const name = rpcError(error)
      if (name === 'PHONE_NOT_OCCUPIED') return { reason: 'not on Telegram' }
      return { reason: `could not look up the number: ${name ?? describeError(error).message}` }
    }
  }
}

const nowSeconds = () => Math.floor(Date.now() / 1000)

const contactValue = (event: Extract<IngestEvent, { kind: 'contact' }>) =>
  JSON.stringify([event.name, event.phone, event.isGroup])

const isApiMessage = (message: PageMessage): message is PageMessage & Api.TypeMessage =>
  message instanceof Api.Message ||
  message instanceof Api.MessageService ||
  message instanceof Api.MessageEmpty

const isPageMessage = (message: Api.TypeMessage): message is Api.TypeMessage & PageMessage =>
  message instanceof Api.Message || message instanceof Api.MessageService

function shortMessage(update: Api.UpdateShortMessage, selfId: string) {
  const peer = new Api.PeerUser({ userId: update.userId })
  return new Api.Message({
    id: update.id,
    peerId: peer,
    fromId: update.out ? new Api.PeerUser({ userId: bigInt(selfId) }) : peer,
    out: update.out,
    date: update.date,
    message: update.message,
    replyTo: update.replyTo,
  })
}

function shortChatMessage(update: Api.UpdateShortChatMessage, selfId: string) {
  const fromId = update.out ? bigInt(selfId) : update.fromId
  return new Api.Message({
    id: update.id,
    peerId: new Api.PeerChat({ chatId: update.chatId }),
    fromId: new Api.PeerUser({ userId: fromId }),
    out: update.out,
    date: update.date,
    message: update.message,
    replyTo: update.replyTo,
  })
}

/** The message `messages.sendMessage` created, from whichever form its answer took. */
function sentMessage(
  result: Api.TypeUpdates,
  message: OutgoingMessage,
  chat: ChatRef,
  selfId: string,
): Api.Message | null {
  const peerId =
    chat.kind === 'user'
      ? new Api.PeerUser({ userId: bigInt(chat.id) })
      : chat.kind === 'group'
        ? new Api.PeerChat({ chatId: bigInt(chat.id) })
        : new Api.PeerChannel({ channelId: bigInt(chat.id) })
  const replyToMsgId = message.quoted ? parseMessageId(message.quoted.messageId) : null
  if (result instanceof Api.UpdateShortSentMessage) {
    return new Api.Message({
      id: result.id,
      peerId,
      fromId: new Api.PeerUser({ userId: bigInt(selfId) }),
      out: true,
      date: result.date,
      message: message.text,
      ...(replyToMsgId && { replyTo: new Api.MessageReplyHeader({ replyToMsgId }) }),
    })
  }
  if (!(result instanceof Api.Updates || result instanceof Api.UpdatesCombined)) return null
  const randomId = message.messageId
  const id = result.updates.find(
    (update): update is Api.UpdateMessageID =>
      update instanceof Api.UpdateMessageID && update.randomId?.toString() === randomId,
  )?.id
  for (const update of result.updates) {
    if (
      (update instanceof Api.UpdateNewMessage || update instanceof Api.UpdateNewChannelMessage) &&
      update.message instanceof Api.Message &&
      (id === undefined || update.message.id === id)
    ) {
      return update.message
    }
  }
  return null
}

type FileLocation = {
  location: Api.InputPhotoFileLocation | Api.InputDocumentFileLocation
  dcId: number
  size: number
}

/** Where a message's file is downloaded from: the largest photo size, or the document. */
export function fileLocation(media: Api.TypeMessageMedia): FileLocation | null {
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    const { photo } = media
    const largest = largestPhotoSize(photo)
    if (!largest) return null
    const size = largest instanceof Api.PhotoSize ? largest.size : Math.max(0, ...largest.sizes)
    return {
      location: new Api.InputPhotoFileLocation({
        id: photo.id,
        accessHash: photo.accessHash,
        fileReference: photo.fileReference,
        thumbSize: largest.type,
      }),
      dcId: photo.dcId,
      size,
    }
  }
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    const { document } = media
    const size = Number(document.size.toString())
    if (!Number.isSafeInteger(size)) return null
    return {
      location: new Api.InputDocumentFileLocation({
        id: document.id,
        accessHash: document.accessHash,
        fileReference: document.fileReference,
        thumbSize: '',
      }),
      dcId: document.dcId,
      size,
    }
  }
  return null
}
