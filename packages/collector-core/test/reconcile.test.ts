import type { DesiredAccount } from '@bridge/shared'
import { describe, expect, it } from 'vitest'
import { type Decision, decide, type ReconcileInput, type Runtime } from '../src/reconcile'

const accountId = 'abcdefghijklmnopqrstuvwx'
const want = (pairing: DesiredAccount['pairing'] = null): DesiredAccount => ({
  accountId,
  wantLinked: true,
  pairing,
  answer: null,
  outgoing: [],
})
const unwanted: DesiredAccount = {
  accountId,
  wantLinked: false,
  pairing: null,
  answer: null,
  outgoing: [],
}

const none: Runtime = { kind: 'none' }
const session: Runtime = { kind: 'session' }
const qrPairing: Runtime = { kind: 'pairing', request: { phone: null, requestedAt: 100 } }
const phonePairing: Runtime = {
  kind: 'pairing',
  request: { phone: '447700900202', requestedAt: 100 },
}

describe('decide', () => {
  it.each<[string, ReconcileInput, Decision]>([
    // Linked credentials
    [
      'linked at startup → start',
      { hasCredentials: true, runtime: none, desired: want() },
      'start-session',
    ],
    [
      'linked and running → keep',
      { hasCredentials: true, runtime: session, desired: want() },
      'noop',
    ],
    [
      'linked while a pairing window is still open → keep',
      { hasCredentials: true, runtime: session, desired: want({ phone: null, requestedAt: 100 }) },
      'noop',
    ],
    [
      'disconnect requested → logout',
      { hasCredentials: true, runtime: session, desired: unwanted },
      'logout',
    ],
    [
      'disconnect requested while not running → logout (delete creds)',
      { hasCredentials: true, runtime: none, desired: unwanted },
      'logout',
    ],
    // Pairing
    [
      'QR pairing requested',
      { hasCredentials: false, runtime: none, desired: want({ phone: null, requestedAt: 100 }) },
      'start-pairing',
    ],
    [
      'code pairing requested',
      {
        hasCredentials: false,
        runtime: none,
        desired: want({ phone: '447700900202', requestedAt: 100 }),
      },
      'start-pairing',
    ],
    [
      'pairing in progress → keep',
      {
        hasCredentials: false,
        runtime: phonePairing,
        desired: want({ phone: '447700900202', requestedAt: 100 }),
      },
      'noop',
    ],
    [
      'pairing switched from QR to code → restart',
      {
        hasCredentials: false,
        runtime: qrPairing,
        desired: want({ phone: '447700900202', requestedAt: 100 }),
      },
      'restart-pairing',
    ],
    [
      'pairing switched to another phone → restart',
      {
        hasCredentials: false,
        runtime: phonePairing,
        desired: want({ phone: '447700900207', requestedAt: 100 }),
      },
      'restart-pairing',
    ],
    [
      'same phone asked again → restart, so the earlier code is not shown for the new request',
      {
        hasCredentials: false,
        runtime: phonePairing,
        desired: want({ phone: '447700900202', requestedAt: 200 }),
      },
      'restart-pairing',
    ],
    [
      'pairing window closed → discard partial auth',
      { hasCredentials: false, runtime: qrPairing, desired: want() },
      'discard',
    ],
    [
      'pairing cancelled by disconnect → discard',
      { hasCredentials: false, runtime: qrPairing, desired: unwanted },
      'discard',
    ],
    // Nothing on disk
    [
      'logged out by WhatsApp (creds deleted), no window → nothing',
      { hasCredentials: false, runtime: none, desired: want() },
      'noop',
    ],
    [
      'unlinked and unwanted → nothing',
      { hasCredentials: false, runtime: none, desired: unwanted },
      'noop',
    ],
    // Account missing from the sync response
    [
      'unknown account, running → remove',
      { hasCredentials: true, runtime: session, desired: undefined },
      'remove',
    ],
    [
      'unknown account, idle credentials → remove',
      { hasCredentials: true, runtime: none, desired: undefined },
      'remove',
    ],
  ])('%s', (_name, input, expected) => {
    expect(decide(input)).toBe(expected)
  })
})
