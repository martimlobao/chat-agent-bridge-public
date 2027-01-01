import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { OUTGOING_MAX_AGE_SECONDS, type OutgoingMessage } from '@bridge/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLogger } from '../src/log'
import { Sender, type SendMessage } from '../src/sender'

const accountId = 'abcdefghijklmnopqrstuvwx'
const NOW = 1_800_000_000

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sender-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const message = (messageId: string, createdAt = NOW): OutgoingMessage => ({
  messageId,
  to: { kind: 'chat', chatId: '447700900202@s.whatsapp.net' },
  text: 'hi',
  quoted: null,
  createdAt,
})

const sender = () => new Sender(dir, createLogger('silent'), () => NOW * 1000)
const sent: SendMessage = async ({ messageId }) => ({
  status: 'sent',
  chatId: '447700900202@s.whatsapp.net',
  sentAt: NOW,
  sentMessageId: messageId,
})

it('sends a message once, however often it is listed, and across restarts', async () => {
  const send = vi.fn(sent)
  const first = sender()
  // Listed again by the next sync while the first send is still going.
  await Promise.all([
    first.dispatch(accountId, [message('A')], send),
    first.dispatch(accountId, [message('A')], send),
  ])
  await first.dispatch(accountId, [message('A')], send)
  await sender().dispatch(accountId, [message('A')], send)

  expect(send).toHaveBeenCalledTimes(1)
  expect(first.takeOutcomes()).toEqual([
    {
      status: 'sent',
      accountId,
      messageId: 'A',
      sentMessageId: 'A',
      chatId: '447700900202@s.whatsapp.net',
      sentAt: NOW,
    },
    {
      status: 'sent',
      accountId,
      messageId: 'A',
      sentMessageId: 'A',
      chatId: '447700900202@s.whatsapp.net',
      sentAt: NOW,
    },
  ])
})

it('never resends after a crash mid-send, and reports the outcome as unknown', async () => {
  void sender().dispatch(accountId, [message('B')], () => new Promise(() => undefined))
  // The process dies while WhatsApp is sending, after the marker was written.
  await vi.waitFor(async () => expect(await readdir(path.join(dir, accountId))).toHaveLength(1))
  const send = vi.fn(sent)
  const restarted = sender()
  await restarted.dispatch(accountId, [message('B')], send)
  expect(send).not.toHaveBeenCalled()
  expect(restarted.takeOutcomes()).toEqual([
    {
      status: 'failed',
      accountId,
      messageId: 'B',
      reason: 'unknown outcome: the collector stopped while sending',
    },
  ])
})

it('refuses a stale message, and waits for a connection otherwise', async () => {
  const send = vi.fn(sent)
  const subject = sender()
  await subject.dispatch(accountId, [message('old', NOW - OUTGOING_MAX_AGE_SECONDS - 1)], send)
  await subject.dispatch(accountId, [message('offline')], null)
  expect(send).not.toHaveBeenCalled()
  expect(subject.takeOutcomes()).toEqual([
    { status: 'failed', accountId, messageId: 'old', reason: 'expired' },
  ])
  await subject.dispatch(accountId, [message('offline')], send)
  expect(send).toHaveBeenCalledTimes(1)
})

it('reports a send that threw as an unknown outcome, and keeps it from being retried', async () => {
  const subject = sender()
  await subject.dispatch(accountId, [message('C')], async () => {
    throw new Error('Connection Closed')
  })
  const send = vi.fn(sent)
  await subject.dispatch(accountId, [message('C')], send)
  expect(send).not.toHaveBeenCalled()
  expect(subject.takeOutcomes()).toEqual([
    { status: 'failed', accountId, messageId: 'C', reason: 'unknown outcome: Connection Closed' },
    { status: 'failed', accountId, messageId: 'C', reason: 'unknown outcome: Connection Closed' },
  ])
})

it('treats a torn marker as a send that may have started', async () => {
  const subject = sender()
  await subject.dispatch(accountId, [message('D')], sent)
  const [file = ''] = await readdir(path.join(dir, accountId))
  await writeFile(path.join(dir, accountId, file), '{"stat')
  subject.takeOutcomes()
  const send = vi.fn(sent)
  await subject.dispatch(accountId, [message('D')], send)
  expect(send).not.toHaveBeenCalled()
  expect(subject.takeOutcomes()).toMatchObject([{ status: 'failed', reason: /unknown outcome/ }])
})

it('reports the id the platform gave the sent message', async () => {
  const subject = sender()
  await subject.dispatch(accountId, [message('E')], async () => ({
    status: 'sent',
    chatId: 'user:1',
    sentAt: NOW,
    sentMessageId: '4242',
  }))
  expect(subject.takeOutcomes()).toEqual([
    {
      status: 'sent',
      accountId,
      messageId: 'E',
      sentMessageId: '4242',
      chatId: 'user:1',
      sentAt: NOW,
    },
  ])
  // Listed again, it is reported from the marker with the same id, not sent twice.
  await subject.dispatch(accountId, [message('E')], async () => {
    throw new Error('must not send')
  })
  expect(subject.takeOutcomes()).toMatchObject([{ status: 'sent', sentMessageId: '4242' }])
})
