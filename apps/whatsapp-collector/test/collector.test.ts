import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogger } from '@bridge/collector-core'
import type { AccountId } from '@bridge/shared'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Collector } from '../src/collector'

const kept: AccountId = 'keptkeptkeptkeptkeptkept'
const gone: AccountId = 'gonegonegonegonegonegone'

let dataDir: string
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'collector-'))
})
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

it('deletes everything kept for an account the Worker no longer lists, and nothing else', async () => {
  const gonePaths = ['auth', 'outbox', 'polls', 'media', 'sent'].map((root) =>
    path.join(dataDir, root, gone),
  )
  for (const dir of gonePaths) await mkdir(dir, { recursive: true })
  await writeFile(path.join(dataDir, 'auth', gone, 'creds.json'), JSON.stringify({ account: {} }))
  await mkdir(path.join(dataDir, 'outbox', kept), { recursive: true })

  const reports: string[][] = []
  const collector = new Collector(
    dataDir,
    {
      sync: async ({ sessions }) => {
        reports.push(sessions.map((session) => session.accountId))
        return {
          ok: true,
          response: {
            accounts: [
              { accountId: kept, wantLinked: false, pairing: null, answer: null, outgoing: [] },
            ],
          },
        }
      },
      ingest: async () => ({ result: 'delivered' }),
      putMedia: async () => 200,
    },
    createLogger('silent'),
  )
  await collector.init()
  collector.start()
  for (let i = 0; i < 200 && gonePaths.some(existsSync); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await collector.shutdown()

  expect(gonePaths.filter(existsSync)).toEqual([])
  expect(existsSync(path.join(dataDir, 'outbox', kept))).toBe(true)
  // Reported as it was found; the Worker ignores what it does not know.
  expect(reports[0]).toEqual([gone])
  expect(collector.report()).toEqual([])
})
