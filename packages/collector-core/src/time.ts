export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })

/** Capped exponential backoff: 1s, 2s, 4s … `capMs`. */
export const backoffMs = (attempt: number, capMs = 60_000) =>
  Math.min(capMs, 1000 * 2 ** Math.min(attempt, 16))
