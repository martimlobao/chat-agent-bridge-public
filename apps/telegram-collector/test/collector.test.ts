import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogger } from '@bridge/collector-core'
import type { AccountId, SyncRequest } from '@bridge/shared'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Collector } from '../src/collector'

const kept: AccountId = 'keptkeptkeptkeptkeptkept'
const gone: AccountId = 'gonegonegonegonegonegone'
const pairing: AccountId = 'pairpairpairpairpairpair'

let dataDir: string
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'collector-'))
})
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

const failed = { ok: false as const, status: 500 }

it('deletes everything kept for an account the Worker no longer lists, and nothing else', async () => {
  const gonePaths = ['accounts', 'outbox', 'sent'].map((root) => path.join(dataDir, root, gone))
  for (const dir of gonePaths) await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dataDir, 'accounts', gone, 'session.json'),
    JSON.stringify({ session: '', linked: true }),
  )
  // A login interrupted by a restart can never complete: it is cleared at start.
  await mkdir(path.join(dataDir, 'accounts', pairing), { recursive: true })
  await writeFile(
    path.join(dataDir, 'accounts', pairing, 'session.json'),
    JSON.stringify({ session: '', linked: false }),
  )
  await mkdir(path.join(dataDir, 'outbox', kept), { recursive: true })

  const requests: SyncRequest[] = []
  const collector = new Collector(
    dataDir,
    { apiId: 1, apiHash: '0'.repeat(32) },
    {
      sync: async (request) => {
        requests.push(request)
        return {
          ok: true,
          response: {
            accounts: [
              {
                accountId: kept,
                wantLinked: false,
                pairing: null,
                answer: null,
                outgoing: [],
                mediaRequests: [],
              },
            ],
          },
        }
      },
      ingest: async () => ({ result: 'delivered' }),
      putMedia: async () => 200,
      createUpload: async () => failed,
      putPart: async () => failed,
      completeUpload: async () => failed,
      abortUpload: async () => failed,
    },
    createLogger('silent'),
  )
  await collector.init()
  expect(existsSync(path.join(dataDir, 'accounts', pairing))).toBe(false)
  collector.start()
  for (let i = 0; i < 200 && gonePaths.some(existsSync); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await collector.shutdown()

  expect(gonePaths.filter(existsSync)).toEqual([])
  expect(existsSync(path.join(dataDir, 'outbox', kept))).toBe(true)
  // Reported as it was found; the Worker ignores what it does not know.
  expect(requests[0]).toEqual({
    sessions: [{ accountId: gone, state: 'connecting', qr: null, pairingCode: null, prompt: null }],
    outcomes: [],
    mediaReports: [],
  })
  expect(collector.report()).toEqual([])
})
