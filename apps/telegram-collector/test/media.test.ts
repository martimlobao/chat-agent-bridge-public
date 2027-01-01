import { createLogger, type UploadResult } from '@bridge/collector-core'
import { MEDIA_PART_BYTES, type MediaRequest } from '@bridge/shared'
import { describe, expect, it, vi } from 'vitest'
import { MediaError, MediaFetcher, type OpenFile, slices, upload } from '../src/media'

const accountId = 'abcdefghijklmnopqrstuvwx'
const target = { accountId, chatId: 'user:1', messageId: '7' }

async function* chunked(total: number, chunk: number) {
  for (let sent = 0; sent < total; sent += chunk) {
    yield new Uint8Array(Math.min(chunk, total - sent)).fill(sent % 251)
  }
}

const collect = async <T>(items: AsyncIterable<T>) => {
  const all: T[] = []
  for await (const item of items) all.push(item)
  return all
}

/** A Worker that records every call and answers each with success unless told otherwise. */
function worker({ failPart }: { failPart?: number } = {}) {
  const calls: string[] = []
  const ok = <T>(value: T): UploadResult<T> => ({ ok: true, value })
  return {
    calls,
    client: {
      putMedia: vi.fn(async (_target: unknown, file: Blob) => {
        calls.push(`put ${file.size}`)
        return 200
      }),
      createUpload: vi.fn(async (_target: unknown, size: number) => {
        calls.push(`create ${size}`)
        return ok('U1')
      }),
      putPart: vi.fn(async (_t: unknown, _u: string, partNumber: number, bytes: Uint8Array) => {
        calls.push(`part ${partNumber} ${bytes.length}`)
        return partNumber === failPart ? { ok: false as const, status: 400 } : ok(`e${partNumber}`)
      }),
      completeUpload: vi.fn(async (_t: unknown, _u: string, parts: { partNumber: number }[]) => {
        calls.push(`complete ${parts.map((part) => part.partNumber).join(',')}`)
        return ok(null)
      }),
      abortUpload: vi.fn(async () => {
        calls.push('abort')
        return ok(null)
      }),
    },
  }
}

describe('slices', () => {
  it('cuts uneven chunks into exact parts, the last one short', async () => {
    const parts = await collect(slices(chunked(25, 7), 10))
    expect(parts.map((part) => part.length)).toEqual([10, 10, 5])
    const joined = Buffer.concat(parts)
    const expected = Buffer.concat(await collect(chunked(25, 7)))
    expect(joined.equals(expected)).toBe(true)
  })
})

describe('upload', () => {
  const signal = new AbortController().signal

  it('sends a file that fits in one part with a single PUT', async () => {
    const { client, calls } = worker()
    await upload(
      client,
      target,
      { size: 1000, chunks: chunked(1000, 300) },
      signal,
      () => undefined,
    )
    expect(calls).toEqual(['put 1000'])
  })

  it('streams a larger file in 16 MB parts, reporting progress', async () => {
    const { client, calls } = worker()
    const size = 2 * MEDIA_PART_BYTES + 5
    const progress: number[] = []
    await upload(client, target, { size, chunks: chunked(size, 512 * 1024) }, signal, (bytes) =>
      progress.push(bytes),
    )
    expect(calls).toEqual([
      `create ${size}`,
      `part 1 ${MEDIA_PART_BYTES}`,
      `part 2 ${MEDIA_PART_BYTES}`,
      'part 3 5',
      'complete 1,2,3',
    ])
    expect(progress.at(-1)).toBe(size)
  })

  it('aborts the upload when a part is refused, or the file is not the declared size', async () => {
    const refused = worker({ failPart: 2 })
    const size = 2 * MEDIA_PART_BYTES
    await expect(
      upload(
        refused.client,
        target,
        { size, chunks: chunked(size, 1 << 20) },
        signal,
        () => undefined,
      ),
    ).rejects.toEqual(new MediaError('upload_failed'))
    expect(refused.calls.at(-1)).toBe('abort')

    const short = worker()
    await expect(
      upload(
        short.client,
        target,
        { size, chunks: chunked(size - 1, 1 << 20) },
        signal,
        () => undefined,
      ),
    ).rejects.toEqual(new MediaError('download_failed'))
    expect(short.calls).not.toContain(`complete 1,2`)
    expect(short.calls.at(-1)).toBe('abort')
  })

  it('refuses files over the on-demand cap before downloading anything', async () => {
    const { client, calls } = worker()
    await expect(
      upload(
        client,
        target,
        { size: 3 * 1024 ** 3, chunks: chunked(0, 1) },
        signal,
        () => undefined,
      ),
    ).rejects.toEqual(new MediaError('too_large'))
    expect(calls).toEqual([])
  })
})

describe('MediaFetcher', () => {
  const request: MediaRequest = { chatId: 'user:1', messageId: '7', requestedAt: 100 }

  it('reports progress while listed, and drops a request the Worker stopped listing', async () => {
    const { client } = worker()
    const fetcher = new MediaFetcher(client, createLogger('silent'))
    let release: () => void = () => undefined
    const opened = vi.fn<OpenFile>(async (_request, signal) => ({
      size: 10,
      chunks: (async function* () {
        yield new Uint8Array(4)
        await new Promise<void>((resolve) => {
          release = resolve
        })
        if (signal.aborted) throw new Error('aborted')
        yield new Uint8Array(6)
      })(),
    }))
    fetcher.sync(accountId, [request], opened)
    fetcher.sync(accountId, [request], opened)
    await vi.waitFor(() =>
      expect(fetcher.reports()).toEqual([
        { status: 'downloading', accountId, ...request, receivedBytes: 4, totalBytes: 10 },
      ]),
    )
    expect(opened).toHaveBeenCalledTimes(1)

    fetcher.sync(accountId, [], opened)
    release()
    expect(fetcher.reports()).toEqual([])
    expect(client.putMedia).not.toHaveBeenCalled()
  })

  it('reports a failure until the Worker stops listing the request, and nothing once done', async () => {
    const { client } = worker()
    const fetcher = new MediaFetcher(client, createLogger('silent'))
    const missing: OpenFile = async () => {
      throw new MediaError('not_found')
    }
    fetcher.sync(accountId, [request], missing)
    await vi.waitFor(() =>
      expect(fetcher.reports()).toEqual([
        { status: 'failed', accountId, ...request, reason: 'not_found' },
      ]),
    )
    fetcher.sync(accountId, [request], missing)
    expect(fetcher.reports()).toHaveLength(1)

    const retried = { ...request, requestedAt: 200 }
    const found: OpenFile = async () => ({ size: 3, chunks: chunked(3, 3) })
    fetcher.sync(accountId, [retried], found)
    await vi.waitFor(() => expect(client.putMedia).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(fetcher.reports()).toEqual([]))
  })

  it('leaves requests waiting while the account is not connected', () => {
    const fetcher = new MediaFetcher(worker().client, createLogger('silent'))
    fetcher.sync(accountId, [request], null)
    expect(fetcher.reports()).toEqual([])
  })
})
