import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogger } from '@bridge/collector-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  afterBackfillPage,
  type ChatCursor,
  catchUpFrom,
  type DialogInfo,
  type HistoryApi,
  HistoryCursors,
  HistorySync,
  historySince,
  LARGE_GROUP_HISTORY_SECONDS,
  type PageMessage,
} from '../src/history'
import { type ChatRef, chatIdOf, parseChatId } from '../src/ids'

const log = createLogger('silent')
const NOW = 1_800_000_000

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'history-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const cursor = (fields: Partial<ChatCursor> = {}): ChatCursor => ({
  newestId: 10,
  oldestId: null,
  since: null,
  done: false,
  parked: false,
  ...fields,
})
const page = (...ids: number[]) => ids.map((id) => ({ id, date: NOW + id }))
const openCursors = () => HistoryCursors.open(path.join(dir, 'history.json'))

describe('afterBackfillPage', () => {
  it('moves the cursor down past the page', () => {
    expect(afterBackfillPage(cursor(), page(10, 9, 8)).cursor).toEqual(
      cursor({ oldestId: 8, done: false }),
    )
  })

  it('is done on an empty page, or once it reaches the first message', () => {
    expect(afterBackfillPage(cursor({ oldestId: 8 }), []).cursor.done).toBe(true)
    expect(afterBackfillPage(cursor({ oldestId: 3 }), page(2, 1)).cursor.done).toBe(true)
  })

  it('stops at `since`, leaving older messages out', () => {
    const since = NOW + 9
    const { cursor: next, keep } = afterBackfillPage(cursor({ since }), page(9, 8, 7))
    expect(keep.map((message) => message.id)).toEqual([9])
    expect(next.done).toBe(true)
  })
})

it('catches a chat up only when its dialog has newer messages', () => {
  expect(catchUpFrom(cursor({ newestId: 10 }), 15)).toBe(10)
  expect(catchUpFrom(cursor({ newestId: 10 }), 10)).toBeNull()
  // A chat seen for the first time is imported by the backfill instead.
  expect(catchUpFrom(undefined, 15)).toBeNull()
})

it('limits large public supergroups to the last 30 days', () => {
  const dialog = (chat: ChatRef, extra: Partial<DialogInfo> = {}): DialogInfo => ({
    chat,
    topMessage: 1,
    public: false,
    members: null,
    ...extra,
  })
  const group: ChatRef = { kind: 'supergroup', id: '1' }
  expect(historySince(dialog(group, { public: true }), null, NOW)).toBe(
    NOW - LARGE_GROUP_HISTORY_SECONDS,
  )
  expect(historySince(dialog(group), 1001, NOW)).toBe(NOW - LARGE_GROUP_HISTORY_SECONDS)
  expect(historySince(dialog(group, { members: 50 }), null, NOW)).toBeNull()
  expect(historySince(dialog({ kind: 'group', id: '1' }), 5000, NOW)).toBeNull()
})

describe('HistoryCursors', () => {
  it('only follows live messages once the chat is caught up on this connection', async () => {
    const cursors = await openCursors()
    cursors.set('user:1', cursor({ newestId: 10 }))
    cursors.noteLive('user:1', 20)
    expect(cursors.get('user:1')?.newestId).toBe(10)
    cursors.markCaughtUp('user:1', cursors.epoch)
    cursors.noteLive('user:1', 20)
    expect(cursors.get('user:1')?.newestId).toBe(20)
    // A message arriving after a disconnect, before the next catch-up, may follow a gap.
    cursors.resetCatchUp()
    cursors.noteLive('user:1', 30)
    expect(cursors.get('user:1')?.newestId).toBe(20)
  })

  it('leaves a chat seen first in a live message to the dialog list', async () => {
    const cursors = await openCursors()
    expect(cursors.noteLive('supergroup:5', 100)).toBe(false)
    expect(cursors.get('supergroup:5')).toBeUndefined()
  })

  it('never brings back a deleted account directory once closed', async () => {
    const accountDir = path.join(dir, 'account')
    await mkdir(accountDir)
    const cursors = await HistoryCursors.open(path.join(accountDir, 'history.json'))
    await cursors.close()
    await rm(accountDir, { recursive: true })
    await cursors.save()
    expect(existsSync(accountDir)).toBe(false)
  })
})

type Fake = {
  tops: Record<string, number>
  /** Errors each chat's history calls throw, in turn. */
  failures?: Record<string, Error[]>
  /** Resolved before each history call returns, to hold one in flight. */
  gate?: () => Promise<void>
}

/** A fake account: chats with messages 1..top, and the lanes everything was ingested into. */
function fakeApi({ tops, failures = {}, gate }: Fake) {
  const ingested: { lane: string; chatId: string; ids: number[] }[] = []
  const api: HistoryApi = {
    dialogs: async () =>
      Object.entries(tops).flatMap(([chatId, topMessage]) => {
        const chat = parseChatId(chatId)
        return chat ? [{ chat, topMessage, public: false, members: 1 }] : []
      }),
    history: async (chat, offsetId, minId) => {
      const error = failures[chatIdOf(chat)]?.shift()
      if (error) throw error
      await gate?.()
      const top = tops[chatIdOf(chat)] ?? 0
      const below = offsetId === 0 ? top + 1 : offsetId
      const ids: number[] = []
      for (let id = below - 1; id > minId && id > 0 && ids.length < 3; id--) ids.push(id)
      return ids.map((id): PageMessage => ({ id, date: NOW }))
    },
    memberCount: async () => null,
    ingest: async (lane, chat, messages) => {
      ingested.push({ lane, chatId: chatIdOf(chat), ids: messages.map((message) => message.id) })
    },
    historyDelivered: async () => undefined,
  }
  return { api, ingested }
}

/** Every reading is a second on, so pacing and retry backoffs pass quickly. */
const fastClock = () => {
  let now = NOW * 1000
  return () => (now += 1000)
}

/** Starts a run; `until` waits for what the test expects, then the run is stopped. */
function start(cursors: HistoryCursors, api: HistoryApi, stop = new AbortController()) {
  const sync = new HistorySync(cursors, api, log, stop.signal, fastClock())
  const running = sync.run()
  return {
    sync,
    async until(check: () => void) {
      await vi.waitFor(check, { timeout: 5_000 })
      stop.abort()
      await running
    },
  }
}

const rpc = (errorMessage: string) => Object.assign(new Error(errorMessage), { errorMessage })

describe('HistorySync', () => {
  it('backfills every chat newest first, and resumes where it stopped after a restart', async () => {
    const first = fakeApi({ tops: { 'user:1': 5 } })
    const cursors = await openCursors()
    // Stopped right after the first page, as a restart would.
    const stop = new AbortController()
    const ingest = first.api.ingest
    first.api.ingest = async (...args) => {
      await ingest(...args)
      stop.abort()
    }
    await start(cursors, first.api, stop).until(() => expect(first.ingested).toHaveLength(1))
    expect(first.ingested).toEqual([{ lane: 'history', chatId: 'user:1', ids: [5, 4, 3] }])

    const second = fakeApi({ tops: { 'user:1': 5 } })
    const reopened = await openCursors()
    await start(reopened, second.api).until(() =>
      expect(reopened.get('user:1')).toMatchObject({ done: true, oldestId: 1, newestId: 5 }),
    )
    expect(second.ingested).toEqual([{ lane: 'history', chatId: 'user:1', ids: [2, 1] }])
  })

  it('catches up what arrived while disconnected through the live lane', async () => {
    const cursors = await openCursors()
    cursors.set('user:1', cursor({ newestId: 3, oldestId: 1, done: true }))
    const { api, ingested } = fakeApi({ tops: { 'user:1': 7 } })
    await start(cursors, api).until(() => expect(cursors.isCaughtUp('user:1')).toBe(true))
    expect(ingested).toEqual([
      { lane: 'live', chatId: 'user:1', ids: [7, 6, 5] },
      { lane: 'live', chatId: 'user:1', ids: [4] },
    ])
    expect(cursors.get('user:1')?.newestId).toBe(7)
  })

  it('does not count a catch-up that began before a disconnect', async () => {
    const cursors = await openCursors()
    cursors.set('user:1', cursor({ newestId: 3, oldestId: 1, done: true }))
    let release: () => void = () => undefined
    let held = false
    const gate = () =>
      new Promise<void>((resolve) => {
        held = true
        release = resolve
      })
    const { api } = fakeApi({ tops: { 'user:1': 4 }, gate })
    const run = start(cursors, api)
    await vi.waitFor(() => expect(held).toBe(true))
    run.sync.disconnected()
    release()
    await run.until(() => expect(cursors.get('user:1')?.newestId).toBe(4))
    expect(cursors.isCaughtUp('user:1')).toBe(false)
    cursors.noteLive('user:1', 9)
    expect(cursors.get('user:1')?.newestId).toBe(4)
  })

  it('catches a chat up again when Telegram dropped its updates', async () => {
    const tops = { 'user:1': 3 }
    const cursors = await openCursors()
    cursors.set('user:1', cursor({ newestId: 3, oldestId: 1, done: true }))
    const { api, ingested } = fakeApi({ tops })
    const run = start(cursors, api)
    await vi.waitFor(() => expect(cursors.isCaughtUp('user:1')).toBe(true))
    tops['user:1'] = 5
    run.sync.resync('user:1')
    expect(cursors.isCaughtUp('user:1')).toBe(false)
    await run.until(() => expect(cursors.isCaughtUp('user:1')).toBe(true))
    expect(ingested).toEqual([{ lane: 'live', chatId: 'user:1', ids: [5, 4] }])
  })

  it('retries a failing chat later without holding up the others', async () => {
    const cursors = await openCursors()
    const { api, ingested } = fakeApi({
      tops: { 'user:1': 2, 'user:2': 2 },
      failures: { 'user:1': [new Error('no access hash for this chat yet')] },
    })
    await start(cursors, api).until(() => {
      expect(cursors.get('user:1')?.done).toBe(true)
      expect(cursors.get('user:2')?.done).toBe(true)
    })
    expect(ingested).toEqual([
      { lane: 'history', chatId: 'user:2', ids: [2, 1] },
      { lane: 'history', chatId: 'user:1', ids: [2, 1] },
    ])
  })

  it('parks a chat the account lost access to, until a message shows up in it', async () => {
    const cursors = await openCursors()
    const { api, ingested } = fakeApi({
      tops: { 'supergroup:1': 2, 'user:2': 2 },
      failures: { 'supergroup:1': [rpc('CHANNEL_PRIVATE')] },
    })
    await start(cursors, api).until(() => expect(cursors.get('user:2')?.done).toBe(true))
    expect(cursors.get('supergroup:1')).toMatchObject({ parked: true, done: false })
    expect(ingested.map((entry) => entry.chatId)).toEqual(['user:2'])
    expect(cursors.noteLive('supergroup:1', 3)).toBe(false)
    expect(cursors.get('supergroup:1')?.parked).toBe(false)
  })

  it('sleeps through a flood wait and carries on', async () => {
    const flood = Object.assign(new Error('A wait of 0 seconds is required'), {
      errorMessage: 'FLOOD',
      seconds: 0,
    })
    const cursors = await openCursors()
    cursors.set('user:1', cursor({ newestId: 2 }))
    const { api, ingested } = fakeApi({ tops: { 'user:1': 2 }, failures: { 'user:1': [flood] } })
    await start(cursors, api).until(() => expect(cursors.get('user:1')?.done).toBe(true))
    expect(ingested).toEqual([{ lane: 'history', chatId: 'user:1', ids: [2, 1] }])
  })
})
