import type { DesiredAccount, PairingRequest } from '@bridge/shared'

/** What the collector is running for an account right now. */
export type Runtime =
  | { kind: 'none' }
  /** A linked device socket (possibly reconnecting). */
  | { kind: 'session' }
  /** An unlinked socket waiting for a QR scan or pairing code. */
  | { kind: 'pairing'; request: PairingRequest }

export type Decision =
  | 'noop'
  | 'start-session'
  /** Log out of WhatsApp, close the socket and delete the credentials. */
  | 'logout'
  | 'start-pairing'
  /** A new pairing request (another phone, or the same one asked again): start over. */
  | 'restart-pairing'
  /** Close the socket and delete partial (unlinked) auth state. */
  | 'discard'
  /** The Worker no longer has the account: close the socket and delete everything kept for it. */
  | 'remove'

export type ReconcileInput = {
  hasCredentials: boolean
  runtime: Runtime
  /** Undefined when the Worker did not list the account. */
  desired: DesiredAccount | undefined
}

export function decide({ hasCredentials, runtime, desired }: ReconcileInput): Decision {
  if (!desired) return 'remove'
  if (hasCredentials) {
    if (!desired.wantLinked) return 'logout'
    return runtime.kind === 'none' ? 'start-session' : 'noop'
  }
  if (desired.pairing) {
    if (runtime.kind === 'none') return 'start-pairing'
    const same =
      runtime.kind === 'pairing' &&
      runtime.request.phone === desired.pairing.phone &&
      runtime.request.requestedAt === desired.pairing.requestedAt
    if (same) return 'noop'
    return 'restart-pairing'
  }
  return runtime.kind === 'none' ? 'noop' : 'discard'
}
