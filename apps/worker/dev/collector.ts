// Fake collector for local development: `bun run dev:collector`.
// Syncs every few seconds so accounts are not `collector_offline`, and reports
// each account's link state from the mode set with `bun run dev:link`. Connected
// accounts "send" outgoing messages: they are archived as sent and reported sent.
// It acts like the platform the dev Worker serves: on Telegram, linking asks for the
// login code 12345 and then the password "dev" in the web app, and files asked for are
// "downloaded" one part per tick, reported as they go, and uploaded through the multipart
// endpoints (a real file of the right kind, padded to the declared size).
import {
  type AccountId,
  type CollectorSession,
  type DesiredAccount,
  type LinkAnswer,
  type LinkPrompt,
  MEDIA_PART_BYTES,
  MediaKind,
  type MediaReport,
  type MediaRequest,
  type OutgoingMessage,
  type OutgoingOutcome,
  type Platform,
  SyncResponse,
} from '@bridge/shared'
import { z } from 'zod'
import { fakeFile } from './files'
import {
  collectorFetch,
  collectorJson,
  type LinkMode,
  readState,
  WORKER_URL,
  workerPlatform,
} from './lib'

const TICK_MS = 3000
const QR_ROTATE_MS = 20_000
/** "follow" accounts pretend the user scanned/entered the code after this long. */
const FOLLOW_CONNECT_AFTER_MS = 30_000
const TELEGRAM_CODE = '12345'
const TELEGRAM_PASSWORD = 'dev'

const platform = await workerPlatform()
const desired = new Map<AccountId, DesiredAccount>()
const pairingStartedAt = new Map<AccountId, number>()
const pairingCodes = new Map<AccountId, string>()
/** Telegram: the step each pairing account is on, once the QR is scanned or a code was sent. */
const prompts = new Map<AccountId, LinkPrompt | 'linked'>()
const followConnected = new Set<AccountId>()

const randomString = (alphabet: string, length: number) =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(length)),
    (b) => alphabet[b % alphabet.length],
  ).join('')

const FAKE = {
  whatsapp: {
    // Shaped like WhatsApp's real payload: ref,noiseKey,identityKey,advSecret.
    qr: (accountId: AccountId, slot: number) =>
      `2@${accountId}${slot}${'x'.repeat(40)},${btoa(`${accountId}:${slot}:noise`)},${btoa(`${slot}:identity-key`)},${btoa(`adv:${slot}`)}`,
    phoneChat: (phone: string) => `${phone.slice(1)}@s.whatsapp.net`,
  },
  telegram: {
    qr: (accountId: AccountId, slot: number) =>
      `tg://login?token=${btoa(`${accountId}:${slot}:login-token`).replaceAll('=', '')}`,
    phoneChat: (phone: string) => `user:9${phone.slice(-9)}`,
  },
} satisfies Record<
  Platform,
  { qr: (accountId: AccountId, slot: number) => string; phoneChat: (phone: string) => string }
>

/** Telegram checks a typed answer: the right one moves on, a wrong one asks again. */
function answerPrompt(accountId: AccountId, answer: LinkAnswer) {
  const prompt = prompts.get(accountId)
  if (prompt === undefined || prompt === 'linked' || prompt.kind !== answer.kind) return
  if (answer.kind === 'code') {
    prompts.set(
      accountId,
      answer.code === TELEGRAM_CODE
        ? { kind: 'password', hint: 'the dev password', rejected: false }
        : { kind: 'code', rejected: true },
    )
  } else {
    prompts.set(
      accountId,
      answer.password === TELEGRAM_PASSWORD ? 'linked' : { ...prompt, rejected: true },
    )
  }
}

function pairingSession(
  accountId: AccountId,
  phone: string | null,
  scanned: boolean,
): CollectorSession {
  const now = Date.now()
  const startedAt = pairingStartedAt.get(accountId) ?? now
  pairingStartedAt.set(accountId, startedAt)
  // A few seconds with nothing to show, like the real thing.
  const ready = now - startedAt > TICK_MS
  const session = {
    accountId,
    state: 'pairing',
    qr: null,
    pairingCode: null,
    prompt: null,
  } as const
  if (platform === 'telegram') {
    // Scanning the QR or sending the code leads to the same steps.
    if (ready && (phone !== null || scanned) && !prompts.has(accountId)) {
      prompts.set(
        accountId,
        phone === null
          ? { kind: 'password', hint: 'the dev password', rejected: false }
          : { kind: 'code', rejected: false },
      )
    }
    const prompt = prompts.get(accountId)
    if (prompt === 'linked') return { ...session, state: 'connected' }
    if (prompt) return { ...session, prompt }
  }
  if (phone === null) {
    const slot = Math.floor((now - startedAt) / QR_ROTATE_MS)
    return { ...session, qr: ready ? FAKE[platform].qr(accountId, slot) : null }
  }
  if (platform === 'telegram') return session
  const code = pairingCodes.get(accountId) ?? randomString('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 8)
  pairingCodes.set(accountId, code)
  return { ...session, pairingCode: ready ? code : null }
}

function session(accountId: AccountId, mode: LinkMode): CollectorSession | null {
  const want = desired.get(accountId)
  if (!want?.pairing) {
    pairingStartedAt.delete(accountId)
    pairingCodes.delete(accountId)
    prompts.delete(accountId)
  }
  const linked = { accountId, qr: null, pairingCode: null, prompt: null }
  switch (mode) {
    case 'connected':
      return { ...linked, state: 'connected' }
    case 'reconnecting':
      return { ...linked, state: 'connecting' }
    case 'pairing':
      return want?.pairing ? pairingSession(accountId, want.pairing.phone, false) : null
    case 'unlinked':
      return null
    case 'follow': {
      if (!want?.wantLinked) {
        followConnected.delete(accountId)
        return null
      }
      if (want.pairing) {
        const startedAt = pairingStartedAt.get(accountId) ?? Date.now()
        const due = Date.now() - startedAt >= FOLLOW_CONNECT_AFTER_MS
        const pairing = pairingSession(accountId, want.pairing.phone, due)
        // Telegram waits for what the user types; WhatsApp "scans" on its own.
        if (pairing.state === 'pairing' && (platform === 'telegram' || !due)) return pairing
        followConnected.add(accountId)
      }
      return followConnected.has(accountId) ? { ...linked, state: 'connected' } : null
    }
  }
}

let outcomes: OutgoingOutcome[] = []
let lastTelegramId = Date.now()

/** Archives the message the way the real collector sees its own sends, then reports it. */
async function fakeSend(accountId: AccountId, message: OutgoingMessage) {
  const chatId =
    message.to.kind === 'chat' ? message.to.chatId : FAKE[platform].phoneChat(message.to.phone)
  // Baileys sends with the Worker's id; Telegram gives the message its own.
  const sentMessageId = platform === 'telegram' ? String(++lastTelegramId) : message.messageId
  const sentAt = Math.floor(Date.now() / 1000)
  await collectorJson('/ingest', {
    accountId,
    events: [
      {
        kind: 'message',
        chatId,
        messageId: sentMessageId,
        senderId: 'me',
        fromMe: true,
        sentAt,
        type: 'text',
        text: message.text,
        quotedMessageId: message.quoted?.messageId ?? null,
        senderName: null,
        media: null,
        details: null,
      },
    ],
  })
  outcomes.push({
    status: 'sent',
    accountId,
    messageId: message.messageId,
    sentMessageId,
    chatId,
    sentAt,
  })
}

const MediaFacts = z.object({
  kind: MediaKind,
  size: z.number().nullable(),
  fileName: z.string().nullable(),
})

type Download = {
  accountId: AccountId
  request: MediaRequest
  bytes: Uint8Array
  sent: number
  /** Set once a multipart upload is open; small files go up in one PUT. */
  uploadId: string | null
  parts: { partNumber: number; etag: string }[]
  /** `broken-` files fail halfway, to show a retry. */
  broken: boolean
  failed: boolean
}

const downloads = new Map<string, Download>()
let mediaReports: MediaReport[] = []

const downloadKey = (accountId: AccountId, { chatId, messageId, requestedAt }: MediaRequest) =>
  `${accountId}|${chatId}|${messageId}|${requestedAt}`
const mediaPath = ({ accountId, request }: Download) =>
  `/media/${accountId}/${encodeURIComponent(request.chatId)}/${encodeURIComponent(request.messageId)}`

async function startDownload(accountId: AccountId, request: MediaRequest): Promise<Download> {
  const query = new URLSearchParams({
    accountId,
    chatId: request.chatId,
    messageId: request.messageId,
  })
  const response = await fetch(`${WORKER_URL}/__dev/media?${query}`)
  if (!response.ok) throw new Error(`media info: ${response.status}`)
  const facts = MediaFacts.parse(await response.json())
  return {
    accountId,
    request,
    bytes: fakeFile(facts.kind, facts.size),
    sent: 0,
    uploadId: null,
    parts: [],
    broken: facts.fileName?.startsWith('broken') ?? false,
    failed: false,
  }
}

/** One part's worth of progress; true once the file is uploaded. */
async function stepDownload(download: Download): Promise<boolean> {
  const { accountId, request, bytes } = download
  const report = { accountId, ...request }
  if (download.broken && download.sent > 0) {
    download.failed = true
    mediaReports.push({
      ...report,
      status: 'failed',
      reason: 'download_failed',
    })
    return false
  }
  if (download.broken) {
    download.sent = Math.floor(bytes.length / 2)
  } else if (bytes.length <= MEDIA_PART_BYTES) {
    await collectorFetch(mediaPath(download), { method: 'PUT', body: bytes })
    return true
  } else {
    if (download.uploadId === null) {
      const created = await collectorJson(`${mediaPath(download)}/uploads`, { size: bytes.length })
      download.uploadId = z.object({ uploadId: z.string() }).parse(await created.json()).uploadId
    }
    const uploadPath = `${mediaPath(download)}/uploads/${encodeURIComponent(download.uploadId)}`
    const partNumber = download.parts.length + 1
    const part = bytes.subarray(download.sent, download.sent + MEDIA_PART_BYTES)
    const put = await collectorFetch(`${uploadPath}/parts/${partNumber}`, {
      method: 'PUT',
      body: part,
    })
    download.parts.push({
      partNumber,
      etag: z.object({ etag: z.string() }).parse(await put.json()).etag,
    })
    download.sent += part.length
    if (download.sent === bytes.length) {
      await collectorJson(`${uploadPath}/complete`, { parts: download.parts })
      return true
    }
  }
  mediaReports.push({
    ...report,
    status: 'downloading',
    receivedBytes: download.sent,
    totalBytes: bytes.length,
  })
  return false
}

/** Converges on the listed requests: drops what is no longer listed, and moves each one on. */
async function serveMedia(listed: Map<string, { accountId: AccountId; request: MediaRequest }>) {
  for (const [key, download] of downloads) {
    if (listed.has(key)) continue
    downloads.delete(key)
    if (download.uploadId !== null && !download.failed) {
      await collectorFetch(
        `${mediaPath(download)}/uploads/${encodeURIComponent(download.uploadId)}`,
        {
          method: 'DELETE',
        },
      )
    }
  }
  for (const [key, { accountId, request }] of listed) {
    const download = downloads.get(key) ?? (await startDownload(accountId, request))
    downloads.set(key, download)
    if (download.failed) continue
    if (await stepDownload(download)) downloads.delete(key)
  }
}

async function tick() {
  const state = readState()
  if (state.offline) return
  // Only accounts the Worker listed last time.
  const sessions = [...desired.keys()].flatMap((accountId) => {
    const s = session(accountId, state.accounts[accountId]?.mode ?? 'follow')
    return s ? [s] : []
  })
  const reported = outcomes
  outcomes = []
  const reports = mediaReports
  mediaReports = []
  const response = await collectorJson('/sync', {
    sessions,
    outcomes: reported,
    mediaReports: reports,
  })
  desired.clear()
  for (const account of SyncResponse.parse(await response.json()).accounts) {
    desired.set(account.accountId, account)
    if (account.answer) answerPrompt(account.accountId, account.answer)
  }
  const listed = new Map<string, { accountId: AccountId; request: MediaRequest }>()
  for (const s of sessions) {
    if (s.state !== 'connected') continue
    for (const message of desired.get(s.accountId)?.outgoing ?? []) {
      await fakeSend(s.accountId, message)
    }
    for (const request of desired.get(s.accountId)?.mediaRequests ?? []) {
      listed.set(downloadKey(s.accountId, request), { accountId: s.accountId, request })
    }
  }
  await serveMedia(listed)
}

console.log(`fake ${platform} collector running; Ctrl+C to stop`)
for (;;) {
  await tick().catch((error: unknown) => console.error(String(error)))
  await new Promise((resolve) => setTimeout(resolve, TICK_MS))
}
