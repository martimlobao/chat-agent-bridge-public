import { Platform } from '@bridge/shared'
import { Hono } from 'hono'
import type { AppEnv } from './context'
import { api } from './routes/api'
import { collector } from './routes/collector'
import { mcp } from './routes/mcp'

const app = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.set('platform', Platform.parse(c.env.PLATFORM))
    await next()
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store')
    c.res.headers.set('x-content-type-options', 'nosniff')
    c.res.headers.set('referrer-policy', 'no-referrer')
  })
  .route('/api', api)
  .route('/mcp', mcp)
  .route('/collector', collector)

app.notFound((c) => c.json({ error: 'not_found' }, 404))
app.onError((error, c) => {
  console.error('request failed', error.name)
  return c.json({ error: 'internal_error' }, 500)
})

export type AppType = typeof app

export default { fetch: app.fetch } satisfies ExportedHandler<Env>
