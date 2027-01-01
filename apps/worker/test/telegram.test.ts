import { env } from 'cloudflare:workers'
import { type AccountId, type OutgoingOutcome, SyncResponse } from '@bridge/shared'
import { expect, it } from 'vitest'
import { nowSeconds } from '../src/context'
import { ingest, mcpCall, message, postJson, signIn, sync, userClient } from './helpers'

const FRIEND = 'user:42'
const PHONE = '+447700900101'
const SUPERGROUP = 'supergroup:1234567890'

it('deletes by message id alone where ids are unique per account, never in a supergroup', async () => {
  const { accountId } = await signIn('tg-delete@example.com')
  await ingest(
    accountId,
    [
      message({ chatId: FRIEND, messageId: '100', text: 'in a private chat' }),
      message({ chatId: SUPERGROUP, messageId: '100', text: 'same id, in a supergroup' }),
      // The message and its delete in one batch.
      message({ chatId: 'group:7', messageId: '200', text: 'in a basic group' }),
      { kind: 'messageDelete', chatId: null, messageId: '200', deletedAt: 1_700_000_100 },
    ],
    'telegram',
  )
  await ingest(
    accountId,
    [
      { kind: 'messageDelete', chatId: null, messageId: '100', deletedAt: 1_700_000_100 },
      // Unknown here: nothing to delete, and nothing fails.
      { kind: 'messageDelete', chatId: null, messageId: '300', deletedAt: 1_700_000_100 },
    ],
    'telegram',
  )
  const { results } = await env.DB.prepare(
    'SELECT chat_id, body, deleted_at FROM messages WHERE account_id = ? ORDER BY chat_id',
  )
    .bind(accountId)
    .all()
  expect(results).toEqual([
    { chat_id: 'group:7', body: null, deleted_at: 1_700_000_100 },
    { chat_id: SUPERGROUP, body: 'same id, in a supergroup', deleted_at: null },
    { chat_id: FRIEND, body: null, deleted_at: 1_700_000_100 },
  ])
})

it('rejects a delete without a chat on WhatsApp, where message ids repeat across chats', async () => {
  const { accountId } = await signIn('wa-chatless-delete@example.com')
  const response = await postJson('/ingest', {
    accountId,
    events: [
      { kind: 'messageDelete', chatId: null, messageId: '3EB0AA', deletedAt: 1_700_000_100 },
    ],
  })
  expect(response.status).toBe(400)
})

async function sendingAccount(email: string) {
  const { accountId } = await signIn(email)
  await userClient(email, 'telegram')['send-enabled'].$put({ json: { enabled: true } })
  await userClient(email, 'telegram').link.pair.$post({ json: { phone: null } })
  await ingest(accountId, [
    { kind: 'contact', jid: FRIEND, name: 'Maya', phone: PHONE, isGroup: false },
    message({ chatId: FRIEND, messageId: '100', senderId: FRIEND, text: 'Hi!' }),
  ])
  await outgoing(accountId)
  return accountId
}

async function outgoing(accountId: AccountId, outcomes: OutgoingOutcome[] = []) {
  const session = {
    accountId,
    state: 'connected' as const,
    qr: null,
    pairingCode: null,
    prompt: null,
  }
  const response = await sync([session], outcomes)
  const { accounts } = SyncResponse.parse(await response.json())
  return accounts.find((account) => account.accountId === accountId)?.outgoing ?? []
}

it('sends to the chat of a contact with that phone number, and returns Telegram’s id', async () => {
  const email = 'tg-send@example.com'
  const accountId = await sendingAccount(email)

  const call = mcpCall(email, 'send_message', { to: PHONE, text: 'On my way' }, 'telegram')
  let [item] = await outgoing(accountId)
  while (!item) [item] = await outgoing(accountId)
  // A dedupe key (MTProto random_id), not the message's id.
  expect(item.messageId).toMatch(/^[1-9]\d*$/)
  expect(item.to).toEqual({ kind: 'chat', chatId: FRIEND })
  const sentAt = nowSeconds()
  const sent = {
    accountId,
    messageId: item.messageId,
    sentMessageId: '101',
    chatId: FRIEND,
    sentAt,
  }
  await outgoing(accountId, [{ status: 'sent', ...sent }])
  const reply = await call
  expect(JSON.parse(reply.result?.content[0]?.text ?? '')).toMatchObject({
    status: 'sent',
    messageId: '101',
    chatId: FRIEND,
  })

  // A number no contact has is left for the collector to look up.
  const unknown = mcpCall(email, 'send_message', { to: '+447700900999', text: 'Hi' }, 'telegram')
  let [next] = await outgoing(accountId)
  while (!next) [next] = await outgoing(accountId)
  expect(next.to).toEqual({ kind: 'phone', phone: '+447700900999' })
  await outgoing(accountId, [
    { status: 'failed', accountId, messageId: next.messageId, reason: 'not on Telegram' },
  ])
  expect((await unknown).result?.isError).toBe(true)
})

it('accepts Telegram chat ids and phone numbers only', async () => {
  const email = 'tg-validate@example.com'
  const accountId = await sendingAccount(email)
  const refusal = async (to: string) => {
    const reply = await mcpCall(email, 'send_message', { to, text: 'hi' }, 'telegram')
    expect(reply.result?.isError).toBe(true)
    return reply.result?.content[0]?.text
  }
  expect(await refusal('447700900101@s.whatsapp.net')).toMatch(/Invalid/)
  expect(await refusal('channel:1234567890')).toMatch(/Invalid/)
  expect(await refusal('user:abc')).toMatch(/Invalid/)
  expect(await refusal('user:43')).toMatch(/No chat/)
  expect(await refusal(SUPERGROUP)).toMatch(/No chat/)
  expect(await outgoing(accountId)).toEqual([])
})
