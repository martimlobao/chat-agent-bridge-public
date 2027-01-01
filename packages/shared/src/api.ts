import { z } from 'zod'
import { EntityId, UnixSeconds } from './primitives'
import { LinkPrompt } from './sync'

/** Checked in this order: a stale `connected` report must never read as connected. */
export const LinkStatus = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('collector_offline'),
    /** Whether this account wants to be linked, so the app still offers the right action. */
    linked: z.boolean(),
    lastConnectedAt: UnixSeconds.nullable(),
  }),
  z.object({ status: z.literal('connected'), lastConnectedAt: UnixSeconds.nullable() }),
  /** Has credentials but the connection is down; the collector retries on its own. */
  z.object({ status: z.literal('reconnecting'), lastConnectedAt: UnixSeconds.nullable() }),
  z.object({
    status: z.literal('pairing'),
    /** Null until the collector has produced one; keep polling. */
    qr: z.string().nullable(),
    pairingCode: z.string().nullable(),
    /** What to type in the app; null while an answer is on its way to the collector. */
    prompt: LinkPrompt.nullable(),
    lastConnectedAt: UnixSeconds.nullable(),
  }),
  z.object({ status: z.literal('unlinked'), lastConnectedAt: UnixSeconds.nullable() }),
])
export type LinkStatus = z.infer<typeof LinkStatus>

/**
 * Keyset position: `at` is a unix-seconds sort key (message `sentAt`, or a
 * chat's last `sentAt`) and `id` breaks ties (message id or chat id). Both are
 * needed: many messages share a second.
 */
export const Cursor = z.object({ at: z.number().int().nonnegative(), id: EntityId })
export type Cursor = z.infer<typeof Cursor>

/** Wire format `<at>:<id>`; clients should treat it as opaque. */
export const encodeCursor = ({ at, id }: Cursor): string => `${at}:${id}`

export function decodeCursor(raw: string): Cursor | null {
  const match = /^(\d{1,15}):(.+)$/s.exec(raw)
  if (!match) return null
  const parsed = Cursor.safeParse({ at: Number(match[1]), id: match[2] })
  return parsed.success ? parsed.data : null
}

/** Query/argument schema: a cursor string, decoded during validation. */
export const CursorParam = z.string().transform((raw, ctx) => {
  const cursor = decodeCursor(raw)
  if (cursor) return cursor
  ctx.addIssue({ code: 'custom', message: 'invalid cursor' })
  return z.NEVER
})
