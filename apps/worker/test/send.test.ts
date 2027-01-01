import { env } from 'cloudflare:workers'
import {
  type AccountId,
  type DesiredAccount,
  OUTGOING_MAX_AGE_SECONDS,
  type OutgoingOutcome,
  SyncResponse,
} from '@bridge/shared'
import { expect, it } from 'vitest'
import { nowSeconds } from '../src/context'
import { queueOutgoing, SEND_LIMIT } from '../src/send'
import { ingest, mcp, mcpCall, message, signIn, sync, userClient } from './helpers'

const GROUP = '120363000000000001@g.us'
const FRIEND = '447700900202@s.whatsapp.net'

async function account(email: string) {
  const { accountId } = await signIn(email)
  const enable = await userClient(email)['send-enabled'].$put({ json: { enabled: true } })
  expect(enable.status).toBe(200)
  await userClient(email).link.pair.$post({ json: { phone: null } })
  await ingest(accountId, [
    message({ chatId: FRIEND, messageId: 'hello', senderId: FRIEND, text: 'Hi!' }),
    message({ chatId: GROUP, messageId: 'plan', senderId: FRIEND, text: 'Dinner?' }),
  ])
  return accountId
}

const connected = (accountId: AccountId) => ({
  accountId,
  state: 'connected' as const,
  qr: null,
  pairingCode: null,
  prompt: null,
})

async function desired(accountId: AccountId, outcomes: OutgoingOutcome[] = []) {
  const response = await sync([connected(accountId)], outcomes)
  expect(response.status).toBe(200)
  const { accounts } = SyncResponse.parse(await response.json())
  return accounts.find((a) => a.accountId === accountId) as DesiredAccount
}

const toolNames = async (email: string) => {
  const reply = (await mcp(email, 'tools/list')) as { result: { tools: { name: string }[] } }
  return reply.result.tools.map((tool) => tool.name)
}

const errorText = async (email: string, args: Record<string, unknown>) => {
  const reply = await mcpCall(email, 'send_message', args)
  expect(reply.result?.isError).toBe(true)
  return reply.result?.content[0]?.text
}

it('is hidden and refused until the owner turns it on in the web app', async () => {
  const email = 'off@example.com'
  const { accountId } = await signIn(email)
  await desired(accountId)
  expect(await toolNames(email)).not.toContain('send_message')
  expect(await errorText(email, { to: FRIEND, text: 'hi' })).toMatch(/turned off/)
  expect(
    (
      await userClient(email)
        .me.$get()
        .then((r) => r.json())
    ).sendEnabled,
  ).toBe(false)

  await userClient(email)['send-enabled'].$put({ json: { enabled: true } })
  expect(await toolNames(email)).toContain('send_message')
  await userClient(email)['send-enabled'].$put({ json: { enabled: false } })
  expect(await toolNames(email)).not.toContain('send_message')
})

it('sends through the collector and returns the outcome', async () => {
  const email = 'sender@example.com'
  const accountId = await account(email)
  await desired(accountId)

  const call = mcpCall(email, 'send_message', { to: GROUP, text: 'Yes!', reply_to: 'plan' })
  let item: DesiredAccount['outgoing'][number] | undefined
  while (!item) item = (await desired(accountId)).outgoing[0]
  expect(item).toEqual({
    messageId: expect.stringMatching(/^3EB0[0-9A-F]{18}$/),
    to: { kind: 'chat', chatId: GROUP },
    text: 'Yes!',
    quoted: { messageId: 'plan', fromMe: false, participant: FRIEND, text: 'Dinner?' },
    createdAt: expect.any(Number),
  })
  const sent = {
    accountId,
    messageId: item.messageId,
    sentMessageId: item.messageId,
    chatId: GROUP,
    sentAt: nowSeconds(),
  }
  expect((await desired(accountId, [{ status: 'sent', ...sent }])).outgoing).toEqual([])

  const reply = await call
  expect(reply.result?.isError).toBe(false)
  expect(JSON.parse(reply.result?.content[0]?.text ?? '')).toEqual({
    status: 'sent',
    messageId: item.messageId,
    chatId: GROUP,
    sentAt: new Date(sent.sentAt * 1000).toISOString(),
  })
})

it('only sends as and into the caller’s own account', async () => {
  const alice = await account('alice-send@example.com')
  await desired(alice)
  const bobOnly = '120363000000000002@g.us'
  const bob = (await signIn('bob-send@example.com')).accountId
  await ingest(bob, [message({ chatId: bobOnly, messageId: 'secret', senderId: FRIEND })])

  const email = 'alice-send@example.com'
  expect(await errorText(email, { to: bobOnly, text: 'hi' })).toMatch(/No chat/)
  expect(await errorText(email, { to: '120363000000000099@g.us', text: 'hi' })).toMatch(/No chat/)
  // A phone number never names a group, and other formats are not accepted.
  expect(await errorText(email, { to: '120363000000000002', text: 'hi' })).toMatch(/Invalid/)
  expect(await errorText(email, { to: '447700900202', text: 'hi' })).toMatch(/Invalid/)
  expect(await errorText(email, { to: FRIEND, text: 'hi', reply_to: 'plan' })).toMatch(
    /No message plan/,
  )
  expect(await errorText(email, { to: FRIEND, text: '' })).toMatch(/Invalid/)
  expect((await desired(alice)).outgoing).toEqual([])
})

it('refuses at once while WhatsApp is not connected', async () => {
  const email = 'offline-send@example.com'
  const accountId = await account(email)
  await sync([{ ...connected(accountId), state: 'connecting' }])
  expect(await errorText(email, { to: FRIEND, text: 'hi' })).toMatch(/not connected/)
  expect((await desired(accountId)).outgoing).toEqual([])
})

it(`allows ${SEND_LIMIT} sends per rolling hour, even when they race`, async () => {
  const accountId = await account('busy@example.com')
  await desired(accountId)
  const now = nowSeconds()
  const request = { to: { kind: 'chat', chatId: FRIEND } as const, text: 'hi', quoted: null }
  const results = await Promise.all(
    Array.from({ length: SEND_LIMIT + 5 }, () =>
      queueOutgoing(env.DB, accountId, 'whatsapp', request, now),
    ),
  )
  expect(results.filter((result) => result.queued)).toHaveLength(SEND_LIMIT)
  expect(results.find((result) => !result.queued)).toEqual({
    queued: false,
    reason: 'rate_limited',
    retryAt: now + 3601,
  })
  expect(await errorText('busy@example.com', { to: FRIEND, text: 'hi' })).toMatch(
    /Rate limit reached/,
  )
  expect((await queueOutgoing(env.DB, accountId, 'whatsapp', request, now + 3601)).queued).toBe(
    true,
  )
})

it('expires what waited too long, applies outcomes once, and ignores unknown ids', async () => {
  const email = 'outcomes@example.com'
  const accountId = await account(email)
  const now = nowSeconds()
  const request = {
    to: { kind: 'phone', phone: '+447700900123' } as const,
    text: 'hi',
    quoted: null,
  }
  const stale = await queueOutgoing(
    env.DB,
    accountId,
    'whatsapp',
    request,
    now - OUTGOING_MAX_AGE_SECONDS,
  )
  const fresh = await queueOutgoing(env.DB, accountId, 'whatsapp', request, now)
  if (!stale.queued || !fresh.queued) throw new Error('not queued')

  expect((await desired(accountId)).outgoing.map((item) => item.messageId)).toEqual([
    fresh.messageId,
  ])
  const status = (id: string) =>
    env.DB.prepare(
      'SELECT status, failure, chat_id FROM outgoing_messages WHERE account_id = ? AND message_id = ?',
    )
      .bind(accountId, id)
      .first()
  expect(await status(stale.messageId)).toMatchObject({ status: 'failed', failure: 'expired' })

  const chatId = '447700900123@s.whatsapp.net'
  const sent = (messageId: string): OutgoingOutcome => ({
    status: 'sent',
    accountId,
    messageId,
    sentMessageId: messageId,
    chatId,
    sentAt: now,
  })
  const failed = (messageId: string): OutgoingOutcome => ({
    status: 'failed',
    accountId,
    messageId,
    reason: 'not on WhatsApp',
  })
  await desired(accountId, [sent(fresh.messageId), failed(fresh.messageId), failed('3EB0NOPE')])
  expect(await status(fresh.messageId)).toEqual({ status: 'sent', failure: null, chat_id: chatId })
  // A message that went out just as it expired was still sent.
  await desired(accountId, [sent(stale.messageId)])
  expect(await status(stale.messageId)).toMatchObject({ status: 'sent' })
  // The new number now has a contact, so its chat shows the number.
  const contact = await env.DB.prepare(
    'SELECT phone FROM contacts WHERE account_id = ? AND jid = ?',
  )
    .bind(accountId, chatId)
    .first()
  expect(contact).toEqual({ phone: '+447700900123' })

  // Another account's outcome cannot touch this one's messages.
  const other = (await signIn('outcomes-other@example.com')).accountId
  const pending = await queueOutgoing(env.DB, accountId, 'whatsapp', request, now)
  if (!pending.queued) throw new Error('not queued')
  await desired(accountId, [{ ...failed(pending.messageId), accountId: other }])
  expect(await status(pending.messageId)).toMatchObject({ status: 'pending' })

  // Disconnecting fails what is pending; deleting the archive removes every row.
  await userClient(email).link.disconnect.$post()
  expect(await status(pending.messageId)).toMatchObject({ status: 'failed' })
  await userClient(email).archive.$delete({ header: { 'x-confirm': 'DELETE' } })
  const left = await env.DB.prepare(
    'SELECT count(*) AS n FROM outgoing_messages WHERE account_id = ?',
  )
    .bind(accountId)
    .first('n')
  expect(left).toBe(0)
})
