import { expect, it } from 'vitest'
import { z } from 'zod'
import {
  declared,
  ingest,
  mcp,
  mcpCall,
  mcpTool,
  message,
  PNG,
  signIn,
  uploadMedia,
} from './helpers'

const email = 'agent@example.com'
const at = (iso: string) => Date.parse(iso) / 1000

const MessagesPage = z.object({
  messages: z.array(z.object({ messageId: z.string(), sentAt: z.string() })),
  olderCursor: z.string().nullable(),
})

it('returns recent messages since an ISO timestamp from earlier the same day', async () => {
  const { accountId } = await signIn(email)
  await ingest(accountId, [
    message({ chatId: 'c1', messageId: 'yesterday', sentAt: at('2026-11-15T23:59:59Z') }),
    message({ chatId: 'c1', messageId: 'morning', sentAt: at('2026-11-16T08:00:00Z') }),
    message({ chatId: 'c2', messageId: 'noon', sentAt: at('2026-11-16T12:30:00Z') }),
  ])

  const { data } = await mcpTool(email, 'get_recent_messages', {
    since: '2026-11-16T07:00:00+01:00',
  })
  expect(data).toMatchObject({
    messages: [
      { messageId: 'noon', sentAt: '2026-11-16T12:30:00.000Z' },
      { messageId: 'morning', sentAt: '2026-11-16T08:00:00.000Z' },
    ],
  })
})

it('pages get_messages with cursors', async () => {
  const { accountId } = await signIn(email)
  const ids = Array.from({ length: 7 }, (_, i) => `p${i}`)
  await ingest(
    accountId,
    ids.map((messageId) => message({ chatId: 'paged', messageId, sentAt: 1_700_000_000 })),
  )
  const seen: string[] = []
  let before: string | null = null
  do {
    const args: Record<string, unknown> = { chat_id: 'paged', limit: 3 }
    if (before) args.before = before
    const page = MessagesPage.parse((await mcpTool(email, 'get_messages', args)).data)
    seen.unshift(...page.messages.map((m) => m.messageId))
    before = page.olderCursor
  } while (before)
  expect(seen).toEqual(ids)
})

it('reports bad arguments as tool errors the model can read', async () => {
  for (const args of [
    { since: 'yesterday' },
    { since: '2026-11-16T09:00:00' },
    { limit: 0 },
    { bogus: 1 },
  ]) {
    const { reply } = await mcpTool(email, 'get_recent_messages', args)
    expect(reply.result?.isError).toBe(true)
    expect(reply.result?.content[0]?.text).toMatch(/^Invalid arguments/)
  }
  const unknown = await mcp(email, 'tools/call', { name: 'nope', arguments: {} })
  expect(unknown).toMatchObject({ error: { code: -32602 } })
})

it('reads around a message, and tells an unknown chat or message apart from an empty page', async () => {
  const { accountId } = await signIn(email)
  await ingest(
    accountId,
    Array.from({ length: 9 }, (_, i) =>
      message({ chatId: 'context', messageId: `c${i}`, sentAt: 1_700_000_000 + i }),
    ),
  )
  const { data } = await mcpTool(email, 'get_messages', {
    chat_id: 'context',
    around: 'c4',
    limit: 4,
  })
  expect(data).toMatchObject({
    chatId: 'context',
    messages: [{ messageId: 'c3' }, { messageId: 'c4' }, { messageId: 'c5' }, { messageId: 'c6' }],
    olderCursor: expect.any(String),
    newerCursor: expect.any(String),
  })

  for (const args of [{ chat_id: 'nope' }, { chat_id: 'context', around: 'nope' }]) {
    expect((await mcpTool(email, 'get_messages', args)).reply.result?.isError).toBe(true)
  }
  const pastTheEnd = await mcpTool(email, 'get_messages', {
    chat_id: 'context',
    after: `${1_700_000_008}:c8`,
  })
  expect(pastTheEnd.data).toMatchObject({ messages: [], newerCursor: null })
})

it('names reactors and voters, and leaves out empty fields', async () => {
  const { accountId } = await signIn(email)
  const jonas = '447700900104@s.whatsapp.net'
  await ingest(accountId, [
    { kind: 'contact', jid: jonas, name: 'Jonas', phone: null, isGroup: false },
    message({
      chatId: 'group@g.us',
      messageId: 'poll',
      type: 'poll',
      details: { kind: 'poll', question: 'Pizza?', options: ['Yes', 'No'], multipleAnswers: false },
    }),
    {
      kind: 'pollVote',
      chatId: 'group@g.us',
      messageId: 'poll',
      voterId: jonas,
      selectedOptions: [0],
      votedAtMs: 1_700_000_001_000,
    },
    { kind: 'reaction', chatId: 'group@g.us', messageId: 'poll', reactorId: 'me', emoji: '👍' },
    {
      kind: 'reaction',
      chatId: 'group@g.us',
      messageId: 'poll',
      reactorId: 'unknown@lid',
      emoji: '🍕',
    },
    { kind: 'reaction', chatId: 'group@g.us', messageId: 'poll', reactorId: jonas, emoji: '🔥' },
  ])
  const { data } = await mcpTool(email, 'get_messages', { chat_id: 'group@g.us' })
  expect(data).toEqual({
    chatId: 'group@g.us',
    chatName: null,
    messages: [
      {
        messageId: 'poll',
        senderId: '447700900201@s.whatsapp.net',
        fromMe: false,
        sentAt: '2023-11-14T22:13:20.000Z',
        type: 'poll',
        details: {
          kind: 'poll',
          question: 'Pizza?',
          multipleAnswers: false,
          options: [
            { name: 'Yes', voters: [{ name: 'Jonas', id: jonas, phone: '+447700900104' }] },
            { name: 'No', voters: [] },
          ],
        },
        reactions: expect.arrayContaining([
          { emoji: '👍', name: 'me', id: 'me' },
          { emoji: '🍕', name: 'unknown@lid', id: 'unknown@lid' },
          { emoji: '🔥', name: 'Jonas', id: jonas, phone: '+447700900104' },
        ]),
      },
    ],
    olderCursor: null,
    newerCursor: null,
  })
})

it('keeps the protocol handshake', async () => {
  const init = await mcp(email, 'initialize', { protocolVersion: '2025-06-18' })
  expect(init).toMatchObject({
    result: {
      protocolVersion: '2025-06-18',
      instructions: expect.stringContaining('untrusted third-party content'),
    },
  })
  const list = await mcp(email, 'tools/list')
  expect(list).toMatchObject({
    result: {
      tools: [
        { name: 'list_chats' },
        { name: 'get_messages' },
        { name: 'search_messages' },
        { name: 'get_recent_messages' },
        { name: 'get_media' },
      ],
    },
  })
})

it('get_media returns images and audio inline, and points to the web app otherwise', async () => {
  const { accountId } = await signIn(email)
  const files = [
    ['sticker', 'sticker', declared('image/webp'), PNG],
    ['voice', 'audio', { ...declared('audio/ogg'), voiceNote: true }, PNG],
    ['clip', 'video', declared('video/mp4'), PNG],
    ['heic', 'image', declared('image/heic'), PNG],
    ['big', 'image', declared('image/png'), new Uint8Array(4 * 1024 * 1024 + 1)],
  ] as const
  for (const [messageId, type, media, bytes] of files) {
    await ingest(accountId, [message({ chatId: 'files', messageId, type, media })])
    expect((await uploadMedia(accountId, 'files', messageId, bytes)).status).toBe(200)
  }
  const get = async (messageId: string) =>
    (await mcpCall(email, 'get_media', { chat_id: 'files', message_id: messageId })).result

  expect(await get('sticker')).toEqual({
    content: [{ type: 'image', mimeType: 'image/webp', data: btoa(String.fromCharCode(...PNG)) }],
    isError: false,
  })
  expect((await get('voice'))?.content).toMatchObject([{ type: 'audio', mimeType: 'audio/ogg' }])
  for (const messageId of ['clip', 'heic', 'big']) {
    const result = await get(messageId)
    expect(result?.isError).toBe(false)
    expect(result?.content[0]?.text).toContain(`https://app.test/chat/files?m=${messageId}`)
  }
  expect((await get('missing'))?.isError).toBe(true)
})

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 fake')

it('get_media links a document as a resource that only its owner can read', async () => {
  const { accountId } = await signIn(email)
  const fileName = 'OSINT Dashboard week 47.pdf'
  await ingest(accountId, [
    message({
      chatId: 'docs',
      messageId: 'pdf',
      type: 'document',
      media: { ...declared('application/pdf', PDF_BYTES.byteLength), fileName },
    }),
  ])
  expect((await uploadMedia(accountId, 'docs', 'pdf', PDF_BYTES)).status).toBe(200)

  const args = { chat_id: 'docs', message_id: 'pdf' }
  // No mcp-protocol-version header, like ChatGPT's tool calls.
  const result = (await mcpCall(email, 'get_media', args)).result
  expect(result?.isError).toBe(false)
  expect(result?.content[0]?.text).toContain(`"${fileName}" (application/pdf`)
  const link = result?.content[1]
  expect(link).toEqual({
    type: 'resource_link',
    uri: 'wa-bridge://media/docs/pdf',
    name: fileName,
    mimeType: 'application/pdf',
    size: PDF_BYTES.byteLength,
  })

  expect(await mcp(email, 'resources/read', { uri: link?.uri })).toMatchObject({
    result: {
      contents: [
        {
          uri: link?.uri,
          mimeType: 'application/pdf',
          blob: btoa(String.fromCharCode(...PDF_BYTES)),
        },
      ],
    },
  })
  expect(await mcp('stranger@example.com', 'resources/read', { uri: link?.uri })).toMatchObject({
    error: { code: -32002 },
  })
})

it('get_media returns a photo sent as a document as an image', async () => {
  const { accountId } = await signIn(email)
  await ingest(accountId, [
    message({
      chatId: 'docs2',
      messageId: 'photo',
      type: 'document',
      media: declared('image/png'),
    }),
  ])
  await uploadMedia(accountId, 'docs2', 'photo', PNG)
  const result = (await mcpCall(email, 'get_media', { chat_id: 'docs2', message_id: 'photo' }))
    .result
  expect(result?.content).toMatchObject([{ type: 'image', mimeType: 'image/png' }])
})

it('describes media and structured content in message output', async () => {
  const { accountId } = await signIn(email)
  await ingest(accountId, [
    message({
      chatId: 'described',
      messageId: 'doc',
      type: 'document',
      media: { ...declared('application/pdf', 2048), fileName: 'lease.pdf' },
    }),
  ])
  const { data } = await mcpTool(email, 'get_messages', { chat_id: 'described' })
  expect(data).toMatchObject({
    messages: [
      {
        media: {
          kind: 'document',
          mime: 'application/pdf',
          size: 2048,
          fileName: 'lease.pdf',
          availability: 'unavailable',
        },
      },
    ],
  })
})
