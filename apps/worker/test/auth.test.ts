import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'
import { APP_ORIGIN, collectorRequest, ingest, message, send, signIn } from './helpers'

describe('user auth', () => {
  it('provisions an account on first login and reuses it after', async () => {
    const first = await signIn('  Alice@Example.com ')
    const again = await signIn('alice@example.com')
    const other = await signIn('bob@example.com')

    expect(first.email).toBe('alice@example.com')
    expect(first.accountId).toMatch(/^[a-z0-9]{24}$/)
    expect(again.accountId).toBe(first.accountId)
    expect(other.accountId).not.toBe(first.accountId)
  })

  it('rejects requests without an Access identity or with the wrong audience', async () => {
    for (const request of [
      () => new Request(`${APP_ORIGIN}/api/me`),
      () =>
        new Request(`${APP_ORIGIN}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
    ]) {
      expect((await send(request())).status).toBe(403)
      expect((await send(request(), { aud: 'other-aud', email: 'a@example.com' })).status).toBe(403)
    }
  })

  it('accepts the signed Access header when the runtime gives no Access context', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] }
    vi.stubGlobal('fetch', async () => Response.json(jwks))
    const token = (audience: string) =>
      new SignJWT({ email: 'Header@Example.com' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer('https://access.test')
        .setAudience(audience)
        .setExpirationTime('5m')
        .sign(privateKey)
    const me = (jwt: string) =>
      send(new Request(`${APP_ORIGIN}/api/me`, { headers: { 'cf-access-jwt-assertion': jwt } }))

    const ok = await me(await token('test-aud'))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ email: 'header@example.com' })
    expect((await me(await token('other-aud'))).status).toBe(403)
    expect((await me('not-a-token')).status).toBe(403)
    vi.unstubAllGlobals()
  })

  it('rejects cross-origin mutations', async () => {
    const response = await send(
      new Request(`${APP_ORIGIN}/api/link/disconnect`, {
        method: 'POST',
        headers: { origin: 'https://evil.test' },
      }),
      { aud: 'test-aud', email: 'alice@example.com' },
    )
    expect(response.status).toBe(403)
  })
})

describe('collector auth', () => {
  it('requires the bearer token', async () => {
    expect((await collectorRequest('/sync', { method: 'POST', token: null })).status).toBe(401)
    expect((await collectorRequest('/sync', { method: 'POST', token: 'wrong' })).status).toBe(401)
  })

  it('rejects ingest for unknown account ids', async () => {
    const unknown = 'a'.repeat(24)
    await expect(ingest(unknown, [message({ chatId: 'c', messageId: 'm' })])).rejects.toThrow(/400/)
  })
})
