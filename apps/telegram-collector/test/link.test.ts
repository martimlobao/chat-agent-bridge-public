import type { LinkAnswer, LinkPrompt, PairingRequest } from '@bridge/shared'
import { describe, expect, it } from 'vitest'
import { loginTokenUrl, qrRefreshDelayMs, usableAnswer } from '../src/link'

const code: LinkAnswer = { kind: 'code', code: '12345' }
const password: LinkAnswer = { kind: 'password', password: 'secret' }
const codePrompt: LinkPrompt = { kind: 'code', rejected: false }
const request: PairingRequest = { phone: '447700900202', requestedAt: 100 }

describe('usableAnswer', () => {
  it.each<
    [
      string,
      LinkAnswer | null,
      LinkPrompt | null,
      PairingRequest | null,
      PairingRequest | null,
      boolean,
    ]
  >([
    ['answer for the open prompt of this request', code, codePrompt, request, request, true],
    ['no answer', null, codePrompt, request, request, false],
    ['no prompt open (an answer is being checked)', code, null, request, request, false],
    [
      'a code while the password is asked for',
      code,
      { kind: 'password', hint: null, rejected: false },
      request,
      request,
      false,
    ],
    ['a password while a code is asked for', password, codePrompt, request, request, false],
    [
      'the request changed in this response',
      code,
      codePrompt,
      request,
      { ...request, requestedAt: 200 },
      false,
    ],
    ['the pairing window closed', code, codePrompt, request, null, false],
    ['no login running', code, codePrompt, null, request, false],
  ])('%s', (_name, answer, prompt, running, desired, usable) => {
    expect(usableAnswer(answer, prompt, running, desired)).toBe(usable ? answer : null)
  })
})

it('writes the QR as Telegram’s login URL, base64url without padding', () => {
  expect(loginTokenUrl(Uint8Array.from([0xfb, 0xff, 0xfe, 0x01]))).toBe('tg://login?token=-__-AQ')
})

it('refreshes the QR before its token expires, and at least every 30 seconds', () => {
  const now = 1_700_000_000_000
  expect(qrRefreshDelayMs(now / 1000 + 20, now)).toBe(15_000)
  expect(qrRefreshDelayMs(now / 1000 + 600, now)).toBe(30_000)
  expect(qrRefreshDelayMs(now / 1000 - 5, now)).toBe(1_000)
})
