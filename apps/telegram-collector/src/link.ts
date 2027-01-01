import type { LinkAnswer, LinkPrompt, PairingRequest } from '@bridge/shared'

/**
 * The answer to act on, per `DesiredAccount.answer`: only one for the prompt that is open now,
 * for the pairing request this login started with. Anything else (a stale code, an answer for a
 * request that was just replaced) is dropped, so it never spends a login attempt.
 */
export function usableAnswer(
  answer: LinkAnswer | null,
  prompt: LinkPrompt | null,
  /** The request the running login belongs to; null when none is running. */
  running: PairingRequest | null,
  /** The request in the same sync response. */
  desired: PairingRequest | null,
): LinkAnswer | null {
  if (!answer || !prompt || prompt.kind !== answer.kind) return null
  if (!running || !desired || running.requestedAt !== desired.requestedAt) return null
  return answer
}

/** Telegram's QR payload: the login token, base64url without padding. */
export const loginTokenUrl = (token: Uint8Array) =>
  `tg://login?token=${Buffer.from(token).toString('base64url')}`

/** Refresh a QR this long before Telegram says its token expires. */
const QR_REFRESH_MARGIN_MS = 5_000
/** And at least this often, in case the clocks disagree. */
const QR_REFRESH_MAX_MS = 30_000

export const qrRefreshDelayMs = (expiresAt: number, nowMs: number) =>
  Math.max(1_000, Math.min(QR_REFRESH_MAX_MS, expiresAt * 1000 - nowMs - QR_REFRESH_MARGIN_MS))

/** The RPC error name, e.g. `PHONE_CODE_INVALID`; null for anything else. */
export function rpcError(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  const name: unknown = Reflect.get(error, 'errorMessage')
  return typeof name === 'string' ? name : null
}

/** Errors that mean the session's authorization is gone for good (logged out elsewhere). */
export const LOGGED_OUT_ERRORS = new Set([
  'AUTH_KEY_UNREGISTERED',
  'AUTH_KEY_INVALID',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'USER_DEACTIVATED',
  'USER_DEACTIVATED_BAN',
])
