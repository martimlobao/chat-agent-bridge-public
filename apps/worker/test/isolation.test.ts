import { expect, it } from 'vitest'
import { declared, ingest, mcpTool, message, PNG, signIn, uploadMedia, userClient } from './helpers'

it("never exposes one account's archive to another, via REST or MCP", async () => {
  const alice = await signIn('alice@iso.test')
  const bob = await signIn('bob@iso.test')
  await ingest(alice.accountId, [
    message({
      chatId: 'secret',
      messageId: 'm1',
      text: 'alice private words',
      type: 'image',
      media: declared('image/png'),
    }),
  ])
  expect((await uploadMedia(alice.accountId, 'secret', 'm1', PNG)).status).toBe(200)

  const asBob = userClient('bob@iso.test')
  const chats = await (await asBob.chats.$get({ query: {} })).json()
  expect(chats).toMatchObject({ chats: [] })

  const messages = await (
    await asBob.chats[':chatId'].messages.$get({ param: { chatId: 'secret' }, query: {} })
  ).json()
  expect(messages).toMatchObject({ messages: [] })

  const search = await (await asBob.search.$get({ query: { q: 'private' } })).json()
  expect(search).toMatchObject({ messages: [], chats: [] })

  const file = await asBob.media[':chatId'][':messageId'].$get({
    param: { chatId: 'secret', messageId: 'm1' },
  })
  expect(file.status).toBe(404)

  expect((await mcpTool('bob@iso.test', 'list_chats', {})).data).toMatchObject({ chats: [] })
  for (const args of [
    { chat_id: 'secret' },
    { chat_id: 'secret', around: 'm1' },
    { chat_id: 'secret', before: '1800000000:zz' },
    { chat_id: 'secret', after: '1:a' },
  ]) {
    const { reply, data } = await mcpTool('bob@iso.test', 'get_messages', args)
    expect(JSON.stringify(reply)).not.toContain('alice private words')
    if (!reply.result?.isError) expect(data).toMatchObject({ messages: [] })
  }
  expect(
    (await mcpTool('bob@iso.test', 'search_messages', { query: 'private' })).data,
  ).toMatchObject({ messages: [], chats: [] })
  expect((await mcpTool('bob@iso.test', 'get_recent_messages', {})).data).toMatchObject({
    messages: [],
  })
  const media = await mcpTool('bob@iso.test', 'get_media', { chat_id: 'secret', message_id: 'm1' })
  expect(media.reply.result?.isError).toBe(true)

  // Sanity check that Alice does see her own data, so the empty results above are meaningful.
  expect((await mcpTool('alice@iso.test', 'list_chats', {})).data).toMatchObject({
    chats: [{ chatId: 'secret' }],
  })
  expect(bob.accountId).not.toBe(alice.accountId)
})
