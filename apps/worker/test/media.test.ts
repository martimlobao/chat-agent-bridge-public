import { env } from 'cloudflare:workers'
import { MAX_MEDIA_BYTES, type MediaInfo } from '@bridge/shared'
import { describe, expect, it } from 'vitest'
import { attachmentDisposition, parseRange } from '../src/media'
import { declared, ingest, message, PNG, signIn, uploadMedia, userClient } from './helpers'

const fetchMedia = (email: string, messageId: string, headers: Record<string, string> = {}) =>
  userClient(email).media[':chatId'][':messageId'].$get(
    { param: { chatId: 'c', messageId } },
    { headers },
  )

async function archive(
  accountId: string,
  messageId: string,
  type: 'image' | 'sticker' | 'video' | 'document',
  media: MediaInfo,
  bytes: Uint8Array,
) {
  await ingest(accountId, [message({ chatId: 'c', messageId, type, media })])
  expect((await uploadMedia(accountId, 'c', messageId, bytes)).status).toBe(200)
}

describe('media upload', () => {
  it('waits for the message, needs declared media, and streams only a declared length within the cap', async () => {
    const { accountId } = await signIn('upload@example.com')
    expect((await uploadMedia(accountId, 'c', 'img', PNG)).status).toBe(409)

    await ingest(accountId, [
      message({ chatId: 'c', messageId: 'img', type: 'image', media: declared('image/png') }),
      message({ chatId: 'c', messageId: 'plain', text: 'no file here' }),
    ])
    expect((await uploadMedia(accountId, 'c', 'plain', PNG)).status).toBe(422)
    expect((await uploadMedia(accountId, 'c', 'img', PNG, MAX_MEDIA_BYTES + 1)).status).toBe(413)
    expect((await uploadMedia(accountId, 'c', 'img', PNG, PNG.byteLength + 5)).status).toBe(400)
    expect(await env.MEDIA.list({ prefix: `media/${accountId}/` })).toMatchObject({ objects: [] })

    expect((await uploadMedia(accountId, 'c', 'img', PNG)).status).toBe(200)
    const stored = await env.DB.prepare(
      'SELECT media_size FROM messages WHERE account_id = ? AND message_id = ?',
    )
      .bind(accountId, 'img')
      .first('media_size')
    expect(stored).toBe(PNG.byteLength)
  })
})

describe('media serving', () => {
  it('serves allowlisted types inline and everything else as a safely named attachment', async () => {
    const email = 'serve@example.com'
    const { accountId } = await signIn(email)
    await signIn('stranger@example.com')
    const html = new TextEncoder().encode('<script>alert(1)</script>')
    await archive(accountId, 'img', 'image', declared('image/png'), PNG)
    await archive(accountId, 'svg', 'image', declared('image/svg+xml'), html)
    await archive(
      accountId,
      'doc',
      'document',
      { ...declared('text/html'), fileName: 'résumé "final".html' },
      html,
    )
    await archive(accountId, 'pdf', 'document', declared('image/png'), PNG)

    const image = await fetchMedia(email, 'img')
    expect(image.status).toBe(200)
    expect(Object.fromEntries(image.headers)).toMatchObject({
      'content-type': 'image/png',
      'content-disposition': 'inline',
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'accept-ranges': 'bytes',
    })
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG)

    for (const [id, name] of [
      ['svg', 'whatsapp-image'],
      ['pdf', 'whatsapp-document'],
    ] as const) {
      const response = await fetchMedia(email, id)
      expect(response.headers.get('content-type')).toBe('application/octet-stream')
      expect(response.headers.get('content-disposition')).toContain(`filename="${name}"`)
      await response.body?.cancel()
    }
    const doc = await fetchMedia(email, 'doc')
    expect(doc.headers.get('content-type')).toBe('application/octet-stream')
    expect(doc.headers.get('content-disposition')).toBe(
      `attachment; filename="r_sum_ _final_.html"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.html`,
    )
    await doc.body?.cancel()

    expect((await fetchMedia('stranger@example.com', 'img')).status).toBe(404)
  })

  it('answers byte ranges with 206 and Content-Range', async () => {
    const email = 'range@example.com'
    const { accountId } = await signIn(email)
    const bytes = Uint8Array.from({ length: 100 }, (_, i) => i)
    await archive(accountId, 'clip', 'video', declared('video/mp4'), bytes)

    const head = await fetchMedia(email, 'clip', { range: 'bytes=0-9' })
    expect(head.status).toBe(206)
    expect(head.headers.get('content-range')).toBe('bytes 0-9/100')
    expect(head.headers.get('content-length')).toBe('10')
    expect(head.headers.get('content-type')).toBe('video/mp4')
    expect(new Uint8Array(await head.arrayBuffer())).toEqual(bytes.slice(0, 10))

    const tail = await fetchMedia(email, 'clip', { range: 'bytes=-5' })
    expect(tail.headers.get('content-range')).toBe('bytes 95-99/100')
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.slice(95))

    const beyond = await fetchMedia(email, 'clip', { range: 'bytes=100-' })
    expect(beyond.status).toBe(416)
    expect(beyond.headers.get('content-range')).toBe('bytes */100')
  })
})

describe('parseRange', () => {
  it.each([
    ['bytes=0-', { offset: 0, length: 10 }],
    ['bytes=2-4', { offset: 2, length: 3 }],
    ['bytes=5-999', { offset: 5, length: 5 }],
    ['bytes=-3', { offset: 7, length: 3 }],
    ['bytes=-50', { offset: 0, length: 10 }],
    ['bytes=10-', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=4-2', null],
    ['bytes=0-1,4-5', null],
    ['items=0-1', null],
  ] as const)('%s of 10 bytes', (header, expected) => {
    expect(parseRange(header, 10)).toEqual(expected)
  })
})

describe('attachmentDisposition', () => {
  it('neutralises separators, quotes and control characters', () => {
    expect(attachmentDisposition('../evil\r\nX-Header: 1/a;b.txt')).toBe(
      `attachment; filename=".._evilX-Header: 1_a_b.txt"; filename*=UTF-8''.._evilX-Header%3A%201_a%3Bb.txt`,
    )
    expect(attachmentDisposition('\u0000')).toBe(
      `attachment; filename="download"; filename*=UTF-8''download`,
    )
  })
})

describe('archive deletion', () => {
  it("removes the account's rows and media and leaves other accounts alone", async () => {
    const doomed = await signIn('doomed@example.com')
    const keeper = await signIn('keeper@example.com')
    for (const { accountId } of [doomed, keeper]) {
      await ingest(accountId, [
        { kind: 'contact', jid: 'c', name: 'Someone', phone: null, isGroup: false },
        message({
          chatId: 'c',
          messageId: 'm',
          type: 'image',
          text: 'findable text',
          media: declared('image/png'),
        }),
        { kind: 'reaction', chatId: 'c', messageId: 'm', reactorId: 'me', emoji: '👍' },
        {
          kind: 'pollVote',
          chatId: 'c',
          messageId: 'poll',
          voterId: 'me',
          selectedOptions: [0],
          votedAtMs: 1,
        },
      ])
      expect((await uploadMedia(accountId, 'c', 'm', PNG)).status).toBe(200)
    }

    const api = userClient('doomed@example.com')
    expect((await api.archive.$delete({ header: { 'x-confirm': 'nope' } })).status).toBe(400)
    expect((await api.archive.$delete({ header: { 'x-confirm': 'DELETE' } })).status).toBe(200)

    const tables = ['messages', 'chats', 'contacts', 'reactions', 'poll_votes']
    const counts = async (accountId: string) =>
      Object.fromEntries(
        await Promise.all(
          tables.map(async (table) => [
            table,
            await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE account_id = ?`)
              .bind(accountId)
              .first('n'),
          ]),
        ),
      )
    const media = async (accountId: string) =>
      (await env.MEDIA.list({ prefix: `media/${accountId}/` })).objects.length

    expect(await counts(doomed.accountId)).toEqual(
      Object.fromEntries(tables.map((table) => [table, 0])),
    )
    expect(await media(doomed.accountId)).toBe(0)
    expect(await counts(keeper.accountId)).toEqual(
      Object.fromEntries(tables.map((table) => [table, 1])),
    )
    expect(await media(keeper.accountId)).toBe(1)

    const searchable = await env.DB.prepare(
      'SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH \'"findable"\'',
    ).first('n')
    expect(searchable).toBe(1)

    const me = await (await api.me.$get()).json()
    expect(me.accountId).toBe(doomed.accountId)
  })
})
