import { AccountId } from '@bridge/shared'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { type AppEnv, nowSeconds } from './context'

const ACCOUNT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

function randomAccountId(): AccountId {
  let id = ''
  while (id.length < 24) {
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
      // Rejection sampling keeps every character equally likely.
      if (byte < 252 && id.length < 24) id += ACCOUNT_ID_ALPHABET[byte % 36]
    }
  }
  return AccountId.parse(id)
}

const AccountRow = z.object({ id: AccountId })

async function provisionAccount(db: D1Database, email: string): Promise<AccountId> {
  const findAccount = db.prepare('SELECT id FROM accounts WHERE email = ?').bind(email)
  const existing = await findAccount.first()
  if (existing) return AccountRow.parse(existing).id

  const [, , created] = await db.batch([
    db
      .prepare(
        'INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING',
      )
      .bind(randomAccountId(), email, nowSeconds()),
    db
      .prepare(
        'INSERT INTO links (account_id) SELECT id FROM accounts WHERE email = ? ON CONFLICT DO NOTHING',
      )
      .bind(email),
    findAccount,
  ])
  return AccountRow.parse(created?.results[0]).id
}

const AccessClaims = z.object({ email: z.string() })

const accessKeys = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

/** Verifies the token Cloudflare Access attaches to every request it lets through. */
async function emailFromAccessToken(env: Env, token: string): Promise<string | undefined> {
  const issuer = env.ACCESS_ISSUER
  const keys =
    accessKeys.get(issuer) ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`))
  accessKeys.set(issuer, keys)
  try {
    const { payload } = await jwtVerify(token, keys, { issuer, audience: env.ACCESS_AUD })
    return AccessClaims.safeParse(payload).data?.email
  } catch {
    return undefined
  }
}

/**
 * The runtime exposes the Access identity as `ctx.access` only for Workers that
 * have Access attached to them; behind an Access application on the hostname it
 * is absent, so the signed header is verified instead.
 */
async function accessEmail(c: Context<AppEnv>): Promise<string | undefined> {
  const access = c.executionCtx.access
  if (access) {
    if (access.aud !== c.env.ACCESS_AUD) return undefined
    return (await access.getIdentity().catch(() => undefined))?.email
  }
  const token = c.req.header('cf-access-jwt-assertion')
  return token ? emailFromAccessToken(c.env, token) : undefined
}

/** Cloudflare Access is the only allowlist: any identity it lets through gets an account. */
export const accessAuth = createMiddleware<AppEnv>(async (c, next) => {
  const email = (await accessEmail(c))?.trim().toLowerCase()
  if (!email) return c.json({ error: 'access_required' }, 403)
  c.set('account', { id: await provisionAccount(c.env.DB, email), email })
  await next()
})

/** CSRF guard for cookie-authenticated mutations. */
export const requireAppOrigin = createMiddleware<AppEnv>(async (c, next) => {
  const safe = c.req.method === 'GET' || c.req.method === 'HEAD'
  if (!safe && c.req.header('origin') !== c.env.APP_ORIGIN) {
    return c.json({ error: 'invalid_origin' }, 403)
  }
  await next()
})

const sha256 = async (text: string) =>
  crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))

export const collectorAuth = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  const expected = c.env.COLLECTOR_TOKEN
  const header = c.req.header('authorization') ?? ''
  const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  // Hashing first makes the comparison constant-time regardless of length.
  const authorized =
    expected.length > 0 &&
    provided.length > 0 &&
    crypto.subtle.timingSafeEqual(await sha256(provided), await sha256(expected))
  if (!authorized) return c.json({ error: 'unauthorized' }, 401)
  await next()
})
