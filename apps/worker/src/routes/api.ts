import {
  CursorParam,
  EntityId,
  isInlineMedia,
  LinkAnswer,
  PairingPhone,
  PLATFORMS,
} from '@bridge/shared'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { accessAuth, requireAppOrigin } from '../auth'
import { type AppEnv, nowSeconds, validate } from '../context'
import { getLinkStatus, requestPairing, submitAnswer, unlinkStatement } from '../link'
import { attachmentDisposition, deleteMediaPrefix, mediaPrefix, parseRange } from '../media'
import { forgetMissingFile, type MediaContext, mediaContext } from '../media-requests'
import {
  getMediaRef,
  getMessageMedia,
  getMessages,
  listChats,
  type MessagePage,
  requestMedia,
  search,
} from '../queries'
import { failPendingStatement, isSendEnabled, setSendEnabled } from '../send'

const Limit = (max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d{1,4}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(max))
    .default(fallback)

const MessagesQuery = z
  .strictObject({
    before: CursorParam.optional(),
    after: CursorParam.optional(),
    around: EntityId.optional(),
    limit: Limit(200, 50),
  })
  .refine(
    (query) => [query.before, query.after, query.around].filter((v) => v !== undefined).length <= 1,
    { message: 'use at most one of before, after, around' },
  )

const PairRequest = z.strictObject({
  phone: z
    .string()
    .transform((phone) => phone.replace(/\D/g, ''))
    .pipe(PairingPhone)
    .nullable(),
})

const MESSAGE_DELETE_CHUNK = 2000

const MediaParams = z.object({ chatId: EntityId, messageId: EntityId })

const contextOf = (c: Context<AppEnv>): MediaContext =>
  mediaContext(c.get('platform'), nowSeconds())

export const api = new Hono<AppEnv>()
  .use(accessAuth, requireAppOrigin)
  .get('/me', async (c) => {
    const { id, email } = c.get('account')
    return c.json(
      {
        email,
        accountId: id,
        link: await getLinkStatus(c.env.DB, id, nowSeconds()),
        sendEnabled: await isSendEnabled(c.env.DB, id),
      },
      200,
    )
  })
  // Only here, behind Access and the app origin: an MCP client can never turn sending on.
  .put('/send-enabled', validate('json', z.strictObject({ enabled: z.boolean() })), async (c) => {
    const { id } = c.get('account')
    const { enabled } = c.req.valid('json')
    await setSendEnabled(c.env.DB, id, enabled)
    return c.json({ sendEnabled: enabled }, 200)
  })
  .get(
    '/chats',
    validate('query', z.strictObject({ cursor: CursorParam.optional(), limit: Limit(100, 50) })),
    async (c) => {
      const { cursor, limit } = c.req.valid('query')
      const options = { platform: c.get('platform'), cursor, limit }
      return c.json(await listChats(c.env.DB, c.get('account').id, options), 200)
    },
  )
  .get(
    '/chats/:chatId/messages',
    validate('param', z.object({ chatId: EntityId })),
    validate('query', MessagesQuery),
    async (c) => {
      const { chatId } = c.req.valid('param')
      const { before, after, around, limit } = c.req.valid('query')
      const page: MessagePage = before
        ? { kind: 'before', cursor: before }
        : after
          ? { kind: 'after', cursor: after }
          : around
            ? { kind: 'around', messageId: around }
            : { kind: 'latest' }
      const result = await getMessages(
        c.env.DB,
        c.get('account').id,
        chatId,
        page,
        limit,
        contextOf(c),
      )
      if (!result) return c.json({ error: 'message_not_found' }, 404)
      return c.json(result, 200)
    },
  )
  .get(
    '/search',
    validate('query', z.strictObject({ q: z.string().trim().min(2).max(200) })),
    async (c) => {
      const { q } = c.req.valid('query')
      const { id } = c.get('account')
      return c.json(await search(c.env.DB, id, c.get('platform'), q, contextOf(c)), 200)
    },
  )
  .get('/media/:chatId/:messageId', validate('param', MediaParams), async (c) => {
    const { chatId, messageId } = c.req.valid('param')
    const { id } = c.get('account')
    const context = contextOf(c)
    const ref = await getMediaRef(c.env.DB, id, chatId, messageId, context)
    if (!ref) return c.json({ error: 'not_found' }, 404)
    const headers: Record<string, string> = {
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
      // The file is third-party content: if opened directly it must not run anything.
      'content-security-policy': "default-src 'none'; sandbox",
      ...(isInlineMedia(ref.kind, ref.mime)
        ? { 'content-type': ref.mime, 'content-disposition': 'inline' }
        : {
            'content-type': 'application/octet-stream',
            'content-disposition': attachmentDisposition(
              ref.fileName ?? `${c.get('platform')}-${ref.kind}`,
            ),
          }),
    }
    const range = parseRange(c.req.header('range'), ref.size)
    if (range === 'unsatisfiable') {
      return c.body(null, 416, { ...headers, 'content-range': `bytes */${ref.size}` })
    }
    const object = await c.env.MEDIA.get(ref.key, range ? { range } : {})
    if (!object) {
      await forgetMissingFile(c.env.DB, context.policy, id, chatId, messageId)
      return c.json({ error: 'not_found' }, 404)
    }
    if (!range) return c.body(object.body, 200, { ...headers, 'content-length': String(ref.size) })
    return c.body(object.body, 206, {
      ...headers,
      'content-length': String(range.length),
      'content-range': `bytes ${range.offset}-${range.offset + range.length - 1}/${ref.size}`,
    })
  })
  // What the web app polls while a file is being fetched.
  .get('/media/:chatId/:messageId/state', validate('param', MediaParams), async (c) => {
    const { chatId, messageId } = c.req.valid('param')
    const media = await getMessageMedia(
      c.env.DB,
      c.get('account').id,
      chatId,
      messageId,
      contextOf(c),
    )
    if (!media) return c.json({ error: 'not_found' }, 404)
    return c.json({ media }, 200)
  })
  /** Asks the collector to fetch a file; a no-op while one is stored or already on its way. */
  .post('/media/:chatId/:messageId/request', validate('param', MediaParams), async (c) => {
    const { chatId, messageId } = c.req.valid('param')
    const context = contextOf(c)
    if (context.policy !== 'on_demand') return c.json({ error: 'not_on_demand' }, 409)
    const media = await requestMedia(c.env.DB, c.get('account').id, chatId, messageId, context)
    if (!media) return c.json({ error: 'not_found' }, 404)
    if (media.availability === 'unavailable') return c.json({ error: 'unavailable' }, 409)
    return c.json({ media }, 200)
  })
  .post('/link/pair', validate('json', PairRequest), async (c) => {
    const { id } = c.get('account')
    const now = nowSeconds()
    if (!(await requestPairing(c.env.DB, id, c.req.valid('json').phone, now))) {
      return c.json({ error: 'rate_limited' }, 429)
    }
    return c.json({ link: await getLinkStatus(c.env.DB, id, now) }, 200)
  })
  // A login code or password, never logged: it only waits here for the next sync.
  .post('/link/answer', validate('json', LinkAnswer), async (c) => {
    const { id } = c.get('account')
    const now = nowSeconds()
    if (!(await submitAnswer(c.env.DB, id, c.req.valid('json'), now))) {
      return c.json({ error: 'not_waiting' }, 409)
    }
    return c.json({ link: await getLinkStatus(c.env.DB, id, now) }, 200)
  })
  .post('/link/disconnect', async (c) => {
    const { id } = c.get('account')
    const reason = `${PLATFORMS[c.get('platform')].name} was disconnected`
    await c.env.DB.batch([
      unlinkStatement(c.env.DB, id),
      failPendingStatement(c.env.DB, id, reason),
    ])
    return c.json({ link: await getLinkStatus(c.env.DB, id, nowSeconds()) }, 200)
  })
  .delete(
    '/archive',
    validate('header', z.object({ 'x-confirm': z.literal('DELETE') })),
    async (c) => {
      const db = c.env.DB
      const { id } = c.get('account')
      await unlinkStatement(db, id).run()
      // Chunked: one DELETE over a full-history archive (plus FTS triggers)
      // could exceed D1's per-query time limit.
      let deleted: number
      do {
        const { meta } = await db
          .prepare(
            'DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE account_id = ? LIMIT ?)',
          )
          .bind(id, MESSAGE_DELETE_CHUNK)
          .run()
        deleted = meta.changes
      } while (deleted > 0)
      await db.batch(
        [
          'chats',
          'contacts',
          'reactions',
          'poll_votes',
          'pending_changes',
          'message_versions',
          'outgoing_messages',
          'media_requests',
        ].map((table) => db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).bind(id)),
      )
      await deleteMediaPrefix(c.env.MEDIA, mediaPrefix(id))
      return c.json({ ok: true }, 200)
    },
  )
