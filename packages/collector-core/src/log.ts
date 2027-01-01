import { pino } from 'pino'

export type Logger = pino.Logger

export const createLogger = (level: pino.LevelWithSilent): Logger => pino({ level })

/**
 * Errors from platform clients and fetch can carry message payloads or request headers,
 * so only the name and message are ever logged.
 */
export function describeError(error: unknown) {
  if (!(error instanceof Error)) return { name: typeof error, message: 'non-error thrown' }
  // fetch hides the useful part (e.g. ECONNREFUSED) in `cause`.
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : ''
  return { name: error.name, message: `${error.message}${cause}` }
}
