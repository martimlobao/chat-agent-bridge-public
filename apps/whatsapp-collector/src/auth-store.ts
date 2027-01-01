import { readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Logger } from '@bridge/collector-core'
import { AccountId } from '@bridge/shared'
import { z } from 'zod'

/** Baileys writes `account` only once the phone accepted the device (pair-success). */
const LinkedCreds = z.object({ account: z.record(z.string(), z.unknown()) })

export const authDirFor = (dataDir: string, accountId: AccountId) =>
  path.join(dataDir, 'auth', accountId)

export async function isLinked(dir: string): Promise<boolean> {
  try {
    return LinkedCreds.safeParse(JSON.parse(await readFile(path.join(dir, 'creds.json'), 'utf8')))
      .success
  } catch {
    return false
  }
}

export const deleteAuth = (dir: string) => rm(dir, { recursive: true, force: true })

/**
 * Returns the accounts with linked credentials on disk. Unlinked leftovers
 * (a pairing interrupted by a restart) are deleted: they can never connect.
 */
export async function scanLinkedAccounts(dataDir: string, log: Logger): Promise<AccountId[]> {
  const root = path.join(dataDir, 'auth')
  const names = await readdir(root).catch(() => [])
  const linked: AccountId[] = []
  for (const name of names) {
    const accountId = AccountId.safeParse(name)
    if (!accountId.success) {
      log.warn({ dir: name }, 'ignoring unexpected auth directory')
      continue
    }
    const dir = authDirFor(dataDir, accountId.data)
    if (await isLinked(dir)) linked.push(accountId.data)
    else await deleteAuth(dir)
  }
  return linked
}
