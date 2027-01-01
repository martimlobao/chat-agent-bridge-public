import { env } from 'cloudflare:workers'
import type { IngestEvent } from '@bridge/shared'
import { describe, expect, it } from 'vitest'
import { declared, ingest, mcpTool, message, PNG, signIn, uploadMedia, userClient } from './helpers'

async function allMessages(email: string, chatId: string, limit: string) {
  const client = userClient(email).chats[':chatId'].messages
  const ids: string[] = []
  let page = await (await client.$get({ param: { chatId }, query: { limit } })).json()
  for (;;) {
    if (!('messages' in page)) throw new Error('unexpected error response')
    ids.unshift(...page.messages.map((m) => m.messageId))
    if (!page.olderCursor) return ids
    page = await (
      await client.$get({ param: { chatId }, query: { limit, before: page.olderCursor } })
    ).json()
  }
}

describe('ordering and pagination', () => {
  it('orders by sent time regardless of ingest order', async () => {
    const { accountId } = await signIn('order@example.com')
    await ingest(accountId, [
      message({ chatId: 'c', messageId: 'late', sentAt: 300 }),
      message({ chatId: 'c', messageId: 'early', sentAt: 100 }),
      message({ chatId: 'c', messageId: 'middle', sentAt: 200 }),
    ])
    expect(await allMessages('order@example.com', 'c', '50')).toEqual(['early', 'middle', 'late'])
  })

  it('pages through 120 messages that share one second without dropping any', async () => {
    const { accountId } = await signIn('same-second@example.com')
    const ids = Array.from({ length: 120 }, (_, i) => `m${String(i).padStart(3, '0')}`)
    await ingest(
      accountId,
      ids.map((messageId) => message({ chatId: 'c', messageId, sentAt: 1_700_000_000 })),
    )
    const seen = await allMessages('same-second@example.com', 'c', '25')
    expect(seen).toEqual(ids)
  })
})

describe('ingest', () => {
  const email = 'ingest@example.com'
  const read = async (chatId: string) => {
    const response = await userClient(email).chats[':chatId'].messages.$get({
      param: { chatId },
      query: {},
    })
    const body = await response.json()
    if (!('messages' in body)) throw new Error('unexpected error response')
    return body.messages
  }

  it('is idempotent when the same batch is sent twice', async () => {
    const { accountId } = await signIn(email)
    const batch: IngestEvent[] = [
      message({ chatId: 'idem', messageId: 'a', text: 'one', sentAt: 10 }),
      message({ chatId: 'idem', messageId: 'b', text: 'two', sentAt: 20 }),
      { kind: 'reaction', chatId: 'idem', messageId: 'a', reactorId: 'me', emoji: '👍' },
    ]
    await ingest(accountId, batch)
    const before = await read('idem')
    const chatsBefore = await (await userClient(email).chats.$get({ query: {} })).json()
    await ingest(accountId, batch)
    expect(await read('idem')).toEqual(before)
    expect(await (await userClient(email).chats.$get({ query: {} })).json()).toEqual(chatsBefore)
    expect(before).toHaveLength(2)
  })

  it('applies edits and deletes, clearing body and media on delete', async () => {
    const { accountId } = await signIn(email)
    await ingest(accountId, [
      message({ chatId: 'ed', messageId: 'edit', text: 'typo', sentAt: 10 }),
      message({
        chatId: 'ed',
        messageId: 'gone',
        type: 'image',
        text: 'caption',
        sentAt: 20,
        media: declared('image/png'),
      }),
    ])
    expect((await uploadMedia(accountId, 'ed', 'gone', PNG)).status).toBe(200)
    expect((await env.MEDIA.list({ prefix: `media/${accountId}/` })).objects).toHaveLength(1)

    await ingest(accountId, [
      { kind: 'messageEdit', chatId: 'ed', messageId: 'edit', text: 'fixed', editedAt: 15 },
      { kind: 'messageDelete', chatId: 'ed', messageId: 'gone', deletedAt: 25 },
    ])
    const [edited, deleted] = await read('ed')
    expect(edited).toMatchObject({ text: 'fixed', editedAt: 15 })
    expect(deleted).toMatchObject({ text: null, deletedAt: 25, media: null })
    expect((await env.MEDIA.list({ prefix: `media/${accountId}/` })).objects).toHaveLength(0)
  })

  it('keeps earlier texts of edited messages, and the last text of deleted ones', async () => {
    const { accountId } = await signIn(email)
    await ingest(accountId, [message({ chatId: 'hist', messageId: 'm', text: 'tpyo', sentAt: 10 })])
    const edits: IngestEvent[] = [
      { kind: 'messageEdit', chatId: 'hist', messageId: 'm', text: 'final', editedAt: 30 },
      // Arrives after a newer edit: kept as an earlier version, the text stays 'final'.
      { kind: 'messageEdit', chatId: 'hist', messageId: 'm', text: 'typo', editedAt: 20 },
      // Telegram also "edits" when only the media changes: no version for an unchanged text.
      { kind: 'messageEdit', chatId: 'hist', messageId: 'm', text: 'final', editedAt: 35 },
    ]
    await ingest(accountId, edits)
    await ingest(accountId, edits)

    const [edited] = await read('hist')
    expect(edited).toMatchObject({
      text: 'final',
      editedAt: 35,
      previousVersions: [
        { text: 'tpyo', writtenAt: 10 },
        { text: 'typo', writtenAt: 20 },
      ],
    })
    const { data } = await mcpTool(email, 'get_messages', { chat_id: 'hist' })
    expect(data).toMatchObject({
      messages: [
        {
          text: 'final',
          previousVersions: [
            { text: 'tpyo', writtenAt: '1970-01-01T00:00:10.000Z' },
            { text: 'typo', writtenAt: '1970-01-01T00:00:20.000Z' },
          ],
        },
      ],
    })

    await ingest(accountId, [
      { kind: 'messageDelete', chatId: 'hist', messageId: 'm', deletedAt: 40 },
    ])
    // A retried edit after the delete adds nothing.
    await ingest(accountId, edits)
    expect(await read('hist')).toMatchObject([
      {
        text: null,
        deletedAt: 40,
        previousVersions: [
          { text: 'tpyo', writtenAt: 10 },
          { text: 'typo', writtenAt: 20 },
          { text: 'final', writtenAt: 35 },
        ],
      },
    ])
  })

  it('keeps edits and deletes that arrive before their message, per account', async () => {
    const { accountId } = await signIn(email)
    const other = await signIn('ingest-other@example.com')
    const early: IngestEvent[] = [
      { kind: 'messageEdit', chatId: 'ooo', messageId: 'edit', text: 'old fix', editedAt: 14 },
      { kind: 'messageEdit', chatId: 'ooo', messageId: 'edit', text: 'fixed', editedAt: 15 },
      { kind: 'messageEdit', chatId: 'ooo', messageId: 'gone', text: 'secret!', editedAt: 21 },
      { kind: 'messageDelete', chatId: 'ooo', messageId: 'gone', deletedAt: 25 },
    ]
    // Sent twice, as a retried batch would be.
    await ingest(accountId, early)
    await ingest(accountId, early)
    const history = [
      message({ chatId: 'ooo', messageId: 'edit', text: 'typo', sentAt: 10 }),
      message({ chatId: 'ooo', messageId: 'gone', text: 'secret', sentAt: 20 }),
    ]
    await ingest(other.accountId, history)
    await ingest(accountId, history)
    await ingest(accountId, history)

    const [edited, deleted] = await read('ooo')
    expect(edited).toMatchObject({
      text: 'fixed',
      editedAt: 15,
      previousVersions: [
        { text: 'typo', writtenAt: 10 },
        { text: 'old fix', writtenAt: 14 },
      ],
    })
    expect(deleted).toMatchObject({
      text: null,
      deletedAt: 25,
      previousVersions: [
        { text: 'secret', writtenAt: 20 },
        { text: 'secret!', writtenAt: 21 },
      ],
    })
    expect(await env.DB.prepare('SELECT count(*) AS n FROM pending_changes').first('n')).toBe(0)
    const untouched = await env.DB.prepare(
      "SELECT body, edited_at, deleted_at FROM messages WHERE account_id = ? AND chat_id = 'ooo' ORDER BY sent_at",
    )
      .bind(other.accountId)
      .all()
    expect(untouched.results).toEqual([
      { body: 'typo', edited_at: null, deleted_at: null },
      { body: 'secret', edited_at: null, deleted_at: null },
    ])
  })

  it('adds and removes reactions', async () => {
    const { accountId } = await signIn(email)
    await ingest(accountId, [
      message({ chatId: 'rx', messageId: 'm', sentAt: 10 }),
      { kind: 'reaction', chatId: 'rx', messageId: 'm', reactorId: 'x@s.whatsapp.net', emoji: '❤️' },
    ])
    expect((await read('rx'))[0]?.reactions).toEqual([
      { emoji: '❤️', reactorId: 'x@s.whatsapp.net', reactorName: null, reactorPhone: null },
    ])
    await ingest(accountId, [
      { kind: 'reaction', chatId: 'rx', messageId: 'm', reactorId: 'x@s.whatsapp.net', emoji: '' },
    ])
    expect((await read('rx'))[0]?.reactions).toEqual([])
  })

  it('keeps stored contact name and phone when an update carries null', async () => {
    const { accountId } = await signIn(email)
    const jid = '447700900202@s.whatsapp.net'
    await ingest(accountId, [
      { kind: 'contact', jid, name: 'Maria', phone: '+447700900202', isGroup: false },
      message({ chatId: jid, messageId: 'hi', sentAt: 10, senderId: jid, senderName: 'Push' }),
      { kind: 'contact', jid, name: null, phone: null, isGroup: false },
    ])
    const [msg] = await read(jid)
    expect(msg).toMatchObject({
      chatName: 'Maria',
      senderName: 'Maria',
      senderPhone: '+447700900202',
    })
  })

  it('uses the push name only when no contact name is stored', async () => {
    const { accountId } = await signIn(email)
    const jid = '447700900204@s.whatsapp.net'
    await ingest(accountId, [
      message({ chatId: jid, messageId: 'p', sentAt: 10, senderId: jid, senderName: 'Pushy' }),
    ])
    expect((await read(jid))[0]?.senderName).toBe('Pushy')
  })
})

describe('content', () => {
  const email = 'content@example.com'
  const read = async (chatId: string) => {
    const response = await userClient(email).chats[':chatId'].messages.$get({
      param: { chatId },
      query: {},
    })
    const body = await response.json()
    if (!('messages' in body)) throw new Error('unexpected error response')
    return body.messages
  }
  const vote = (voterId: string, selectedOptions: number[], votedAtMs: number): IngestEvent => ({
    kind: 'pollVote',
    chatId: 'poll',
    messageId: 'p',
    voterId,
    selectedOptions,
    votedAtMs,
  })

  it('keeps each voter’s latest selection, treats an empty one as removed, and ignores unknown options', async () => {
    const { accountId } = await signIn(email)
    await ingest(accountId, [
      vote('ana', [1], 5),
      message({
        chatId: 'poll',
        messageId: 'p',
        type: 'poll',
        text: 'Lunch?\n- Pizza\n- Sushi',
        details: {
          kind: 'poll',
          question: 'Lunch?',
          options: ['Pizza', 'Sushi'],
          multipleAnswers: false,
        },
      }),
      vote('ana', [0], 10),
      vote('ana', [1], 7),
      vote('me', [0, 1, 7], 3),
      vote('bo', [1], 1),
      vote('bo', [], 2),
    ])
    const [poll] = await read('poll')
    expect(poll?.details).toEqual({
      kind: 'poll',
      question: 'Lunch?',
      multipleAnswers: false,
      options: [
        {
          name: 'Pizza',
          voters: expect.arrayContaining([
            { voterId: 'ana', voterName: null, voterPhone: null },
            { voterId: 'me', voterName: null, voterPhone: null },
          ]),
        },
        { name: 'Sushi', voters: [{ voterId: 'me', voterName: null, voterPhone: null }] },
      ],
    })

    await ingest(accountId, [
      { kind: 'messageDelete', chatId: 'poll', messageId: 'p', deletedAt: 9 },
    ])
    const count = await env.DB.prepare('SELECT count(*) AS n FROM poll_votes WHERE account_id = ?')
      .bind(accountId)
      .first('n')
    expect(count).toBe(0)
  })

  it('exposes declared media metadata and whether the file is stored', async () => {
    const { accountId } = await signIn(email)
    await ingest(accountId, [
      message({
        chatId: 'media',
        messageId: 'voice',
        type: 'audio',
        media: { ...declared('audio/ogg', 4096), durationSeconds: 7, voiceNote: true },
      }),
    ])
    const [voice] = await read('media')
    expect(voice?.media).toEqual({
      kind: 'audio',
      mime: 'audio/ogg',
      size: 4096,
      fileName: null,
      width: null,
      height: null,
      durationSeconds: 7,
      voiceNote: true,
      thumbnail: null,
      availability: 'unavailable',
      request: null,
      inline: true,
    })
  })

  it('backfills metadata and details on messages archived without them', async () => {
    const { accountId } = await signIn(email)
    const location = {
      kind: 'location',
      latitude: 38.7,
      longitude: -9.1,
      name: 'Home',
      address: null,
      live: false,
    } as const
    await ingest(accountId, [
      message({ chatId: 'old', messageId: 'v', type: 'video' }),
      message({ chatId: 'old', messageId: 'l', type: 'location', sentAt: 1_700_000_001 }),
    ])
    await ingest(accountId, [
      message({ chatId: 'old', messageId: 'v', type: 'video', media: declared('video/mp4', 10) }),
      message({
        chatId: 'old',
        messageId: 'l',
        type: 'location',
        sentAt: 1_700_000_001,
        details: location,
      }),
    ])
    const [video, place] = await read('old')
    expect(video?.media).toMatchObject({ kind: 'video', mime: 'video/mp4', size: 10 })
    expect(place?.details).toEqual(location)
  })
})

describe('search', () => {
  it('finds messages by substring and chats by contact name', async () => {
    const email = 'search@example.com'
    const { accountId } = await signIn(email)
    await ingest(accountId, [
      { kind: 'contact', jid: 'grp@g.us', name: 'Família Lobão', phone: null, isGroup: true },
      message({
        chatId: 'grp@g.us',
        messageId: 's1',
        text: 'Vamos ao restaurante amanhã?',
        sentAt: 10,
      }),
      message({ chatId: 'other', messageId: 's2', text: 'nothing here', sentAt: 20 }),
    ])
    const search = async (q: string) => {
      const response = await userClient(email).search.$get({ query: { q } })
      if (response.status !== 200) throw new Error(`search failed: ${response.status}`)
      return response.json()
    }

    const bySubstring = await search('staura')
    expect(bySubstring.messages.map((m) => [m.messageId, m.chatName])).toEqual([
      ['s1', 'Família Lobão'],
    ])

    const byName = await search('lobão')
    expect(byName.chats.map((c) => c.chatId)).toEqual(['grp@g.us'])
  })
})

describe('people', () => {
  const LID_NAMED = '10000000000001'
  const LID_PHONE_ONLY = '10000000000002'
  const LID_STRANGER = '100000000000003'
  const chatList = async (email: string) => {
    const response = await userClient(email).chats.$get({ query: {} })
    if (response.status !== 200) throw new Error(`chats failed: ${response.status}`)
    return (await response.json()).chats
  }
  const contacts = (accountId: string) =>
    ingest(accountId, [
      // A LID contact with only a phone: the name lives on that number's contact.
      {
        kind: 'contact',
        jid: `${LID_NAMED}@lid`,
        name: null,
        phone: '+447700900202',
        isGroup: false,
      },
      {
        kind: 'contact',
        jid: '447700900202@s.whatsapp.net',
        name: 'Ana',
        phone: '+447700900202',
        isGroup: false,
      },
      {
        kind: 'contact',
        jid: `${LID_PHONE_ONLY}@lid`,
        name: null,
        phone: '+447700900204',
        isGroup: false,
      },
      {
        kind: 'contact',
        jid: '447700900205@s.whatsapp.net',
        name: 'Bruno',
        phone: '+447700900205',
        isGroup: false,
      },
    ])

  it('resolves mentions, senders and reactors (with their phones) through LIDs, only for the account’s own contacts', async () => {
    const email = 'people@example.com'
    const { accountId } = await signIn(email)
    await contacts(accountId)
    await ingest(accountId, [
      message({
        chatId: 'grp@g.us',
        messageId: 'm',
        senderId: `${LID_NAMED}@lid`,
        text: `parabéns @${LID_NAMED} @${LID_PHONE_ONLY} e @447700900205! (@${LID_STRANGER}, @2024, a@447700900205)`,
      }),
      { kind: 'reaction', chatId: 'grp@g.us', messageId: 'm', reactorId: 'me', emoji: '🎉' },
      {
        kind: 'reaction',
        chatId: 'grp@g.us',
        messageId: 'm',
        reactorId: `${LID_NAMED}@lid`,
        emoji: '🎉',
      },
      {
        kind: 'reaction',
        chatId: 'grp@g.us',
        messageId: 'm',
        reactorId: `${LID_PHONE_ONLY}@lid`,
        emoji: '👏',
      },
      {
        kind: 'reaction',
        chatId: 'grp@g.us',
        messageId: 'm',
        reactorId: '447700900206@s.whatsapp.net',
        emoji: '👏',
      },
      {
        kind: 'reaction',
        chatId: 'grp@g.us',
        messageId: 'm',
        reactorId: `${LID_STRANGER}@lid`,
        emoji: '👏',
      },
    ])
    // Another account knows the stranger; that must never leak into this one.
    const other = await signIn('people-other@example.com')
    await ingest(other.accountId, [
      {
        kind: 'contact',
        jid: `${LID_STRANGER}@lid`,
        name: 'Someone else',
        phone: null,
        isGroup: false,
      },
    ])

    const response = await userClient(email).chats[':chatId'].messages.$get({
      param: { chatId: 'grp@g.us' },
      query: {},
    })
    const body = await response.json()
    if (!('messages' in body)) throw new Error('unexpected error response')
    const [msg] = body.messages
    expect(msg?.mentions).toEqual({
      [LID_NAMED]: 'Ana',
      [LID_PHONE_ONLY]: '+447700900204',
      '447700900205': 'Bruno',
    })
    expect(msg?.senderName).toBe('Ana')
    expect(msg?.reactions).toEqual(
      expect.arrayContaining([
        { emoji: '🎉', reactorId: 'me', reactorName: null, reactorPhone: null },
        {
          emoji: '🎉',
          reactorId: `${LID_NAMED}@lid`,
          reactorName: 'Ana',
          reactorPhone: '+447700900202',
        },
        {
          emoji: '👏',
          reactorId: `${LID_PHONE_ONLY}@lid`,
          reactorName: '+447700900204',
          reactorPhone: '+447700900204',
        },
        {
          emoji: '👏',
          reactorId: '447700900206@s.whatsapp.net',
          reactorName: '+447700900206',
          reactorPhone: '+447700900206',
        },
        {
          emoji: '👏',
          reactorId: `${LID_STRANGER}@lid`,
          reactorName: null,
          reactorPhone: null,
        },
      ]),
    )

    expect((await chatList(email))[0]?.lastMessage.mentions).toEqual(msg?.mentions)

    const { data } = await mcpTool(email, 'get_messages', { chat_id: 'grp@g.us' })
    expect(data).toMatchObject({
      messages: [
        {
          text: `parabéns @Ana @+447700900204 e @Bruno! (@${LID_STRANGER}, @2024, a@447700900205)`,
        },
      ],
    })
  })

  it('names a 1:1 chat stored under a LID after the phone number’s contact', async () => {
    const email = 'people-chat@example.com'
    const { accountId } = await signIn(email)
    await contacts(accountId)
    const chatId = `${LID_NAMED}@lid`
    await ingest(accountId, [message({ chatId, messageId: 'hi', senderId: chatId, text: 'olá' })])
    expect((await chatList(email))[0]).toMatchObject({
      chatId,
      name: 'Ana',
      phone: '+447700900202',
    })
    const search = await userClient(email).search.$get({ query: { q: 'Ana' } })
    if (search.status !== 200) throw new Error(`search failed: ${search.status}`)
    expect((await search.json()).chats.map((chat) => chat.chatId)).toEqual([chatId])
  })
})
