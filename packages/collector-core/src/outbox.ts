import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { IngestEvent, MAX_INGEST_EVENTS } from '@bridge/shared'
import { z } from 'zod'
import { describeError, type Logger } from './log'
import { backoffMs, sleep } from './time'

/** Live events jump ahead of history so new messages never wait behind a big import. */
export const LANES = ['live', 'history'] as const
export type Lane = (typeof LANES)[number]

export type SendOutcome =
  | { result: 'delivered' }
  | { result: 'retry'; reason: string }
  /** The Worker refused the batch as invalid; resending it would never succeed. */
  | { result: 'rejected'; status: number }

export type Send = (events: IngestEvent[], signal: AbortSignal) => Promise<SendOutcome>

const Segment = z.array(IngestEvent)
const SEGMENT_NAME = /^(\d{16})\.json$/
const segmentName = (seq: number) => `${String(seq).padStart(16, '0')}.json`

function parseSegment(raw: string): IngestEvent[] | null {
  try {
    const parsed = Segment.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type Waiter = { lane: Lane; seq: number; resolve: () => void }

/**
 * Per-account durable queue of ingest events. Each `append` is written (and
 * fsynced) as one or more segment files before it resolves; segments are sent
 * in order, merged into batches of at most `MAX_INGEST_EVENTS`, and only
 * deleted after the Worker accepted them. Delivery resumes after a restart
 * because the directory is the queue.
 */
export class Outbox {
  private readonly segments: Record<Lane, number[]> = { live: [], history: [] }
  private nextSeq = 1
  /** Highest seq per lane that is no longer pending (delivered or rejected). */
  private readonly settled: Record<Lane, number> = { live: 0, history: 0 }
  private waiters: Waiter[] = []
  private writes: Promise<unknown> = Promise.resolve()
  private wake: (() => void) | null = null
  private readonly abort = new AbortController()
  private loop: Promise<void> | null = null

  private constructor(
    private readonly dir: string,
    private readonly send: Send,
    private readonly log: Logger,
    private readonly retryDelayMs: (attempt: number) => number,
  ) {}

  static async open(
    dir: string,
    send: Send,
    log: Logger,
    retryDelayMs: (attempt: number) => number = backoffMs,
  ): Promise<Outbox> {
    const outbox = new Outbox(dir, send, log, retryDelayMs)
    await mkdir(path.join(dir, 'rejected'), { recursive: true })
    for (const lane of LANES) {
      await mkdir(path.join(dir, lane), { recursive: true })
      const seqs = (await readdir(path.join(dir, lane)))
        .flatMap((name) => SEGMENT_NAME.exec(name)?.[1] ?? [])
        .map(Number)
        .sort((a, b) => a - b)
      outbox.segments[lane] = seqs
      outbox.nextSeq = Math.max(outbox.nextSeq, (seqs.at(-1) ?? 0) + 1)
    }
    for (const lane of LANES) {
      outbox.settled[lane] = (outbox.segments[lane][0] ?? outbox.nextSeq) - 1
    }
    return outbox
  }

  get pending(): number {
    return this.segments.live.length + this.segments.history.length
  }

  /**
   * Durably queues events and resolves with the seq of the last segment
   * written (pass it to `whenSettled`), or null when there was nothing to write.
   */
  append(lane: Lane, events: IngestEvent[]): Promise<number | null> {
    // Serialised so segments become visible to the sender strictly in seq order.
    const write = this.writes.then(async () => {
      let last: number | null = null
      for (let start = 0; start < events.length; start += MAX_INGEST_EVENTS) {
        const seq = this.nextSeq++
        const file = path.join(this.dir, lane, segmentName(seq))
        const handle = await open(`${file}.tmp`, 'w')
        try {
          await handle.writeFile(JSON.stringify(events.slice(start, start + MAX_INGEST_EVENTS)))
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(`${file}.tmp`, file)
        this.segments[lane].push(seq)
        last = seq
      }
      this.wake?.()
      return last
    })
    this.writes = write.catch(() => undefined)
    return write
  }

  /** Resolves once the segment `seq` was delivered or rejected. */
  whenSettled(lane: Lane, seq: number): Promise<void> {
    if (seq <= this.settled[lane]) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push({ lane, seq, resolve }))
  }

  /** Resolves once everything appended so far was delivered or rejected. */
  whenIdle(): Promise<void> {
    return Promise.all(
      LANES.map((lane) => this.whenSettled(lane, this.segments[lane].at(-1) ?? 0)),
    ).then(() => undefined)
  }

  start() {
    this.loop ??= this.drain()
  }

  async stop() {
    this.abort.abort()
    this.wake?.()
    await this.loop
    await this.writes
  }

  private async drain() {
    let attempt = 0
    while (!this.abort.signal.aborted) {
      const lane = LANES.find((candidate) => this.segments[candidate].length > 0)
      if (!lane) {
        await new Promise<void>((resolve) => {
          this.wake = resolve
        })
        this.wake = null
        continue
      }
      try {
        const batch = await this.readBatch(lane)
        const outcome: SendOutcome = batch.events.length
          ? await this.send(batch.events, this.abort.signal)
          : { result: 'rejected', status: 0 }
        if (outcome.result === 'retry') {
          if (this.abort.signal.aborted) break
          const delay = this.retryDelayMs(attempt++)
          this.log.warn({ lane, reason: outcome.reason, delayMs: delay }, 'ingest failed; retrying')
          await sleep(delay, this.abort.signal)
          continue
        }
        attempt = 0
        if (outcome.result === 'delivered') {
          await Promise.all(batch.seqs.map((seq) => unlink(this.segmentPath(lane, seq))))
        } else {
          // Never log the events themselves: they contain message text.
          this.log.error(
            { lane, status: outcome.status, segments: batch.seqs, events: batch.events.length },
            'ingest batch rejected; moved aside',
          )
          await Promise.all(
            batch.seqs.map((seq) =>
              rename(
                this.segmentPath(lane, seq),
                path.join(this.dir, 'rejected', `${lane}-${segmentName(seq)}`),
              ),
            ),
          )
        }
        this.settle(lane, batch.seqs)
      } catch (error) {
        const delay = this.retryDelayMs(attempt++)
        this.log.error({ lane, err: describeError(error), delayMs: delay }, 'outbox error')
        await sleep(delay, this.abort.signal)
      }
    }
  }

  private segmentPath(lane: Lane, seq: number) {
    return path.join(this.dir, lane, segmentName(seq))
  }

  /** Whole segments from the head of the lane, up to `MAX_INGEST_EVENTS` events. */
  private async readBatch(lane: Lane) {
    const seqs: number[] = []
    const events: IngestEvent[] = []
    // A snapshot taken as the lane is picked: a segment appended while this reads (to either
    // lane) waits for the next batch, so nothing appended later can overtake live events.
    for (const seq of [...this.segments[lane]]) {
      const segment = parseSegment(await readFile(this.segmentPath(lane, seq), 'utf8'))
      // A corrupt segment is returned alone and empty, so only it gets moved aside.
      if (!segment) return seqs.length ? { seqs, events } : { seqs: [seq], events: [] }
      if (seqs.length && events.length + segment.length > MAX_INGEST_EVENTS) break
      seqs.push(seq)
      events.push(...segment)
    }
    return { seqs, events }
  }

  private settle(lane: Lane, seqs: number[]) {
    this.segments[lane].splice(0, seqs.length)
    this.settled[lane] = Math.max(this.settled[lane], ...seqs)
    this.waiters = this.waiters.filter((waiter) => {
      if (waiter.lane !== lane || waiter.seq > this.settled[lane]) return true
      waiter.resolve()
      return false
    })
  }
}
