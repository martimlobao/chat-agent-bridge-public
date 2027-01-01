import { createHash } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { backoffMs, describeError, LANES, type Logger, sleep } from '@bridge/collector-core'
import { AccountId, MAX_MEDIA_BYTES } from '@bridge/shared'
import { downloadMediaMessage, proto, type WAMessage } from '@whiskeysockets/baileys'
import { z } from 'zod'

// Files are spooled to disk one or two at a time, so memory stays flat even at the size cap.
const CONCURRENCY = 2
const DOWNLOAD_ATTEMPTS = 3
/** About an hour at the capped retry delay: long enough for a history import to deliver the event. */
const NOT_STORED_ATTEMPTS = 60
/** Getting the stream can include asking the phone to re-upload, which Baileys waits on forever. */
const OPEN_TIMEOUT_MS = 2 * 60_000
const TRANSFER_TIMEOUT_MS = 15 * 60_000

/**
 * A pending download, persisted as JSON until it is uploaded or given up on:
 * just enough of the WhatsApp message to fetch (and re-request) the file.
 */
const MediaJob = z.strictObject({
  accountId: AccountId,
  chatId: z.string().min(1),
  messageId: z.string().min(1),
  key: z.strictObject({
    remoteJid: z.string().min(1),
    fromMe: z.boolean(),
    id: z.string().min(1),
    participant: z.string().nullable(),
  }),
  /** Base64 `proto.Message` holding only the media part. */
  content: z.string().min(1),
  /** Jobs persisted before this field existed are treated as history: the cautious choice. */
  origin: z.enum(LANES).default('history'),
})
export type MediaJob = z.infer<typeof MediaJob>

export function mediaJob(
  accountId: AccountId,
  chatId: string,
  message: WAMessage,
  content: proto.IMessage,
  origin: MediaJob['origin'],
): MediaJob | null {
  const { remoteJid, id, fromMe, participant } = message.key
  if (!remoteJid || !id) return null
  return {
    accountId,
    chatId,
    messageId: id,
    key: { remoteJid, id, fromMe: fromMe === true, participant: participant ?? null },
    content: Buffer.from(proto.Message.encode(content).finish()).toString('base64'),
    origin,
  }
}

export const jobMessage = (job: MediaJob): WAMessage => ({
  key: job.key,
  message: proto.Message.decode(Buffer.from(job.content, 'base64')),
})

const BoomLike = z.object({ output: z.object({ statusCode: z.number() }) })
/** The status code of a Boom, Baileys' error type: an HTTP status or a disconnect reason. */
export const boomStatus = (error: unknown) => {
  const parsed = BoomLike.safeParse(error)
  return parsed.success ? parsed.data.output.statusCode : null
}

/**
 * What WhatsApp's CDN answers for an expired file (403 once the signed URL has lapsed, which is
 * what production sees), and the phone for one it no longer has.
 */
const GONE_STATUSES = new Set([403, 404, 410])

/** Expired and not (or no longer) recoverable from the phone: retrying cannot bring it back. */
export class MediaGone extends Error {
  constructor(readonly status: number) {
    super(`media gone (${status})`)
  }
}

/**
 * Downloads the file. When the CDN copy of a live message's file has expired, asks the phone once
 * to re-upload it. History media is never re-requested: an import can hold a thousand expired
 * files, and each request wakes the phone. Baileys' own `reuploadRequest` hook never fires: it
 * reads `error.status`, while its Boom errors carry the status in `output.statusCode`.
 */
export async function downloadWithReupload(
  job: MediaJob,
  fetch: (message: WAMessage) => Promise<Readable>,
  /** Null without a connected socket: the request goes through the phone. */
  reupload: ((message: WAMessage) => Promise<WAMessage>) | null,
): Promise<Readable> {
  const message = jobMessage(job)
  try {
    return await fetch(message)
  } catch (error) {
    const status = boomStatus(error)
    if (status === null || !GONE_STATUSES.has(status)) throw error
    if (job.origin === 'history') throw new MediaGone(status)
    if (!reupload) throw error
  }
  try {
    return await fetch(await reupload(message))
  } catch (error) {
    const status = boomStatus(error)
    throw status !== null && GONE_STATUSES.has(status) ? new MediaGone(status) : error
  }
}

export const fetchMedia = (message: WAMessage) => downloadMediaMessage(message, 'stream', {})

export type Download = (job: MediaJob) => Promise<Readable>
/** Returns the HTTP status, or null on a network error. */
export type Upload = (job: MediaJob, file: Blob) => Promise<number | null>

class TooLarge extends Error {}

/** Counts bytes through the stream and fails it past the cap. */
function sizeLimit() {
  let total = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length
      callback(total > MAX_MEDIA_BYTES ? new TooLarge() : null, chunk)
    },
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms)
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/**
 * Durable, process-wide media archiving. Jobs live in
 * `DATA_DIR/media/<accountId>/<id>.json` from before their message is queued
 * for delivery until the upload succeeds or fails for good, so a restart
 * resumes them; each file is spooled to `<id>.part` beside it.
 */
export class MediaQueue {
  private active = 0
  private readonly slots: (() => void)[] = []
  /** Jobs scheduled in this process, so a message seen twice is fetched once. */
  private readonly scheduled = new Set<string>()
  private readonly abort = new AbortController()

  constructor(
    private readonly dir: string,
    private readonly download: Download,
    private readonly upload: Upload,
    private readonly log: Logger,
    private readonly retryDelayMs: (attempt: number) => number = backoffMs,
  ) {}

  private paths(job: Pick<MediaJob, 'accountId' | 'chatId' | 'messageId'>) {
    const id = createHash('sha256').update(`${job.chatId}|${job.messageId}`).digest('hex')
    const base = path.join(this.dir, job.accountId, id)
    return { id: `${job.accountId}/${id}`, json: `${base}.json`, part: `${base}.part` }
  }

  /** Persists a job; call before its message is queued so a crash cannot lose it. */
  async add(job: MediaJob) {
    const { json } = this.paths(job)
    await mkdir(path.dirname(json), { recursive: true, mode: 0o700 })
    await writeFile(`${json}.tmp`, JSON.stringify(job), { mode: 0o600 })
    await rename(`${json}.tmp`, json)
  }

  /** Runs a persisted job once `ready` resolves (its message reached the Worker). */
  schedule(job: MediaJob, ready: Promise<void>) {
    const { id } = this.paths(job)
    if (this.scheduled.has(id)) return
    this.scheduled.add(id)
    void ready
      .then(() => this.withSlot(() => this.run(job)))
      .catch((error: unknown) =>
        this.log.warn({ accountId: job.accountId, err: describeError(error) }, 'media job failed'),
      )
      .finally(() => this.scheduled.delete(id))
  }

  /** Schedules every job left on disk by an earlier run. */
  async resume(ready: (accountId: AccountId) => Promise<void>) {
    const jobs: MediaJob[] = []
    for (const account of await readdir(this.dir).catch(() => [])) {
      const dir = path.join(this.dir, account)
      for (const name of await readdir(dir).catch(() => [])) {
        const file = path.join(dir, name)
        const job = name.endsWith('.json')
          ? await readFile(file, 'utf8')
              .then((raw) => MediaJob.safeParse(JSON.parse(raw)).data)
              .catch(() => undefined)
          : undefined
        // Partial downloads and writes from before the restart are cleared before anything runs.
        if (job?.accountId === account) jobs.push(job)
        else await rm(file, { force: true })
      }
    }
    for (const job of jobs) this.schedule(job, ready(job.accountId))
    if (jobs.length > 0) this.log.info({ jobs: jobs.length }, 'resuming media downloads')
  }

  /** Deletes every pending job of an account; a transfer in flight then fails and is dropped. */
  forget(accountId: AccountId) {
    return rm(path.join(this.dir, accountId), { recursive: true, force: true })
  }

  /** Aborts transfers in flight; their jobs stay on disk for the next start. */
  stop() {
    this.abort.abort()
    for (const release of this.slots.splice(0)) release()
  }

  private async withSlot(work: () => Promise<void>) {
    if (this.active >= CONCURRENCY) await new Promise<void>((resolve) => this.slots.push(resolve))
    if (this.abort.signal.aborted) return
    this.active++
    try {
      await work()
    } finally {
      this.active--
      this.slots.shift()?.()
    }
  }

  private async run(job: MediaJob) {
    const paths = this.paths(job)
    const context = { accountId: job.accountId, messageId: job.messageId }
    try {
      if (!(await this.fetchToDisk(job, paths.part))) return this.finish(paths)
      // The Worker can be unavailable for hours (an outage, an exhausted database quota), so
      // failures to reach it retry for as long as it takes. Only "the event is not stored yet"
      // (409) is bounded: the event may have been refused for good.
      let notStored = 0
      for (let attempt = 1; ; attempt++) {
        if (this.abort.signal.aborted) return
        const status = await this.upload(job, await openAsBlob(paths.part))
        if (status !== null && status >= 200 && status < 300) return this.finish(paths)
        const unavailable = status === null || status === 401 || status === 429 || status >= 500
        if (status === 409 ? ++notStored >= NOT_STORED_ATTEMPTS : !unavailable) {
          // Anything else 4xx (410 deleted, 413, 422) is final.
          this.log.info({ ...context, status }, 'media not stored')
          return this.finish(paths)
        }
        await sleep(this.retryDelayMs(attempt), this.abort.signal)
      }
    } finally {
      await rm(paths.part, { force: true })
    }
  }

  private async finish(paths: { json: string; part: string }) {
    if (this.abort.signal.aborted) return
    await rm(paths.json, { force: true })
  }

  /** True once the whole file is in `part`; false when it is unavailable or too large. */
  private async fetchToDisk(job: MediaJob, part: string): Promise<boolean> {
    const context = { accountId: job.accountId, messageId: job.messageId }
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
      if (this.abort.signal.aborted) return false
      try {
        const stream = await withTimeout(this.download(job), OPEN_TIMEOUT_MS)
        await pipeline(stream, sizeLimit(), createWriteStream(part, { mode: 0o600 }), {
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]),
        })
        return true
      } catch (error) {
        if (error instanceof TooLarge) {
          this.log.info(context, 'media skipped: over the size cap')
          return false
        }
        if (error instanceof MediaGone || attempt === DOWNLOAD_ATTEMPTS) {
          // Old media is often gone from WhatsApp's servers and the phone; that is expected.
          const status = error instanceof MediaGone ? error.status : boomStatus(error)
          this.log.info({ ...context, status, err: describeError(error) }, 'media unavailable')
          return false
        }
        await sleep(this.retryDelayMs(attempt), this.abort.signal)
      }
    }
    return false
  }
}
