import { createHash } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  type AccountId,
  EntityId,
  OUTGOING_MAX_AGE_SECONDS,
  type OutgoingMessage,
  type OutgoingOutcome,
  UnixSeconds,
} from '@bridge/shared'
import { z } from 'zod'
import { describeError, type Logger } from './log'

export type SendResult =
  /** `sentMessageId`: the id the platform gave the message (WhatsApp: the Worker's id). */
  | { status: 'sent'; chatId: string; sentAt: number; sentMessageId: string }
  | { status: 'failed'; reason: string }

/** Hands one message to the platform; throws when it cannot tell whether it went out. */
export type SendMessage = (message: OutgoingMessage) => Promise<SendResult>

const Marker = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('sending') }),
  z.strictObject({
    status: z.literal('sent'),
    chatId: EntityId,
    sentAt: UnixSeconds,
    // WhatsApp markers written before this field existed lack it; there it is the message id.
    sentMessageId: EntityId.optional(),
  }),
  z.strictObject({ status: z.literal('failed'), reason: z.string().min(1).max(200) }),
])
type Marker = z.infer<typeof Marker>

/** Far longer than the Worker keeps listing a message, so a marker is never pruned too early. */
const MARKER_KEEP_MS = 24 * 60 * 60 * 1000
const PRUNE_EVERY_MS = 60 * 60 * 1000

const clip = (reason: string) => reason.slice(0, 200)

/**
 * Sends outgoing messages at most once, never late. A marker for the message id is created
 * exclusively under `dir` before the platform is asked to send, so neither the Worker listing it again
 * nor a restart can send it a second time; an existing marker is reported instead. Outcomes wait
 * here until a sync request carries them to the Worker.
 */
export class Sender {
  private readonly inFlight = new Set<string>()
  private outcomes: OutgoingOutcome[] = []
  private prunedAt = 0

  constructor(
    private readonly dir: string,
    private readonly log: Logger,
    private readonly nowMs = () => Date.now(),
  ) {}

  /**
   * Sends (or reports) each message not already being sent. `send` is null while the account is
   * not connected: the message then stays pending until it connects or expires.
   */
  async dispatch(accountId: AccountId, messages: OutgoingMessage[], send: SendMessage | null) {
    await Promise.all(
      messages.map(async (message) => {
        const key = this.marker(accountId, message.messageId)
        if (this.inFlight.has(key)) return
        this.inFlight.add(key)
        try {
          const result = await this.process(key, message, send)
          if (!result) return
          const { messageId } = message
          this.outcomes.push({ ...result, accountId, messageId })
        } catch (error) {
          this.log.error({ accountId, err: describeError(error) }, 'outgoing message failed')
        } finally {
          this.inFlight.delete(key)
        }
      }),
    )
  }

  /** Outcomes for the next sync request; `restore` them if it gets no answer. */
  takeOutcomes() {
    const taken = this.outcomes
    this.outcomes = []
    return taken
  }

  restore(outcomes: OutgoingOutcome[]) {
    this.outcomes.unshift(...outcomes)
  }

  async forget(accountId: AccountId) {
    await rm(path.join(this.dir, accountId), { recursive: true, force: true })
  }

  async prune() {
    const now = this.nowMs()
    if (now - this.prunedAt < PRUNE_EVERY_MS) return
    this.prunedAt = now
    for (const account of await readdir(this.dir).catch(() => [])) {
      const accountDir = path.join(this.dir, account)
      for (const name of await readdir(accountDir).catch(() => [])) {
        const file = path.join(accountDir, name)
        const modified = await stat(file).then(
          (info) => info.mtimeMs,
          () => now,
        )
        if (now - modified > MARKER_KEEP_MS) await rm(file, { force: true })
      }
    }
  }

  private marker(accountId: AccountId, messageId: string) {
    const name = createHash('sha256').update(messageId).digest('hex')
    return path.join(this.dir, accountId, `${name}.json`)
  }

  /** The outcome to report, or null when there is nothing to report yet. */
  private async process(
    file: string,
    message: OutgoingMessage,
    send: SendMessage | null,
  ): Promise<SendResult | null> {
    const existing = await readMarker(file)
    if (existing?.status === 'sending') {
      return { status: 'failed', reason: 'unknown outcome: the collector stopped while sending' }
    }
    if (existing?.status === 'sent') {
      return { ...existing, sentMessageId: existing.sentMessageId ?? message.messageId }
    }
    if (existing) return existing
    if (this.nowMs() > (message.createdAt + OUTGOING_MAX_AGE_SECONDS) * 1000) {
      return { status: 'failed', reason: 'expired' }
    }
    if (!send) return null
    if (!(await claim(file))) return null
    let result: SendResult
    try {
      result = await send(message)
    } catch (error) {
      result = {
        status: 'failed',
        reason: clip(`unknown outcome: ${describeError(error).message}`),
      }
    }
    if (result.status === 'failed') result = { status: 'failed', reason: clip(result.reason) }
    await writeMarker(file, result)
    return result
  }
}

async function readMarker(file: string): Promise<Marker | null> {
  const raw = await readFile(file, 'utf8').catch(() => null)
  if (raw === null) return null
  try {
    return Marker.parse(JSON.parse(raw))
  } catch {
    // Torn by a crash right after it was created: a send may have started.
    return { status: 'sending' }
  }
}

/** Creates the `sending` marker, durably; false if it already exists. */
async function claim(file: string) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const handle = await open(file, 'wx', 0o600).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return null
    throw error
  })
  if (!handle) return false
  try {
    await handle.writeFile(JSON.stringify({ status: 'sending' } satisfies Marker))
    await handle.sync()
  } finally {
    await handle.close()
  }
  return true
}

async function writeMarker(file: string, marker: Marker) {
  const handle = await open(`${file}.tmp`, 'w', 0o600)
  try {
    await handle.writeFile(JSON.stringify(marker))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(`${file}.tmp`, file)
}
