import { env } from 'cloudflare:workers'
import { type CollectorSession, SyncResponse } from '@bridge/shared'
import { expect, it } from 'vitest'
import { signIn, sync, userClient } from './helpers'

const email = 'linker@example.com'
const api = userClient(email)
const status = async () => (await (await api.me.$get()).json()).link

async function desired(sessions: CollectorSession[], accountId: string) {
  const response = await sync(sessions)
  expect(response.status).toBe(200)
  const { accounts } = SyncResponse.parse(await response.json())
  return accounts.find((account) => account.accountId === accountId)
}

it('drives pairing, connection, disconnection and offline detection from level-triggered state', async () => {
  const { accountId } = await signIn(email)
  const session = (state: CollectorSession['state'], extra: Partial<CollectorSession> = {}) => ({
    accountId,
    state,
    qr: null,
    pairingCode: null,
    prompt: null,
    ...extra,
  })

  expect(await status()).toMatchObject({ status: 'collector_offline', linked: false })
  expect(await desired([], accountId)).toEqual({
    accountId,
    wantLinked: false,
    pairing: null,
    answer: null,
    outgoing: [],
  })
  expect(await status()).toMatchObject({ status: 'unlinked' })

  expect((await api.link.pair.$post({ json: { phone: null } })).status).toBe(200)
  expect(await desired([], accountId)).toEqual({
    accountId,
    wantLinked: true,
    pairing: { phone: null, requestedAt: expect.any(Number) },
    answer: null,
    outgoing: [],
  })

  await desired([session('pairing', { qr: '2@abc,def' })], accountId)
  expect(await status()).toMatchObject({ status: 'pairing', qr: '2@abc,def' })

  await desired([session('connected')], accountId)
  const connected = await status()
  expect(connected).toMatchObject({ status: 'connected' })
  expect(connected.lastConnectedAt).toBeTypeOf('number')
  const link = await env.DB.prepare(
    'SELECT qr, pairing_code, pairing_requested_at, pairing_phone FROM links WHERE account_id = ?',
  )
    .bind(accountId)
    .first()
  expect(link).toEqual({
    qr: null,
    pairing_code: null,
    pairing_requested_at: null,
    pairing_phone: null,
  })
  expect(await desired([session('connected')], accountId)).toMatchObject({
    wantLinked: true,
    pairing: null,
  })

  // A stale "connected" report must not read as connected once the collector goes quiet.
  await env.DB.prepare('UPDATE collector SET last_sync_at = last_sync_at - 61').run()
  expect(await status()).toMatchObject({ status: 'collector_offline', linked: true })

  await desired([session('connecting')], accountId)
  expect(await status()).toMatchObject({ status: 'reconnecting' })

  expect((await api.link.disconnect.$post()).status).toBe(200)
  expect(await desired([session('connected')], accountId)).toEqual({
    accountId,
    wantLinked: false,
    pairing: null,
    answer: null,
    outgoing: [],
  })
  // The collector has not logged out yet, but the user already asked to.
  expect(await status()).toMatchObject({ status: 'unlinked' })
})

it('rate-limits phone pairing-code requests to three per ten minutes', async () => {
  await signIn('ratelimit@example.com')
  const pair = userClient('ratelimit@example.com').link.pair
  for (let attempt = 0; attempt < 3; attempt++) {
    expect((await pair.$post({ json: { phone: '+44 7700 900203' } })).status).toBe(200)
  }
  expect((await pair.$post({ json: { phone: '+44 7700 900203' } })).status).toBe(429)
  expect((await pair.$post({ json: { phone: null } })).status).toBe(200)
  expect((await pair.$post({ json: { phone: '12' } })).status).toBe(400)
})

it('ignores sessions for accounts that no longer exist and still answers for the rest', async () => {
  const { accountId } = await signIn('survivor@example.com')
  const gone = 'b'.repeat(24)
  const response = await sync([
    { accountId: gone, state: 'connected', qr: null, pairingCode: null, prompt: null },
    { accountId, state: 'connected', qr: null, pairingCode: null, prompt: null },
  ])
  expect(response.status).toBe(200)
  const { accounts } = SyncResponse.parse(await response.json())
  expect(accounts.map((account) => account.accountId)).toContain(accountId)
  expect(accounts.map((account) => account.accountId)).not.toContain(gone)
  const state = env.DB.prepare('SELECT state FROM links WHERE account_id = ?').bind(accountId)
  expect(await state.first('state')).toBe('connected')
})

it('hands a typed login secret to the collector exactly once, and never keeps it', async () => {
  const user = userClient('secret@example.com')
  const { accountId } = await signIn('secret@example.com')
  const link = async () => (await (await user.me.$get()).json()).link
  const passwordPrompt = (rejected: boolean): CollectorSession => ({
    accountId,
    state: 'pairing',
    qr: null,
    pairingCode: null,
    prompt: { kind: 'password', hint: 'cat', rejected },
  })

  await user.link.pair.$post({ json: { phone: '+44 7700 900101' } })
  // Nothing is asked for yet.
  expect((await user.link.answer.$post({ json: { kind: 'code', code: '12345' } })).status).toBe(409)

  await desired([passwordPrompt(false)], accountId)
  expect(await link()).toMatchObject({
    status: 'pairing',
    prompt: { kind: 'password', hint: 'cat', rejected: false },
  })
  // Only the kind of answer being asked for.
  expect((await user.link.answer.$post({ json: { kind: 'code', code: '12345' } })).status).toBe(409)
  const answered = await user.link.answer.$post({ json: { kind: 'password', password: 'hunter2' } })
  expect(answered.status).toBe(200)
  expect(await link()).toMatchObject({ status: 'pairing', prompt: null })

  // This report predates the answer, so the app keeps showing the answer as being checked.
  const delivered = await desired([passwordPrompt(false)], accountId)
  expect(delivered?.answer).toEqual({ kind: 'password', password: 'hunter2' })
  expect(await link()).toMatchObject({ status: 'pairing', prompt: null })
  const stored = env.DB.prepare('SELECT answer FROM links WHERE account_id = ?').bind(accountId)
  expect(await stored.first('answer')).toBeNull()

  const next = await desired([passwordPrompt(true)], accountId)
  expect(next?.answer).toBeNull()
  expect(await link()).toMatchObject({ prompt: { kind: 'password', rejected: true } })
})
