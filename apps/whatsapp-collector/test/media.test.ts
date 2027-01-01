import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createLogger } from '@bridge/collector-core'
import { MAX_MEDIA_BYTES } from '@bridge/shared'
import type { WAMessage } from '@whiskeysockets/baileys'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type Download,
  downloadWithReupload,
  jobMessage,
  MediaGone,
  type MediaJob,
  MediaQueue,
  mediaJob,
  type Upload,
} from '../src/media'

const log = createLogger('silent')
const accountId = 'abcdefghijklmnopqrstuvwx'
const message: WAMessage = {
  key: { remoteJid: '447700900202@s.whatsapp.net', id: 'M1', fromMe: false },
  message: { audioMessage: { mimetype: 'audio/ogg', url: 'https://mmg.whatsapp.net/x' } },
}

const job = (origin: MediaJob['origin'] = 'live'): MediaJob => {
  const created = mediaJob(
    accountId,
    'chat',
    message,
    { audioMessage: message.message?.audioMessage ?? null },
    origin,
  )
  if (!created) throw new Error('expected a job')
  return created
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'media-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const files = async () => readdir(path.join(dir, accountId)).catch(() => [])

/** A queue whose uploads answer with `statuses` in turn (then 200) and resolve `done` when settled. */
function queue(bytes: () => Readable, statuses: (number | null)[] = []) {
  const uploads: { status: number | null; body: Uint8Array }[] = []
  const downloaded: MediaJob[] = []
  let settle: () => void = () => undefined
  const done = new Promise<void>((resolve) => {
    settle = resolve
  })
  const download: Download = async (received) => {
    downloaded.push(received)
    return bytes()
  }
  const upload: Upload = async (_job, file) => {
    const status = statuses.shift() ?? 200
    uploads.push({ status, body: new Uint8Array(await file.arrayBuffer()) })
    if (status === 200 || (status !== null && status < 500 && status !== 409)) settle()
    return status
  }
  const media = new MediaQueue(dir, download, upload, log, () => 0)
  return { media, uploads, downloaded, done }
}

const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out')
}

describe('MediaQueue', () => {
  it('waits for the message, streams the file through disk, and forgets the job once stored', async () => {
    const { media, uploads, downloaded, done } = queue(
      () => Readable.from([Buffer.from('voice')]),
      [409],
    )
    let deliver: () => void = () => undefined
    const delivered = new Promise<void>((resolve) => {
      deliver = resolve
    })
    await media.add(job())
    media.schedule(job(), delivered)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(downloaded).toEqual([])

    deliver()
    await done
    await waitFor(async () => (await files()).length === 0)
    expect(uploads.map((upload) => upload.status)).toEqual([409, 200])
    expect(new TextDecoder().decode(uploads[1]?.body)).toBe('voice')
    expect(downloaded[0] && jobMessage(downloaded[0])).toMatchObject({
      key: { id: 'M1' },
      message: { audioMessage: { mimetype: 'audio/ogg' } },
    })
  })

  it('resumes jobs left on disk by a previous run and clears partial downloads', async () => {
    await queue(() => Readable.from([])).media.add(job())
    const [stored] = await files()
    await writeFile(path.join(dir, accountId, `${stored?.replace('.json', '')}.part`), 'partial')

    const restarted = queue(() => Readable.from([Buffer.from('again')]))
    await restarted.media.resume(async () => undefined)
    await restarted.done
    await waitFor(async () => (await files()).length === 0)
    expect(new TextDecoder().decode(restarted.uploads[0]?.body)).toBe('again')
  })

  it('resumes a job persisted before origins existed as history', async () => {
    const { origin: _, ...legacy } = job()
    await mkdir(path.join(dir, accountId))
    await writeFile(path.join(dir, accountId, 'legacy.json'), JSON.stringify(legacy))

    const restarted = queue(() => Readable.from([Buffer.from('old')]))
    await restarted.media.resume(async () => undefined)
    await restarted.done
    expect(restarted.downloaded.map((resumed) => resumed.origin)).toEqual(['history'])
  })

  it('keeps retrying while the Worker is unavailable, however long that lasts', async () => {
    const outage = queue(() => Readable.from([Buffer.from('x')]), Array<number>(40).fill(500))
    await outage.media.add(job())
    outage.media.schedule(job(), Promise.resolve())
    await outage.done
    await waitFor(async () => (await files()).length === 0)
    expect(outage.uploads).toHaveLength(41)
    expect(outage.uploads.at(-1)?.status).toBe(200)
  })

  it('gives up on final refusals and on files over the cap, without keeping the job', async () => {
    const refused = queue(() => Readable.from([Buffer.from('x')]), [410])
    await refused.media.add(job())
    refused.media.schedule(job(), Promise.resolve())
    await refused.done
    await waitFor(async () => (await files()).length === 0)

    const chunk = Buffer.alloc(1024 * 1024)
    const huge = queue(() =>
      Readable.from(
        (function* () {
          for (let sent = 0; sent <= MAX_MEDIA_BYTES; sent += chunk.length) yield chunk
        })(),
      ),
    )
    await huge.media.add(job())
    huge.media.schedule(job(), Promise.resolve())
    await waitFor(async () => (await files()).length === 0)
    expect(huge.uploads).toEqual([])

    const gone = queue(() => {
      throw new MediaGone(404)
    })
    await gone.media.add(job())
    gone.media.schedule(job(), Promise.resolve())
    await waitFor(async () => (await files()).length === 0)
    expect(gone.downloaded).toHaveLength(1)
  })
})

describe('downloadWithReupload', () => {
  const httpError = (status: number) =>
    Object.assign(new Error('Failed to fetch stream'), { output: { statusCode: status } })
  const fresh: WAMessage = { ...message, key: { ...message.key, id: 'FRESH' } }

  /** Fetches fail with `statuses` in turn (null succeeds); returns the outcome and the calls made. */
  async function attempt(
    statuses: (number | null)[],
    reupload: 'ok' | 'fails' | 'none',
    origin: MediaJob['origin'] = 'live',
  ) {
    const fetched: WAMessage[] = []
    const reuploads: WAMessage[] = []
    const outcome = await downloadWithReupload(
      job(origin),
      async (received) => {
        fetched.push(received)
        const status = statuses.shift()
        if (status) throw httpError(status)
        return Readable.from([])
      },
      reupload === 'none'
        ? null
        : async (received) => {
            reuploads.push(received)
            if (reupload === 'fails') throw httpError(408)
            return fresh
          },
    ).then(
      () => 'downloaded',
      (error: unknown) => (error instanceof MediaGone ? `gone ${error.status}` : 'failed'),
    )
    return { outcome, fetched: fetched.map((m) => m.key.id), reuploads: reuploads.length }
  }

  it('asks the phone for a fresh copy only when the CDN copy expired', async () => {
    expect(await attempt([403, null], 'ok')).toEqual({
      outcome: 'downloaded',
      fetched: ['M1', 'FRESH'],
      reuploads: 1,
    })
    expect(await attempt([500], 'ok')).toEqual({ outcome: 'failed', fetched: ['M1'], reuploads: 0 })
    expect(await attempt([404], 'none')).toEqual({
      outcome: 'failed',
      fetched: ['M1'],
      reuploads: 0,
    })
  })

  it('never asks the phone for history media: an expired file is gone for good', async () => {
    expect(await attempt([403], 'ok', 'history')).toEqual({
      outcome: 'gone 403',
      fetched: ['M1'],
      reuploads: 0,
    })
    expect(await attempt([500], 'ok', 'history')).toEqual({
      outcome: 'failed',
      fetched: ['M1'],
      reuploads: 0,
    })
  })

  it('ends for good when the file is still gone after a re-upload, but not when the phone fails', async () => {
    expect(await attempt([404, 404], 'ok')).toEqual({
      outcome: 'gone 404',
      fetched: ['M1', 'FRESH'],
      reuploads: 1,
    })
    expect(await attempt([404], 'fails')).toEqual({
      outcome: 'failed',
      fetched: ['M1'],
      reuploads: 1,
    })
  })
})
