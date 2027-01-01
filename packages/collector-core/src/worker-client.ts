import {
  type AccountId,
  type IngestEvent,
  type IngestRequest,
  type SyncRequest,
  SyncResponse,
} from '@bridge/shared'
import { z } from 'zod'
import { describeError } from './log'
import type { SendOutcome } from './outbox'

const REQUEST_TIMEOUT_MS = 30_000
const MEDIA_UPLOAD_TIMEOUT_MS = 10 * 60_000

export type SyncResult =
  | { ok: true; response: SyncResponse }
  | { ok: false; status: number | null; reason: string }

/**
 * Only the Worker's answers about the batch itself are final. Anything else
 * (a 401 during token rotation, a 403/404 from a misrouted hostname or
 * Cloudflare, 429, 5xx) must be retried, or the events would be set aside.
 */
const REJECTING_STATUSES = new Set([400, 413, 422])

export function classifyIngestStatus(status: number): SendOutcome {
  if (status >= 200 && status < 300) return { result: 'delivered' }
  if (REJECTING_STATUSES.has(status)) return { result: 'rejected', status }
  return { result: 'retry', reason: `http ${status}` }
}

export class WorkerClient {
  constructor(
    private readonly origin: string,
    private readonly token: string,
  ) {}

  private fetch(pathname: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS) {
    const timeout = AbortSignal.timeout(timeoutMs)
    return fetch(new URL(pathname, this.origin), {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${this.token}` },
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    })
  }

  async sync(request: SyncRequest, signal: AbortSignal): Promise<SyncResult> {
    try {
      const response = await this.fetch('/collector/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        return { ok: false, status: response.status, reason: `http ${response.status}` }
      }
      const parsed = SyncResponse.safeParse(await response.json())
      return parsed.success
        ? { ok: true, response: parsed.data }
        : { ok: false, status: response.status, reason: 'invalid sync response' }
    } catch (error) {
      return { ok: false, status: null, reason: describeError(error).message }
    }
  }

  async ingest(
    accountId: AccountId,
    events: IngestEvent[],
    signal: AbortSignal,
  ): Promise<SendOutcome> {
    const body: IngestRequest = { accountId, events }
    try {
      const response = await this.fetch('/collector/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      await response.body?.cancel()
      return classifyIngestStatus(response.status)
    } catch (error) {
      return { result: 'retry', reason: describeError(error).message }
    }
  }

  /** Returns the HTTP status, or null on a network error. The file is streamed, not buffered. */
  async putMedia(target: MediaTarget, file: Blob): Promise<number | null> {
    try {
      // A Blob body carries its length, which the Worker requires before reading anything.
      const response = await this.fetch(
        mediaPath(target),
        { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: file },
        MEDIA_UPLOAD_TIMEOUT_MS,
      )
      await response.body?.cancel()
      return response.status
    } catch {
      return null
    }
  }

  /** Opens a multipart upload of a file of `size` bytes (on-demand platforms only). */
  createUpload(target: MediaTarget, size: number): Promise<UploadResult<string>> {
    return this.uploadCall(
      `${mediaPath(target)}/uploads`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ size }),
      },
      (body) => UploadCreated.parse(body).uploadId,
    )
  }

  /** Uploads one part; resolves with its etag. */
  putPart(
    target: MediaTarget,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<UploadResult<string>> {
    return this.uploadCall(
      `${uploadPath(target, uploadId)}/parts/${partNumber}`,
      { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes },
      (body) => PartUploaded.parse(body).etag,
      MEDIA_UPLOAD_TIMEOUT_MS,
    )
  }

  /** The Worker checks the assembled file against the size declared when it was created. */
  completeUpload(
    target: MediaTarget,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<UploadResult<null>> {
    return this.uploadCall(
      `${uploadPath(target, uploadId)}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts }),
      },
      () => null,
    )
  }

  abortUpload(target: MediaTarget, uploadId: string): Promise<UploadResult<null>> {
    return this.uploadCall(uploadPath(target, uploadId), { method: 'DELETE' }, () => null)
  }

  private async uploadCall<T>(
    pathname: string,
    init: RequestInit,
    read: (body: unknown) => T,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<UploadResult<T>> {
    try {
      const response = await this.fetch(pathname, init, timeoutMs)
      if (!response.ok) {
        await response.body?.cancel()
        return { ok: false, status: response.status }
      }
      return { ok: true, value: read(await response.json()) }
    } catch {
      return { ok: false, status: null }
    }
  }
}

export type MediaTarget = { accountId: AccountId; chatId: string; messageId: string }

/** `status` is null on a network error or an unreadable answer. */
export type UploadResult<T> = { ok: true; value: T } | { ok: false; status: number | null }

const UploadCreated = z.object({ uploadId: z.string().min(1) })
const PartUploaded = z.object({ etag: z.string().min(1) })

const mediaPath = ({ accountId, chatId, messageId }: MediaTarget) =>
  ['/collector/media', accountId, chatId, messageId]
    .map((part, index) => (index === 0 ? part : encodeURIComponent(part)))
    .join('/')

const uploadPath = (target: MediaTarget, uploadId: string) =>
  `${mediaPath(target)}/uploads/${encodeURIComponent(uploadId)}`
