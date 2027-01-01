// Shared by the local dev scripts. They talk to `bun run dev:worker` over HTTP,
// through the same collector and user endpoints production uses.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AccountId, Platform } from '@bridge/shared'
import { z } from 'zod'

export const WORKER_URL = process.env.WORKER_URL ?? 'http://localhost:8787'
const COLLECTOR_TOKEN = 'dev-collector-token'

export async function collectorFetch(pathname: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${COLLECTOR_TOKEN}`)
  const response = await fetch(`${WORKER_URL}/collector${pathname}`, { ...init, headers })
  if (!response.ok) {
    throw new Error(`collector ${pathname}: ${response.status} ${await response.text()}`)
  }
  return response
}

export const collectorJson = (pathname: string, body: unknown) =>
  collectorFetch(pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

/** Calls the user API as `email`, the way a browser on the dev server would. */
export async function userFetch(email: string, pathname: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', `dev_email=${email}`)
  headers.set('origin', WORKER_URL)
  return fetch(`${WORKER_URL}/api${pathname}`, { ...init, headers })
}

/** The platform the running dev Worker serves (`--env telegram` or not). */
export async function workerPlatform(): Promise<Platform> {
  const response = await fetch(`${WORKER_URL}/__dev/platform`)
  if (!response.ok) throw new Error(`platform: ${response.status}`)
  return Platform.parse(await response.text())
}

const Me = z.object({ accountId: AccountId })

/** Provisions the account on first call, like a first sign-in. */
export async function signIn(email: string): Promise<AccountId> {
  const response = await userFetch(email, '/me')
  if (!response.ok) throw new Error(`sign-in as ${email}: ${response.status}`)
  return Me.parse(await response.json()).accountId
}

export const LinkMode = z.enum(['connected', 'reconnecting', 'pairing', 'unlinked', 'follow'])
export type LinkMode = z.infer<typeof LinkMode>

/**
 * What the fake collector reports. Accounts not listed behave like a real
 * collector ("follow"): they pair when asked and connect shortly after.
 */
const CollectorState = z.object({
  offline: z.boolean(),
  accounts: z.record(AccountId, z.object({ email: z.string(), mode: LinkMode })),
})
export type CollectorState = z.infer<typeof CollectorState>

const STATE_FILE = path.join(import.meta.dirname, '..', '.wrangler', 'dev-collector.json')

export function readState(): CollectorState {
  try {
    return CollectorState.parse(JSON.parse(readFileSync(STATE_FILE, 'utf8')))
  } catch {
    return { offline: false, accounts: {} }
  }
}

export function writeState(state: CollectorState) {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`)
}
