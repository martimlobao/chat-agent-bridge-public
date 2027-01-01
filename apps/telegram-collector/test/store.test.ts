import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogger } from '@bridge/collector-core'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { scanLinkedAccounts } from '../src/store'

let dataDir: string
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'store-'))
})
afterEach(() => rm(dataDir, { recursive: true, force: true }))

async function account(name: string, sessionJson: string | null) {
  const dir = path.join(dataDir, 'accounts', name)
  await mkdir(dir, { recursive: true })
  if (sessionJson !== null) await writeFile(path.join(dir, 'session.json'), sessionJson)
  return dir
}

it('starts linked accounts, clears interrupted logins, and leaves unreadable sessions alone', async () => {
  await account('linkedlinkedlinkedlinked', JSON.stringify({ session: '', linked: true }))
  // Written by a newer version: unknown fields do not unlink it.
  await account('newernewernewernewernewe', JSON.stringify({ session: '', linked: true, v: 2 }))
  const pairing = await account(
    'pairpairpairpairpairpair',
    JSON.stringify({ session: '', linked: false }),
  )
  const empty = await account('emptyemptyemptyemptyempt', null)
  const unreadable = await account('oddsoddsoddsoddsoddsodds', '{"session": 5')

  const linked = await scanLinkedAccounts(dataDir, createLogger('silent'))

  expect(linked.sort()).toEqual(['linkedlinkedlinkedlinked', 'newernewernewernewernewe'])
  expect(existsSync(pairing)).toBe(false)
  expect(existsSync(empty)).toBe(false)
  expect(existsSync(unreadable)).toBe(true)
})
