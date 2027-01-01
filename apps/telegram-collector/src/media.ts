import {
  backoffMs,
  describeError,
  type Logger,
  sleep,
  type WorkerClient,
} from '@bridge/collector-core'
import {
  type AccountId,
  MAX_MEDIA_PARTS,
  MAX_ON_DEMAND_BYTES,
  MEDIA_PART_BYTES,
  type MediaFailure,
  type MediaReport,
  type MediaRequest,
} from '@bridge/shared'

/** What a collector may report; `timed_out` is the Worker's own. */
export type Failure = Exclude<MediaFailure, 'timed_out'>

export class MediaError extends Error {
  constructor(readonly reason: Failure) {
    super(reason)
  }
}

/** A file ready to stream: its exact size and its bytes, in order. */
export type OpenedFile = { size: number; chunks: AsyncIterable<Uint8Array> }

/** Opens the file of a request's message, with a fresh file reference; throws a MediaError. */
export type OpenFile = (request: MediaRequest, signal: AbortSignal) => Promise<OpenedFile>

type Uploader = Pick<
  WorkerClient,
  'putMedia' | 'createUpload' | 'putPart' | 'completeUpload' | 'abortUpload'
>

const PART_ATTEMPTS = 3

/**
 * Cuts a stream of chunks of any size into parts of exactly `partBytes` (the last may be
 * shorter), holding at most one part in memory.
 */
export async function* slices(
  chunks: AsyncIterable<Uint8Array>,
  partBytes: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  let part = new Uint8Array(partBytes)
  let filled = 0
  for await (const chunk of chunks) {
    let offset = 0
    while (offset < chunk.length) {
      const take = Math.min(partBytes - filled, chunk.length - offset)
      part.set(chunk.subarray(offset, offset + take), filled)
      filled += take
      offset += take
      if (filled === partBytes) {
        yield part
        part = new Uint8Array(partBytes)
        filled = 0
      }
    }
  }
  if (filled > 0) yield part.slice(0, filled)
}

/** Counts the bytes going through, and stops the stream once `signal` aborts. */
async function* counted(
  chunks: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  onBytes: (received: number) => void,
) {
  let received = 0
  for await (const chunk of chunks) {
    if (signal.aborted) throw new MediaError('download_failed')
    received += chunk.length
    onBytes(received)
    yield chunk
  }
}

/**
 * Streams a file to the Worker: one PUT when it fits in a part, else a multipart upload of
 * `MEDIA_PART_BYTES` parts that is aborted if anything fails. Never more than a part in memory.
 */
export async function upload(
  client: Uploader,
  target: { accountId: AccountId; chatId: string; messageId: string },
  file: OpenedFile,
  signal: AbortSignal,
  onBytes: (received: number) => void,
) {
  if (file.size > MAX_ON_DEMAND_BYTES) throw new MediaError('too_large')
  if (Math.ceil(file.size / MEDIA_PART_BYTES) > MAX_MEDIA_PARTS) throw new MediaError('too_large')
  const stream = counted(file.chunks, signal, onBytes)
  if (file.size <= MEDIA_PART_BYTES) {
    const parts: Uint8Array<ArrayBuffer>[] = []
    for await (const part of slices(stream, MEDIA_PART_BYTES)) parts.push(part)
    const bytes = parts[0] ?? new Uint8Array(0)
    if (parts.length > 1 || bytes.length !== file.size) throw new MediaError('download_failed')
    const status = await client.putMedia(target, new Blob([bytes]))
    if (status === null || status < 200 || status >= 300) throw new MediaError('upload_failed')
    return
  }
  const created = await client.createUpload(target, file.size)
  if (!created.ok) throw new MediaError('upload_failed')
  const uploadId = created.value
  try {
    const etags: { partNumber: number; etag: string }[] = []
    let total = 0
    for await (const part of slices(stream, MEDIA_PART_BYTES)) {
      const partNumber = etags.length + 1
      etags.push({
        partNumber,
        etag: await putPart(client, target, uploadId, partNumber, part, signal),
      })
      total += part.length
    }
    if (total !== file.size) throw new MediaError('download_failed')
    const completed = await client.completeUpload(target, uploadId, etags)
    if (!completed.ok) throw new MediaError('upload_failed')
  } catch (error) {
    await client.abortUpload(target, uploadId)
    throw error
  }
}

async function putPart(
  client: Uploader,
  target: { accountId: AccountId; chatId: string; messageId: string },
  uploadId: string,
  partNumber: number,
  part: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  for (let attempt = 1; ; attempt++) {
    const result = await client.putPart(target, uploadId, partNumber, part)
    if (result.ok) return result.value
    // A 4xx is the Worker refusing the upload; retrying would not change its mind.
    const transient = result.status === null || result.status === 429 || result.status >= 500
    if (!transient || attempt >= PART_ATTEMPTS || signal.aborted) {
      throw new MediaError('upload_failed')
    }
    await sleep(backoffMs(attempt), signal)
  }
}

type Job = {
  accountId: AccountId
  request: MediaRequest
  abort: AbortController
  state:
    | { status: 'downloading'; receivedBytes: number; totalBytes: number | null }
    | { status: 'failed'; reason: Failure }
    | { status: 'done' }
}

const jobKey = (accountId: AccountId, { chatId, messageId, requestedAt }: MediaRequest) =>
  JSON.stringify([accountId, chatId, messageId, requestedAt])

/**
 * Fetches files on demand. It converges on the requests each sync lists: a new one starts, one
 * no longer listed is dropped (its upload aborted). Each listed request's state goes back in
 * the next sync, until it is done (the upload completing ends it) or the Worker stops listing it.
 */
export class MediaFetcher {
  private readonly jobs = new Map<string, Job>()

  constructor(
    private readonly client: Uploader,
    private readonly log: Logger,
  ) {}

  /** `open` is null while the account is not connected: its requests then wait. */
  sync(accountId: AccountId, requests: MediaRequest[], open: OpenFile | null) {
    const listed = new Set(requests.map((request) => jobKey(accountId, request)))
    for (const [key, job] of this.jobs) {
      if (job.accountId !== accountId || listed.has(key)) continue
      job.abort.abort()
      this.jobs.delete(key)
    }
    if (!open) return
    for (const request of requests) {
      const key = jobKey(accountId, request)
      if (this.jobs.has(key)) continue
      const job: Job = {
        accountId,
        request,
        abort: new AbortController(),
        state: { status: 'downloading', receivedBytes: 0, totalBytes: null },
      }
      this.jobs.set(key, job)
      void this.run(job, open)
    }
  }

  reports(): MediaReport[] {
    return [...this.jobs.values()].flatMap(({ accountId, request, state }): MediaReport[] => {
      const base = { accountId, ...request }
      if (state.status === 'downloading') return [{ ...base, ...state }]
      if (state.status === 'failed') return [{ ...base, status: 'failed', reason: state.reason }]
      return []
    })
  }

  forget(accountId: AccountId) {
    this.sync(accountId, [], null)
  }

  stop() {
    for (const job of this.jobs.values()) job.abort.abort()
    this.jobs.clear()
  }

  private async run(job: Job, open: OpenFile) {
    const { accountId, request, abort } = job
    const context = { accountId, messageId: request.messageId }
    try {
      const file = await open(request, abort.signal)
      job.state = { status: 'downloading', receivedBytes: 0, totalBytes: file.size }
      await upload(this.client, { accountId, ...request }, file, abort.signal, (receivedBytes) => {
        job.state = { status: 'downloading', receivedBytes, totalBytes: file.size }
      })
      job.state = { status: 'done' }
      this.log.info(context, 'media uploaded')
    } catch (error) {
      if (abort.signal.aborted) return
      const reason = error instanceof MediaError ? error.reason : 'download_failed'
      job.state = { status: 'failed', reason }
      this.log.warn({ ...context, reason, err: describeError(error) }, 'media request failed')
    }
  }
}
