import { COLLECTOR_OFFLINE_AFTER_SECONDS } from '@bridge/shared'
import { describeError, type Logger } from './log'
import { sleep } from './time'

export const SYNC_INTERVAL_MS = 5_000

/**
 * Runs a collector's sync turn every `SYNC_INTERVAL_MS` until stopped, and tells whether it is
 * still turning (see `healthy`).
 */
export class SyncLoop {
  /** When a turn last finished, whatever the Worker answered. */
  private lastTurnAt: number | null = null
  private readonly abort = new AbortController()
  private loop: Promise<void> | null = null

  constructor(
    private readonly turn: (signal: AbortSignal) => Promise<void>,
    private readonly log: Logger,
  ) {}

  get signal() {
    return this.abort.signal
  }

  start() {
    this.loop ??= this.run()
  }

  async stop() {
    this.abort.abort()
    await this.loop
  }

  /**
   * Whether the sync loop is still turning, whatever the Worker answered. A failing Worker is
   * not this process's fault: restarting would not fix it, and reporting unhealthy would block
   * every deploy for as long as the Worker is down.
   */
  healthy(nowMs = Date.now()) {
    return (
      this.lastTurnAt !== null && nowMs - this.lastTurnAt <= COLLECTOR_OFFLINE_AFTER_SECONDS * 1000
    )
  }

  private async run() {
    while (!this.abort.signal.aborted) {
      await this.turn(this.abort.signal).catch((error: unknown) =>
        this.log.error({ err: describeError(error) }, 'sync tick failed'),
      )
      if (!this.abort.signal.aborted) this.lastTurnAt = Date.now()
      await sleep(SYNC_INTERVAL_MS, this.abort.signal)
    }
  }
}
