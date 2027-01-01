import { env } from 'cloudflare:workers'
import {
  type AccountId,
  MEDIA_CACHE_SECONDS,
  MEDIA_REQUEST_MAX_AGE_SECONDS,
  type MediaReport,
  SyncResponse,
} from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { nowSeconds } from '../src/context'
import {
  collectorRequest,
  declared,
  ingest,
  mcpCall,
  message,
  PNG,
  postJson,
  signIn,
  sync,
  uploadMedia,
  userClient,
} from './helpers'

const CHAT = 'user:42'
// A real JPEG's first bytes, base64: what Telegram's expanded stripped thumbnails look like.
const THUMBNAIL = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDA=='

const tg = (email: string) => userClient(email, 'telegram')

async function account(email: string) {
  const { accountId } = await signIn(email)
  await tg(email).link.pair.$post({ json: { phone: null } })
  await ingest(
    accountId,
    ['a', 'b', 'c'].map((messageId) =>
      message({
        chatId: CHAT,
        messageId,
        type: 'image',
        media: { ...declared('image/png', 120 * 1024 * 1024), thumbnail: THUMBNAIL },
      }),
    ),
    'telegram',
  )
  return accountId
}

const params = (messageId: string) => ({ param: { chatId: CHAT, messageId } })
async function state(email: string, messageId: string) {
  const response = await tg(email).media[':chatId'][':messageId'].state.$get(params(messageId))
  if (response.status !== 200) throw new Error(`state: ${response.status}`)
  return (await response.json()).media
}
const ask = (email: string, messageId: string) =>
  tg(email).media[':chatId'][':messageId'].request.$post(params(messageId))

/** What the Worker asks a connected Telegram collector to fetch. */
async function requested(accountId: AccountId, reports: MediaReport[] = []) {
  const session = {
    accountId,
    state: 'connected' as const,
    qr: null,
    pairingCode: null,
    prompt: null,
  }
  const response = await sync([session], [], reports, 'telegram')
  expect(response.status).toBe(200)
  const { accounts } = SyncResponse.parse(await response.json())
  return accounts.find((a) => a.accountId === accountId)?.mediaRequests ?? []
}

const setUpdatedAt = (accountId: AccountId, messageId: string, at: number) =>
  env.DB.prepare('UPDATE media_requests SET updated_at = ? WHERE account_id = ? AND message_id = ?')
    .bind(at, accountId, messageId)
    .run()

it('on WhatsApp, refuses requests and multipart uploads: files are stored eagerly', async () => {
  const email = 'eager@example.com'
  const { accountId } = await signIn(email)
  await ingest(accountId, [
    message({ chatId: 'c', messageId: 'm', type: 'image', media: declared('image/png') }),
  ])
  const api = userClient(email).media[':chatId'][':messageId']
  expect((await api.request.$post({ param: { chatId: 'c', messageId: 'm' } })).status).toBe(409)
  expect((await postJson(`/media/${accountId}/c/m/uploads`, { size: 10 })).status).toBe(404)
  expect(await env.DB.prepare('SELECT count(*) AS n FROM media_requests').first('n')).toBe(0)

  // Uploaded by a Worker that predates media_stored_at: still stored on an eager platform.
  expect((await uploadMedia(accountId, 'c', 'm', PNG)).status).toBe(200)
  await env.DB.prepare('UPDATE messages SET media_stored_at = NULL WHERE account_id = ?')
    .bind(accountId)
    .run()
  const file = await api.$get({ param: { chatId: 'c', messageId: 'm' } })
  expect(file.status).toBe(200)
  await file.body?.cancel()
})

it('takes a WhatsApp collector that predates on-demand media, both ways', async () => {
  const { accountId } = await signIn('old-collector@example.com')
  await userClient('old-collector@example.com').link.pair.$post({ json: { phone: null } })
  // Byte for byte what the collector on main sends: no thumbnail, no mediaReports.
  const media = {
    mime: 'image/png',
    size: 12,
    fileName: null,
    width: 1,
    height: 1,
    durationSeconds: null,
    voiceNote: null,
  }
  const ingested = await postJson('/ingest', {
    accountId,
    events: [{ ...message({ chatId: 'c', messageId: 'old', type: 'image' }), media }],
  })
  expect(ingested.status).toBe(200)
  const synced = await postJson('/sync', { sessions: [], outcomes: [] })
  expect(synced.status).toBe(200)
  const { accounts } = (await synced.json()) as { accounts: Record<string, unknown>[] }
  // Its strict parse knows exactly these keys.
  expect(Object.keys(accounts.find((a) => a.accountId === accountId) ?? {}).sort()).toEqual([
    'accountId',
    'answer',
    'outgoing',
    'pairing',
    'wantLinked',
  ])
})

it('hands a request to the collector, records its progress and failure, and expires it', async () => {
  const email = 'requests@example.com'
  const accountId = await account(email)
  expect(await state(email, 'a')).toMatchObject({
    availability: 'on_demand',
    thumbnail: THUMBNAIL,
    request: null,
  })
  expect(await requested(accountId)).toEqual([])

  expect((await ask(email, 'a')).status).toBe(200)
  const [first] = await requested(accountId)
  expect(first).toEqual({ chatId: CHAT, messageId: 'a', requestedAt: expect.any(Number) })
  if (!first) throw new Error('not requested')
  // Asking again while it is open changes nothing.
  await ask(email, 'a')
  expect(await requested(accountId)).toEqual([first])

  const report = { accountId, chatId: CHAT, messageId: 'a', requestedAt: first.requestedAt }
  await requested(accountId, [
    { ...report, status: 'downloading', receivedBytes: 34, totalBytes: 120 },
    // For a request that was replaced: ignored.
    { ...report, requestedAt: first.requestedAt - 1, status: 'failed', reason: 'download_failed' },
  ])
  expect((await state(email, 'a')).request).toEqual({
    status: 'downloading',
    receivedBytes: 34,
    totalBytes: 120,
  })

  expect(
    await requested(accountId, [{ ...report, status: 'failed', reason: 'not_found' }]),
  ).toEqual([])
  expect((await state(email, 'a')).request).toEqual({
    status: 'failed',
    reason: 'not_found',
  })
  // A retry is a new request.
  await ask(email, 'a')
  const [retry] = await requested(accountId)
  expect(retry?.requestedAt).toBeGreaterThan(first.requestedAt)

  // No word from the collector for too long: dropped, so an outage never ends in a download storm.
  await setUpdatedAt(accountId, 'a', nowSeconds() - MEDIA_REQUEST_MAX_AGE_SECONDS)
  expect(await requested(accountId)).toEqual([])
  expect((await state(email, 'a')).request).toEqual({ status: 'failed', reason: 'timed_out' })
  await ask(email, 'a')
  expect(await requested(accountId)).toHaveLength(1)
})

it('lists at most two requests per account, oldest first', async () => {
  const email = 'queue@example.com'
  const accountId = await account(email)
  for (const messageId of ['c', 'a', 'b']) {
    await ask(email, messageId)
    await env.DB.prepare(
      'UPDATE media_requests SET requested_at = requested_at - 10 WHERE message_id != ?',
    )
      .bind(messageId)
      .run()
  }
  expect((await requested(accountId)).map((request) => request.messageId)).toEqual(['c', 'a'])

  // Waiting in the queue is not collector silence: a queued request is kept fresh by each sync.
  const almostStale = nowSeconds() - MEDIA_REQUEST_MAX_AGE_SECONDS + 30
  for (const messageId of ['c', 'b']) await setUpdatedAt(accountId, messageId, almostStale)
  await requested(accountId)
  const updatedAt = async (messageId: string) =>
    env.DB.prepare('SELECT updated_at FROM media_requests WHERE account_id = ? AND message_id = ?')
      .bind(accountId, messageId)
      .first('updated_at')
  expect(await updatedAt('b')).toBeGreaterThanOrEqual(nowSeconds() - 1)
  // A listed request only stays fresh through the collector's reports.
  expect(await updatedAt('c')).toBe(almostStale)
})

it('stores a completed upload for a day, and fetches it again once missing or expired', async () => {
  const email = 'cache@example.com'
  const accountId = await account(email)
  await ask(email, 'a')
  expect((await uploadMedia(accountId, CHAT, 'a', PNG)).status).toBe(200)
  expect(await requested(accountId)).toEqual([])
  expect(await state(email, 'a')).toMatchObject({
    availability: 'stored',
    size: PNG.byteLength,
    request: null,
  })
  // Stored: asking again is a no-op.
  await ask(email, 'a')
  expect(await requested(accountId)).toEqual([])

  const storedAt = env.DB.prepare(
    'UPDATE messages SET media_stored_at = ? WHERE account_id = ? AND message_id = ?',
  )
  await storedAt.bind(nowSeconds() - MEDIA_CACHE_SECONDS, accountId, 'a').run()
  expect((await state(email, 'a')).availability).toBe('on_demand')

  // D1 says stored, R2 has nothing: the file is forgotten rather than served broken.
  await storedAt.bind(nowSeconds(), accountId, 'a').run()
  const key = await env.DB.prepare(
    'SELECT media_key FROM messages WHERE account_id = ? AND message_id = ?',
  )
    .bind(accountId, 'a')
    .first('media_key')
  await env.MEDIA.delete(String(key))
  const file = await tg(email).media[':chatId'][':messageId'].$get(params('a'))
  expect(file.status).toBe(404)
  expect((await state(email, 'a')).availability).toBe('on_demand')
})

it('takes large files in parts, checked against the declared size', async () => {
  const email = 'multipart@example.com'
  const accountId = await account(email)
  await ingest(
    accountId,
    [message({ chatId: CHAT, messageId: 'text', text: 'no file' })],
    'telegram',
  )
  const base = `/media/${accountId}/${encodeURIComponent(CHAT)}`
  const create = (messageId: string, size: number) =>
    postJson(`${base}/${messageId}/uploads`, { size }, 'telegram')

  expect((await create('a', 2 * 1024 * 1024 * 1024 + 1)).status).toBe(400)
  expect((await create('missing', 10)).status).toBe(409)
  expect((await create('text', 10)).status).toBe(422)

  const first = new Uint8Array(5 * 1024 * 1024).fill(1)
  const last = new Uint8Array([2, 3, 4])
  const size = first.byteLength + last.byteLength
  const upload = async (declaredSize = size) => {
    const created = await create('a', declaredSize)
    expect(created.status).toBe(200)
    const { uploadId } = (await created.json()) as { uploadId: string }
    const path = `${base}/a/uploads/${encodeURIComponent(uploadId)}`
    const parts = []
    for (const [index, bytes] of [first, last].entries()) {
      const put = await collectorRequest(
        `${path}/parts/${index + 1}`,
        { method: 'PUT', headers: { 'content-length': String(bytes.byteLength) }, body: bytes },
        'telegram',
      )
      expect(put.status).toBe(200)
      const { etag } = (await put.json()) as { etag: string }
      parts.push({ partNumber: index + 1, etag })
    }
    return { path, parts }
  }

  // Declared one size, sent another.
  const wrong = await upload(size + 1)
  const mismatch = await postJson(`${wrong.path}/complete`, { parts: wrong.parts }, 'telegram')
  expect(mismatch.status).toBe(400)
  expect((await state(email, 'a')).availability).toBe('on_demand')

  const aborted = await upload()
  const abort = await collectorRequest(aborted.path, { method: 'DELETE' }, 'telegram')
  expect(abort.status).toBe(200)
  expect(
    (await postJson(`${aborted.path}/complete`, { parts: aborted.parts }, 'telegram')).status,
  ).toBe(400)

  await ask(email, 'a')
  const right = await upload()
  expect(
    (await postJson(`${right.path}/complete`, { parts: right.parts }, 'telegram')).status,
  ).toBe(200)
  expect(await state(email, 'a')).toMatchObject({ availability: 'stored', size, request: null })
  expect(await requested(accountId)).toEqual([])
  const file = await tg(email).media[':chatId'][':messageId'].$get(params('a'), {
    headers: { range: 'bytes=-3' },
  })
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(last)
})

it('get_media fetches an on-demand file, waiting for the collector', async () => {
  const email = 'mcp-fetch@example.com'
  const accountId = await account(email)
  await ingest(
    accountId,
    [
      message({
        chatId: CHAT,
        messageId: 'small',
        type: 'image',
        media: declared('image/png', PNG.byteLength),
      }),
      message({ chatId: CHAT, messageId: 'clip', type: 'video', media: declared('video/mp4', 10) }),
    ],
    'telegram',
  )
  const get = (messageId: string) =>
    mcpCall(email, 'get_media', { chat_id: CHAT, message_id: messageId }, 'telegram')

  // Files get_media could not return anyway point to the web app, without fetching anything.
  for (const messageId of ['a', 'clip']) {
    const result = (await get(messageId)).result
    expect(result?.isError).toBe(false)
    expect(result?.content[0]?.text).toContain('web app')
  }
  expect(await requested(accountId)).toEqual([])

  const call = get('small')
  let [request] = await requested(accountId)
  while (!request) [request] = await requested(accountId)
  expect(request.messageId).toBe('small')
  expect((await uploadMedia(accountId, CHAT, 'small', PNG)).status).toBe(200)
  expect((await call).result).toEqual({
    content: [{ type: 'image', mimeType: 'image/png', data: btoa(String.fromCharCode(...PNG)) }],
    isError: false,
  })
})

it('get_media asks the agent to call again when the file is not ready in time', async () => {
  const email = 'mcp-wait@example.com'
  const accountId = await account(email)
  await ingest(
    accountId,
    [
      message({
        chatId: CHAT,
        messageId: 'slow',
        type: 'image',
        media: declared('image/png', 1000),
      }),
    ],
    'telegram',
  )
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    let settled = false
    const call = mcpCall(
      email,
      'get_media',
      { chat_id: CHAT, message_id: 'slow' },
      'telegram',
    ).finally(() => {
      settled = true
    })
    // Each turn lets the tool's D1 read finish before the next wait is skipped.
    for (let turn = 0; turn < 200 && !settled; turn++) {
      await env.DB.prepare('SELECT 1').first()
      await vi.advanceTimersByTimeAsync(1000)
    }
    const result = (await call).result
    expect(result?.isError).toBe(false)
    expect(result?.content[0]?.text).toMatch(/still being fetched.*call get_media again/i)
  } finally {
    vi.useRealTimers()
  }
  expect(await requested(accountId)).toHaveLength(1)
})
