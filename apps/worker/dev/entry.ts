// Local-only entry (wrangler.dev.jsonc). Production auth comes from Cloudflare
// Access via `ctx.access`, which does not exist under `wrangler dev`, so this
// wrapper supplies a fake one. Nothing here is reachable from wrangler.jsonc.
import type { ExecutionContext as AppExecutionContext } from 'hono'
import { parse, serialize } from 'hono/utils/cookie'
import worker from '../src/index'

type DevEnv = Env & { DEV_EMAIL: string }

const COOKIE = 'dev_email'

async function mediaInfo(db: D1Database, params: URLSearchParams) {
  const row = await db
    .prepare(
      `SELECT media_kind AS kind, media_size AS size, media_file_name AS fileName FROM messages
       WHERE account_id = ? AND chat_id = ? AND message_id = ? AND media_kind IS NOT NULL`,
    )
    .bind(params.get('accountId'), params.get('chatId'), params.get('messageId'))
    .first()
  return row ? Response.json(row) : new Response(null, { status: 404 })
}

/** `/__dev/as?email=…` switches this browser's identity; without `email` it resets to DEV_EMAIL. */
function switchIdentity(url: URL) {
  const email = url.searchParams.get('email')?.trim().toLowerCase()
  const cookie = email
    ? serialize(COOKIE, email, { path: '/', sameSite: 'Lax' })
    : serialize(COOKIE, '', { path: '/', maxAge: 0 })
  return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': cookie } })
}

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === '/__dev/as') return switchIdentity(url)
    // The dev scripts shape their fake data after the platform this Worker serves.
    if (url.pathname === '/__dev/platform') return new Response(env.PLATFORM)
    // What the real collector learns from the platform about a file it is asked to fetch.
    if (url.pathname === '/__dev/media') return mediaInfo(env.DB, url.searchParams)

    const email = parse(request.headers.get('cookie') ?? '', COOKIE)[COOKIE] || env.DEV_EMAIL
    const devCtx: AppExecutionContext = {
      waitUntil: (promise) => ctx.waitUntil(promise),
      passThroughOnException: () => ctx.passThroughOnException(),
      props: ctx.props,
      access: { aud: env.ACCESS_AUD, getIdentity: async () => ({ email }) },
    }
    return worker.fetch(request, env, devCtx)
  },
} satisfies ExportedHandler<DevEnv>
