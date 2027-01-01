import type { AccountId, Platform } from '@bridge/shared'
import { zValidator } from '@hono/zod-validator'
import type { ValidationTargets } from 'hono'
import type { z } from 'zod'

declare module 'hono' {
  // The Workers runtime sets this when the request came through Cloudflare Access.
  interface ExecutionContext {
    readonly access?: CloudflareAccessContext
  }
}

export type Account = { id: AccountId; email: string }

export type AppEnv = {
  Bindings: Env
  /** `platform` is the deployment's `PLATFORM` var, checked on every request. */
  Variables: { account: Account; platform: Platform }
}

export const nowSeconds = () => Math.floor(Date.now() / 1000)

export const validate = <Target extends keyof ValidationTargets, Schema extends z.ZodType>(
  target: Target,
  schema: Schema,
) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) return c.json({ error: 'invalid_request' } as const, 400)
  })
