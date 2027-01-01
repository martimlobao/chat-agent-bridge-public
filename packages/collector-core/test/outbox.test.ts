import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type IngestEvent, MAX_INGEST_EVENTS } from '@bridge/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from '../src/log'
import { Outbox, type Send, type SendOutcome } from '../src/outbox'
import { classifyIngestStatus } from '../src/worker-client'

const log = createLogger('silent')
const noDelay = () => 0

const contact = (n: number): IngestEvent => ({
  kind: 'contact',
  jid: `${n}@s.whatsapp.net`,
  name: null,
  phone: null,
  isGroup: false,
})
const contacts = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => contact(from + index))
const ids = (events: IngestEvent[]) =>
  events.map((event) => (event.kind === 'contact' ? event.jid : ''))

/** Records every batch; answers from `outcomes` in turn, then delivers. */
function recorder(outcomes: SendOutcome[] = []) {
  const batches: IngestEvent[][] = []
  const send: Send = async (events) => {
    batches.push(events)
    return outcomes.shift() ?? { result: 'delivered' }
  }
  return { batches, send }
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'outbox-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const files = async (lane: string) => readdir(path.join(dir, lane))

describe('Outbox', () => {
  it('delivers in order, in batches capped at MAX_INGEST_EVENTS, then deletes', async () => {
    const { batches, send } = recorder()
    const outbox = await Outbox.open(dir, send, log, noDelay)
    await outbox.append('live', contacts(0, 3))
    await outbox.append('live', contacts(3, MAX_INGEST_EVENTS))
    const last = await outbox.append('live', contacts(3 + MAX_INGEST_EVENTS, 2))
    outbox.start()
    await outbox.whenSettled('live', last ?? 0)
    await outbox.stop()

    expect(batches.every((batch) => batch.length <= MAX_INGEST_EVENTS)).toBe(true)
    expect(ids(batches.flat())).toEqual(ids(contacts(0, MAX_INGEST_EVENTS + 5)))
    expect(await files('live')).toEqual([])
  })

  it('survives a restart: a new instance resends what was not delivered', async () => {
    const offline = recorder([{ result: 'retry', reason: 'down' }])
    const first = await Outbox.open(dir, offline.send, log, () => 60_000)
    await first.append('live', contacts(0, 2))
    await first.append('history', contacts(2, 1))
    first.start()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await first.stop()
    expect(offline.batches).toHaveLength(1)
    expect(await files('live')).toHaveLength(1)

    const online = recorder()
    const second = await Outbox.open(dir, online.send, log, noDelay)
    const next = await second.append('history', contacts(3, 1))
    second.start()
    await second.whenSettled('history', next ?? 0)
    await second.stop()
    expect(online.batches.map(ids)).toEqual([ids(contacts(0, 2)), ids(contacts(2, 2))])
  })

  it('deletes nothing while delivery keeps failing', async () => {
    const { batches, send } = recorder(
      Array.from({ length: 5 }, (): SendOutcome => ({ result: 'retry', reason: 'http 503' })),
    )
    const outbox = await Outbox.open(dir, send, log, noDelay)
    const seq = await outbox.append('live', contacts(0, 2))
    outbox.start()
    await outbox.whenSettled('live', seq ?? 0)
    await outbox.stop()
    expect(batches).toHaveLength(6)
    expect(new Set(batches.map((batch) => ids(batch).join()))).toHaveLength(1)
  })

  it('moves a rejected batch aside and carries on', async () => {
    const { batches, send } = recorder([{ result: 'rejected', status: 400 }])
    const outbox = await Outbox.open(dir, send, log, noDelay)
    // Separate segments too big to share a batch, so only the first is rejected.
    await outbox.append('live', contacts(0, MAX_INGEST_EVENTS))
    const last = await outbox.append('live', contacts(MAX_INGEST_EVENTS, 1))
    outbox.start()
    await outbox.whenSettled('live', last ?? 0)
    await outbox.stop()
    expect(batches).toHaveLength(2)
    expect(await files('rejected')).toHaveLength(1)
    expect(await files('live')).toEqual([])
  })

  it('sends live events before a history backlog', async () => {
    const { batches, send } = recorder()
    const outbox = await Outbox.open(dir, send, log, noDelay)
    for (let index = 0; index < 3; index++) {
      await outbox.append('history', contacts(index * MAX_INGEST_EVENTS, MAX_INGEST_EVENTS))
    }
    const live = await outbox.append('live', [contact(999_999)])
    outbox.start()
    await outbox.whenSettled('live', live ?? 0)
    await outbox.stop()
    expect(ids(batches[0] ?? [])).toEqual(['999999@s.whatsapp.net'])
  })

  it('lets live events overtake history that is stuck retrying', async () => {
    // History fails until live has gone through, so only overtaking lets either finish:
    // without it, this times out rather than passing on a lucky schedule.
    const delivered: string[] = []
    let historyFailed: () => void = () => {}
    const historyStuck = new Promise<void>((resolve) => {
      historyFailed = resolve
    })
    const send: Send = async (events) => {
      const isHistory = events.length === MAX_INGEST_EVENTS
      if (isHistory && !delivered.includes('999999@s.whatsapp.net')) {
        historyFailed()
        return { result: 'retry', reason: 'http 503' }
      }
      delivered.push(...ids(events))
      return { result: 'delivered' }
    }
    const outbox = await Outbox.open(dir, send, log, () => 1)
    const history = await outbox.append('history', contacts(0, MAX_INGEST_EVENTS))
    outbox.start()
    await historyStuck
    const live = await outbox.append('live', [contact(999_999)])
    await outbox.whenSettled('live', live ?? 0)
    await outbox.whenSettled('history', history ?? 0)
    await outbox.stop()
    expect(delivered[0]).toBe('999999@s.whatsapp.net')
  })
})

it.each([
  [200, 'delivered'],
  [400, 'rejected'],
  [413, 'rejected'],
  [401, 'retry'],
  [403, 'retry'],
  [404, 'retry'],
  [429, 'retry'],
  [503, 'retry'],
])('treats ingest status %i as %s', (status, result) => {
  expect(classifyIngestStatus(status).result).toBe(result)
})
