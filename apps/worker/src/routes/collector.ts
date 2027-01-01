import {
  AccountId,
  EntityId,
  IngestRequest,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_PARTS,
  MAX_ON_DEMAND_BYTES,
  PLATFORMS,
  SyncRequest,
  type SyncResponse,
} from '@bridge/shared'
import { type Context, Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { collectorAuth } from '../auth'
import { type AppEnv, nowSeconds, validate } from '../context'
import { ingest } from '../ingest'
import { syncCollector } from '../link'
import { mediaKey } from '../media'
import { markStoredStatements } from '../media-requests'

const accountExists = async (db: D1Database, accountId: AccountId) =>
  (await db.prepare('SELECT 1 FROM accounts WHERE id = ?').bind(accountId).first()) !== null

const MediaParams = z.object({ accountId: AccountId, chatId: EntityId, messageId: EntityId })
const UploadParams = MediaParams.extend({ uploadId: z.string().min(1).max(1024) })
const PartParams = UploadParams.extend({
  partNumber: z
    .string()
    .regex(/^\d{1,5}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_MEDIA_PARTS)),
})
const UploadSize = z.number().int().positive().max(MAX_ON_DEMAND_BYTES)
/** Kept on the upload itself, so completing it is checked against what was declared. */
const DeclaredSize = z.object({
  size: z
    .string()
    .regex(/^\d{1,15}$/)
    .transform(Number)
    .pipe(UploadSize),
})
const CompleteUpload = z.strictObject({
  parts: z
    .array(
      z.strictObject({
        partNumber: z.number().int().min(1).max(MAX_MEDIA_PARTS),
        etag: z.string().min(1).max(256),
      }),
    )
    .min(1)
    .max(MAX_MEDIA_PARTS),
})

const SqlBool = z.union([z.literal(0), z.literal(1)])
const MessageState = z.object({ deleted: SqlBool, has_media: SqlBool }).nullable()

const ContentLength = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number)

type MediaTarget = z.infer<typeof MediaParams>

/** Why a file cannot be uploaded for this message right now, if it cannot. */
async function uploadRefusal(db: D1Database, { accountId, chatId, messageId }: MediaTarget) {
  if (!(await accountExists(db, accountId)))
    return { error: 'unknown_account', status: 400 } as const
  const message = MessageState.parse(
    await db
      .prepare(
        `SELECT deleted_at IS NOT NULL AS deleted, media_kind IS NOT NULL AS has_media
         FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?`,
      )
      .bind(accountId, chatId, messageId)
      .first(),
  )
  // The collector flushes events before media, so a missing row is a transient ordering issue.
  if (!message) return { error: 'message_not_found', status: 409 } as const
  if (message.deleted === 1) return { error: 'message_deleted', status: 410 } as const
  if (message.has_media === 0) return { error: 'no_media', status: 422 } as const
  return null
}

/**
 * Records the stored file. If the message was deleted while it was uploading, the delete
 * already ran and found nothing, so the file is removed here instead.
 */
async function markStored(
  db: D1Database,
  bucket: R2Bucket,
  target: MediaTarget,
  key: string,
  size: number,
) {
  const [update] = await db.batch(
    markStoredStatements(db, target, { key, size, now: nowSeconds() }),
  )
  if (update?.meta.changes !== 0) return true
  await bucket.delete(key)
  return false
}

/** Streams exactly the declared Content-Length; null when the header is missing or out of range. */
function fixedBody(c: Context<AppEnv>, max: number) {
  const declared = ContentLength.safeParse(c.req.header('content-length'))
  if (!declared.success) return { error: 'length_required', status: 411 } as const
  const length = declared.data
  if (length > max) return { error: 'too_large', status: 413 } as const
  const body = c.req.raw.body
  if (length === 0 || !body) return { error: 'empty', status: 400 } as const
  return { length, body }
}

/**
 * Pipes `body` into whatever `store` makes of a stream of exactly `length` bytes.
 * FixedLengthStream gives R2 a known length and errors if the body differs from it. Both sides
 * are awaited so a short or long body never leaves a rejection unhandled.
 */
async function pipeFixed<T>(
  body: ReadableStream,
  length: number,
  store: (stream: ReadableStream) => Promise<T>,
) {
  const fixed = new FixedLengthStream(length)
  const [stored, piped] = await Promise.allSettled([
    store(fixed.readable),
    body.pipeTo(fixed.writable),
  ])
  return stored.status === 'fulfilled' && piped.status === 'fulfilled' ? stored.value : null
}

const onDemandOnly = createMiddleware<AppEnv>(async (c, next) => {
  if (PLATFORMS[c.get('platform')].media !== 'on_demand') {
    return c.json({ error: 'not_on_demand' }, 404)
  }
  await next()
})

export const collector = new Hono<AppEnv>()
  .use(collectorAuth)
  .post('/sync', validate('json', SyncRequest), async (c) => {
    const { sessions, outcomes, mediaReports } = c.req.valid('json')
    const policy = PLATFORMS[c.get('platform')].media
    const accounts = await syncCollector(
      c.env.DB,
      sessions,
      outcomes,
      mediaReports,
      policy,
      nowSeconds(),
    )
    return c.json({ accounts } satisfies SyncResponse, 200)
  })
  .post('/ingest', validate('json', IngestRequest), async (c) => {
    const { accountId, events } = c.req.valid('json')
    // WhatsApp message ids are only unique per chat, so a delete there must name its chat.
    const chatless = events.some((event) => event.kind === 'messageDelete' && event.chatId === null)
    if (chatless && c.get('platform') === 'whatsapp') {
      return c.json({ error: 'invalid_request' }, 400)
    }
    if (!(await accountExists(c.env.DB, accountId))) {
      return c.json({ error: 'unknown_account' }, 400)
    }
    await ingest(c.env.DB, c.env.MEDIA, accountId, events, nowSeconds())
    return c.json({ ok: true }, 200)
  })
  // One request per file, up to MAX_MEDIA_BYTES. Larger files on on-demand platforms go through
  // the multipart endpoints below.
  .put('/media/:accountId/:chatId/:messageId', validate('param', MediaParams), async (c) => {
    const target = c.req.valid('param')
    // Checked before reading anything: the body is streamed to R2, never buffered.
    const upload = fixedBody(c, MAX_MEDIA_BYTES)
    if ('error' in upload) return c.json({ error: upload.error }, upload.status)
    const refusal = await uploadRefusal(c.env.DB, target)
    if (refusal) return c.json({ error: refusal.error }, refusal.status)

    const key = await mediaKey(target.accountId, target.chatId, target.messageId)
    const stored = await pipeFixed(upload.body, upload.length, (stream) =>
      c.env.MEDIA.put(key, stream),
    )
    if (!stored) return c.json({ error: 'length_mismatch' }, 400)
    if (!(await markStored(c.env.DB, c.env.MEDIA, target, key, upload.length))) {
      return c.json({ error: 'message_deleted' }, 410)
    }
    return c.json({ ok: true }, 200)
  })
  // Multipart uploads, proxied to R2 so the collector needs no R2 credentials. Each part is one
  // request under the Workers body limit; see MEDIA_PART_BYTES.
  .post(
    '/media/:accountId/:chatId/:messageId/uploads',
    onDemandOnly,
    validate('param', MediaParams),
    validate('json', z.strictObject({ size: UploadSize })),
    async (c) => {
      const target = c.req.valid('param')
      const refusal = await uploadRefusal(c.env.DB, target)
      if (refusal) return c.json({ error: refusal.error }, refusal.status)
      const key = await mediaKey(target.accountId, target.chatId, target.messageId)
      const { size } = c.req.valid('json')
      const upload = await c.env.MEDIA.createMultipartUpload(key, {
        customMetadata: { size: String(size) },
      })
      return c.json({ uploadId: upload.uploadId }, 200)
    },
  )
  .put(
    '/media/:accountId/:chatId/:messageId/uploads/:uploadId/parts/:partNumber',
    onDemandOnly,
    validate('param', PartParams),
    async (c) => {
      const { accountId, chatId, messageId, uploadId, partNumber } = c.req.valid('param')
      const part = fixedBody(c, MAX_MEDIA_BYTES)
      if ('error' in part) return c.json({ error: part.error }, part.status)
      const key = await mediaKey(accountId, chatId, messageId)
      const upload = c.env.MEDIA.resumeMultipartUpload(key, uploadId)
      // Also null for an upload id R2 does not know for this key.
      const uploaded = await pipeFixed(part.body, part.length, (stream) =>
        upload.uploadPart(partNumber, stream),
      )
      if (!uploaded) return c.json({ error: 'upload_failed' }, 400)
      return c.json({ etag: uploaded.etag }, 200)
    },
  )
  .post(
    '/media/:accountId/:chatId/:messageId/uploads/:uploadId/complete',
    onDemandOnly,
    validate('param', UploadParams),
    validate('json', CompleteUpload),
    async (c) => {
      const { uploadId, ...target } = c.req.valid('param')
      const { parts } = c.req.valid('json')
      const key = await mediaKey(target.accountId, target.chatId, target.messageId)
      const upload = c.env.MEDIA.resumeMultipartUpload(key, uploadId)
      const object = await upload.complete(parts).catch(() => null)
      if (!object) return c.json({ error: 'upload_failed' }, 400)
      const declared = DeclaredSize.safeParse(object.customMetadata)
      const size = object.size
      if (!declared.success || declared.data.size !== size) {
        await c.env.MEDIA.delete(key)
        return c.json({ error: 'length_mismatch' }, 400)
      }
      if (!(await markStored(c.env.DB, c.env.MEDIA, target, key, size))) {
        return c.json({ error: 'message_deleted' }, 410)
      }
      return c.json({ ok: true }, 200)
    },
  )
  .delete(
    '/media/:accountId/:chatId/:messageId/uploads/:uploadId',
    onDemandOnly,
    validate('param', UploadParams),
    async (c) => {
      const { accountId, chatId, messageId, uploadId } = c.req.valid('param')
      const key = await mediaKey(accountId, chatId, messageId)
      // Aborting an upload that is already gone is fine: either way nothing is left of it.
      await c.env.MEDIA.resumeMultipartUpload(key, uploadId)
        .abort()
        .catch(() => undefined)
      return c.json({ ok: true }, 200)
    },
  )
