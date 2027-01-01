import { mkdir } from 'node:fs/promises'
import {
  backoffMs,
  describeError,
  type Lane,
  type Logger,
  type Outbox,
  type Runtime,
  type SendMessage,
} from '@bridge/collector-core'
import {
  type AccountId,
  type CollectorSession,
  IngestEvent,
  MAX_MEDIA_BYTES,
  type PairingRequest,
} from '@bridge/shared'
import {
  type BaileysEventMap,
  Browsers,
  type Chat,
  type Contact,
  DisconnectReason,
  fetchLatestWaWebVersion,
  type GroupMetadata,
  isLidUser,
  jidNormalizedUser,
  type LIDMapping,
  makeWASocket,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys'
import { boomStatus, type MediaJob, type MediaQueue, mediaJob } from './media'
import {
  isArchivedChat,
  lidContact,
  mappingsFromContact,
  mappingsFromKey,
  mediaSource,
  normalizeChat,
  normalizeContact,
  normalizeGroup,
  normalizeMapping,
  normalizeMessage,
  unixSeconds,
  unwrapMessage,
} from './normalize'
import { countingLogger, noPlaceholderResends, PhoneRequests } from './phone-requests'
import { decryptVote, type PollStore, pollRecord, voteTarget } from './polls'

const PAIRING_CODE = /^[A-Z0-9]{8}$/
const MAX_QR_LENGTH = 4096
const LOGOUT_TIMEOUT_MS = 10_000
const WEB_VERSION_TIMEOUT_MS = 10_000
const WEB_VERSION_MAX_AGE_MS = 60 * 60 * 1000
/**
 * Backoff only resets once a connection held this long: one that keeps dropping right after
 * opening (e.g. replaced by another client with the same credentials, 440) must not retry every second.
 */
const STABLE_CONNECTION_MS = 60_000
const PHONE_REQUESTS_LOG_MS = 60_000

/**
 * History media older than this is not fetched: it has usually expired on
 * WhatsApp's CDN, and history media is never re-requested from the phone.
 */
const HISTORY_MEDIA_MAX_AGE_SECONDS = 90 * 24 * 60 * 60

export type SessionDeps = {
  accountId: AccountId
  authDir: string
  outbox: Outbox
  media: MediaQueue
  polls: PollStore
  log: Logger
  /** WhatsApp revoked the device. The owner must delete the credentials and drop the session. */
  onLoggedOut: (session: AccountSession) => void
}

type Batch = {
  messages?: WAMessage[]
  contacts?: Partial<Contact>[]
  chats?: Partial<Chat>[]
  groups?: Partial<GroupMetadata>[]
  mappings?: LIDMapping[]
}

/**
 * One account's WhatsApp socket: a linked session, or an unlinked pairing
 * socket that turns into a session when the phone accepts it. It never marks
 * anything read or sets presence, and only sends what the Worker asks for.
 */
export class AccountSession {
  private socket: WASocket | null = null
  private stopped = false
  private attempt = 0
  private openedAt: number | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private open = false
  private linked: boolean
  private qr: string | null = null
  private pairingCode: string | null = null
  private pairingCodeRequested = false
  private readonly lidToPn = new Map<string, string>()
  private events: Promise<void> = Promise.resolve()
  private readonly log: Logger
  private readonly phoneRequests = new PhoneRequests()
  private phoneRequestsTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly deps: SessionDeps,
    /** The request this socket is pairing for; null for an already linked session. */
    private readonly pairing: PairingRequest | null,
  ) {
    this.linked = pairing === null
    this.log = deps.log.child({ accountId: deps.accountId })
  }

  get hasCredentials() {
    return this.linked
  }

  get runtime(): Runtime {
    return this.pairing && !this.linked
      ? { kind: 'pairing', request: this.pairing }
      : { kind: 'session' }
  }

  report(): CollectorSession {
    const { accountId } = this.deps
    if (this.linked) {
      return {
        accountId,
        state: this.open ? 'connected' : 'connecting',
        qr: null,
        pairingCode: null,
        prompt: null,
      }
    }
    // WhatsApp never needs anything typed into the web app.
    return {
      accountId,
      state: 'pairing',
      qr: this.qr,
      pairingCode: this.pairingCode,
      prompt: null,
    }
  }

  start() {
    this.phoneRequestsTimer = setInterval(() => {
      const counts = this.phoneRequests.take()
      if (counts) this.log.info({ counts }, 'phone requests')
    }, PHONE_REQUESTS_LOG_MS).unref()
    void this.connect()
  }

  /** Closes the socket. With `logout`, first tells WhatsApp to remove this linked device. */
  async stop(logout: boolean) {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.phoneRequestsTimer) clearInterval(this.phoneRequestsTimer)
    const socket = this.socket
    this.socket = null
    this.open = false
    if (!socket) return
    if (logout) {
      const timeout = new Promise((resolve) => setTimeout(resolve, LOGOUT_TIMEOUT_MS).unref())
      await Promise.race([socket.logout(), timeout]).catch((error: unknown) =>
        this.log.warn({ err: describeError(error) }, 'WhatsApp logout failed; deleting locally'),
      )
    }
    await socket.end(undefined).catch(() => undefined)
  }

  /** Resolves when every event received so far has been written to the outbox. */
  drained() {
    return this.events
  }

  private async connect() {
    this.reconnectTimer = null
    if (this.stopped) return
    try {
      await mkdir(this.deps.authDir, { recursive: true, mode: 0o700 })
      const { state, saveCreds } = await useMultiFileAuthState(this.deps.authDir)
      const version = await webVersion(this.log)
      if (this.stopped) return
      this.pairingCodeRequested = false
      const socket = makeWASocket({
        auth: state,
        version,
        logger: countingLogger(this.phoneRequests.count),
        // The identity and history settings that are known to pair in production.
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: true,
        shouldSyncHistoryMessage: () => true,
        markOnlineOnConnect: false,
        // A quiet, passive device: never wake the phone to recover an undecryptable message, and
        // do not even decrypt statuses and channels, which the archive drops anyway.
        placeholderResendCache: noPlaceholderResends,
        shouldIgnoreJid: (jid) => !isArchivedChat(jid),
      })
      this.socket = socket
      this.subscribe(socket, saveCreds)
    } catch (error) {
      this.log.error({ err: describeError(error) }, 'connect failed')
      this.scheduleReconnect(backoffMs(this.attempt++))
    }
  }

  private scheduleReconnect(delayMs: number) {
    if (this.stopped) return
    this.reconnectTimer = setTimeout(() => void this.connect(), delayMs)
  }

  private subscribe(socket: WASocket, saveCreds: () => Promise<void>) {
    const current = () => this.socket === socket
    socket.ev.on('creds.update', (update) => {
      if (!current()) return
      if (update.account) this.linked = true
      saveCreds().catch((error: unknown) =>
        this.log.error({ err: describeError(error) }, 'saving credentials failed'),
      )
    })
    socket.ev.on('connection.update', (update) => {
      if (current()) this.onConnectionUpdate(socket, update)
    })
    socket.ev.on('messages.upsert', ({ messages }) => {
      // `notify` is real time; `append` is what arrived while offline. Both are live.
      this.enqueue(socket, 'live', { messages })
    })
    socket.ev.on('messaging-history.set', ({ messages, contacts, chats, lidPnMappings }) => {
      this.phoneRequests.count('historyChunk')
      this.enqueue(socket, 'history', {
        messages,
        contacts,
        chats,
        mappings: lidPnMappings ?? [],
      })
    })
    socket.ev.on('contacts.upsert', (contacts) => this.enqueue(socket, 'live', { contacts }))
    socket.ev.on('contacts.update', (contacts) => this.enqueue(socket, 'live', { contacts }))
    socket.ev.on('groups.upsert', (groups) => this.enqueue(socket, 'live', { groups }))
    socket.ev.on('groups.update', (groups) => this.enqueue(socket, 'live', { groups }))
    socket.ev.on('chats.upsert', (chats) => this.enqueue(socket, 'live', { chats }))
    socket.ev.on('lid-mapping.update', (mapping) =>
      this.enqueue(socket, 'live', { mappings: [mapping] }),
    )
    // `messages.update` (edits, revokes) and `messages.reaction` are derived by Baileys from
    // protocol/reaction messages that also arrive through `messages.upsert`, which
    // `normalizeMessage` already handles; subscribing would only duplicate events.
  }

  private onConnectionUpdate(
    socket: WASocket,
    { connection, lastDisconnect, qr }: BaileysEventMap['connection.update'],
  ) {
    if (qr) {
      this.qr = qr.length <= MAX_QR_LENGTH ? qr : null
      // WhatsApp accepts a pairing-code request once the socket is ready to show a QR.
      const phone = this.pairing?.phone
      if (!this.linked && phone && !this.pairingCodeRequested) {
        this.pairingCodeRequested = true
        void this.requestPairingCode(socket, phone)
      }
    }
    if (connection === 'open') {
      this.open = true
      this.linked = true
      this.openedAt = Date.now()
      this.qr = null
      this.pairingCode = null
      // Baileys itself sets the presence to unavailable on connect (`markOnlineOnConnect: false`).
      this.log.info('WhatsApp connected')
      // A read-only metadata query: group names for the archive.
      socket
        .groupFetchAllParticipating()
        .then((groups) => this.enqueue(socket, 'live', { groups: Object.values(groups) }))
        .catch((error: unknown) =>
          this.log.warn({ err: describeError(error) }, 'group metadata unavailable'),
        )
    }
    if (connection === 'close') {
      this.socket = null
      this.open = false
      this.qr = null
      this.pairingCode = null
      if (this.openedAt !== null && Date.now() - this.openedAt >= STABLE_CONNECTION_MS) {
        this.attempt = 0
      }
      this.openedAt = null
      const status = boomStatus(lastDisconnect?.error)
      if (status === DisconnectReason.loggedOut) {
        this.log.warn('WhatsApp logged this device out')
        this.stopped = true
        this.deps.onLoggedOut(this)
        return
      }
      // After a successful pairing WhatsApp asks for an immediate restart.
      const delay = status === DisconnectReason.restartRequired ? 0 : backoffMs(this.attempt++)
      this.log.info({ status, delayMs: delay }, 'WhatsApp connection closed; reconnecting')
      this.scheduleReconnect(delay)
    }
  }

  private async requestPairingCode(socket: WASocket, phone: string) {
    try {
      const code = await socket.requestPairingCode(phone)
      if (this.socket !== socket) return
      if (PAIRING_CODE.test(code)) this.pairingCode = code
      else this.log.warn('pairing code has an unexpected format')
    } catch (error) {
      // Allow another attempt on the next QR refresh of this socket.
      this.pairingCodeRequested = false
      this.log.warn({ err: describeError(error) }, 'pairing code request failed')
    }
  }

  private enqueue(socket: WASocket, lane: Lane, batch: Batch) {
    this.events = this.events
      .then(() => this.ingest(socket, lane, batch))
      .catch((error: unknown) =>
        this.log.error({ lane, err: describeError(error) }, 'event handling failed'),
      )
  }

  private readonly pnForLid = (lid: string) => this.lidToPn.get(lid)

  /** Remembers new LID→phone pairs and emits the phone on the LID contact. */
  private learn(mappings: LIDMapping[], events: IngestEvent[]) {
    for (const raw of mappings) {
      const mapping = normalizeMapping(raw)
      if (!mapping || this.lidToPn.get(mapping.lid) === mapping.pn) continue
      this.lidToPn.set(mapping.lid, mapping.pn)
      const contact = lidContact(mapping)
      if (contact) events.push(contact)
    }
  }

  /** Looks up LIDs we have not seen a mapping for in Baileys' local mapping store. */
  private async resolveLids(
    socket: WASocket,
    jids: (string | null | undefined)[],
    events: IngestEvent[],
  ) {
    const unknown = new Set<string>()
    for (const jid of jids) {
      const normalized = jid ? jidNormalizedUser(jid) : ''
      if (isLidUser(normalized) && !this.lidToPn.has(normalized)) unknown.add(normalized)
    }
    if (unknown.size === 0) return
    const found = await socket.signalRepository.lidMapping
      .getPNsForLIDs([...unknown])
      .catch(() => null)
    this.learn(found ?? [], events)
  }

  private async ingest(socket: WASocket, lane: Lane, batch: Batch) {
    const events: IngestEvent[] = []
    const messages = batch.messages ?? []
    const contacts = batch.contacts ?? []
    this.learn(
      [
        ...(batch.mappings ?? []),
        ...contacts.flatMap(mappingsFromContact),
        ...messages.flatMap((message) => mappingsFromKey(message.key)),
      ],
      events,
    )
    await this.resolveLids(
      socket,
      [
        ...messages.flatMap((message) => [
          message.key.remoteJid,
          message.key.participant ?? message.participant,
          ...(message.reactions ?? []).map((reaction) => reaction.key?.participant),
          ...(message.pollUpdates ?? []).map((update) => update.pollUpdateMessageKey?.participant),
        ]),
        ...contacts.map((contact) => contact.id),
        ...(batch.chats ?? []).map((chat) => chat.id),
      ],
      events,
    )

    for (const contact of contacts) pushIfSet(events, normalizeContact(contact, this.pnForLid))
    for (const group of batch.groups ?? []) pushIfSet(events, normalizeGroup(group))
    for (const chat of batch.chats ?? []) pushIfSet(events, normalizeChat(chat, this.pnForLid))

    const me = this.meJids()
    const jobs: MediaJob[] = []
    const oldestMedia = Math.floor(Date.now() / 1000) - HISTORY_MEDIA_MAX_AGE_SECONDS
    for (const message of messages) {
      if (voteTarget(message)) {
        pushIfSet(events, await this.pollVote(message, me))
        continue
      }
      for (const event of normalizeMessage(message, this.pnForLid)) {
        events.push(event)
        if (event.kind !== 'message' || !message.message) continue
        const poll = pollRecord(message, me, this.pnForLid)
        if (poll) await this.deps.polls.save(poll.pollId, poll.record)
        const source = mediaSource(unwrapMessage(message.message))
        const fetchable =
          source !== null &&
          (source.info.size ?? 0) <= MAX_MEDIA_BYTES &&
          (lane === 'live' || event.sentAt >= oldestMedia)
        const job =
          fetchable && mediaJob(this.deps.accountId, event.chatId, message, source.content, lane)
        if (job) jobs.push(job)
      }
    }

    const valid = events.filter((event) => {
      const ok = IngestEvent.safeParse(event).success
      if (!ok) this.log.warn({ kind: event.kind }, 'dropping event that fails the contract')
      return ok
    })
    // Persisted first: a crash between the two then costs a few 409 retries, not the file.
    for (const job of jobs) await this.deps.media.add(job)
    const seq = await this.deps.outbox.append(lane, valid)
    if (seq === null) return
    const delivered = this.deps.outbox.whenSettled(lane, seq)
    for (const job of jobs) this.deps.media.schedule(job, delivered)
  }

  /** Our own JIDs, in both forms: either may be the one a vote was encrypted for. */
  private meJids(): string[] {
    const user = this.socket?.user
    return [user?.id, user?.lid].flatMap((jid) => (jid ? [jidNormalizedUser(jid)] : []))
  }

  private async pollVote(message: WAMessage, me: string[]) {
    const target = voteTarget(message)
    const record = target && (await this.deps.polls.load(target.pollId))
    if (!record) {
      // The poll predates what this device was given; nothing can decrypt the vote.
      this.log.debug('poll vote for an unknown poll')
      return null
    }
    const vote = decryptVote(message, record, me, this.pnForLid)
    if (!vote) this.log.warn('poll vote could not be decrypted')
    return vote
  }

  /** Asks the phone to re-upload a message's expired file; null while disconnected. */
  get reupload() {
    const socket = this.open ? this.socket : null
    if (!socket) return null
    return (message: WAMessage) => {
      this.phoneRequests.count('mediaReupload')
      return socket.updateMediaMessage(message)
    }
  }

  /** Sends a text message; null while disconnected. */
  get send(): SendMessage | null {
    const socket = this.open ? this.socket : null
    if (!socket) return null
    return async ({ messageId, to, text, quoted }) => {
      let jid = to.kind === 'chat' ? to.chatId : null
      if (to.kind === 'phone') {
        const found = await socket.onWhatsApp(to.phone).then(
          (results) => results?.find((result) => result.exists),
          (error: unknown) => describeError(error),
        )
        if (!found || 'message' in found) {
          const reason = found ? `could not check the number: ${found.message}` : 'not on WhatsApp'
          return { status: 'failed', reason }
        }
        jid = jidNormalizedUser(found.jid)
      }
      if (!jid) return { status: 'failed', reason: 'no recipient' }
      this.phoneRequests.count('messageSent')
      const sent = await socket.sendMessage(
        jid,
        // No link preview: it would make this server fetch whatever URL the text contains.
        { text, linkPreview: null },
        {
          messageId,
          // The minimal message Baileys needs to build the quote: its key and its text.
          ...(quoted && {
            quoted: {
              key: {
                remoteJid: jid,
                id: quoted.messageId,
                fromMe: quoted.fromMe,
                participant: quoted.participant,
              },
              message: { conversation: quoted.text },
            },
          }),
        },
      )
      const sentAt = unixSeconds(sent?.messageTimestamp) ?? Math.floor(Date.now() / 1000)
      // Baileys sends with the Worker's id, so it is the message's real id too.
      return { status: 'sent', chatId: jid, sentAt, sentMessageId: messageId }
    }
  }
}

type WaVersion = Awaited<ReturnType<typeof fetchLatestWaWebVersion>>['version']

/** Shared by every account, so a reconnect storm costs one lookup and a failed one keeps the last good version. */
let webVersionCache: { version: WaVersion; fetchedAt: number } | null = null
let webVersionLookup: Promise<WaVersion> | null = null

/**
 * WhatsApp refuses to pair (428, before any QR) a client announcing an outdated web version, and
 * the one bundled with Baileys goes stale within months. Without any successful lookup, falls back to it.
 */
function webVersion(log: Logger): Promise<WaVersion> {
  if (webVersionCache && Date.now() - webVersionCache.fetchedAt < WEB_VERSION_MAX_AGE_MS) {
    return Promise.resolve(webVersionCache.version)
  }
  webVersionLookup ??= fetchLatestWaWebVersion({
    signal: AbortSignal.timeout(WEB_VERSION_TIMEOUT_MS),
  })
    .then(({ version, isLatest, error }) => {
      if (isLatest) {
        webVersionCache = { version, fetchedAt: Date.now() }
        return version
      }
      log.warn(
        { err: describeError(error), lastKnown: webVersionCache !== null },
        'WhatsApp Web version lookup failed',
      )
      return webVersionCache?.version ?? version
    })
    .finally(() => {
      webVersionLookup = null
    })
  return webVersionLookup
}

function pushIfSet<T>(list: T[], item: T | null) {
  if (item) list.push(item)
}
