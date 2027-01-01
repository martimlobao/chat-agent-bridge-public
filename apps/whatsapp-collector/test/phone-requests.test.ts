import { describe, expect, it } from 'vitest'
import { countingLogger, PhoneRequests } from '../src/phone-requests'

describe('countingLogger', () => {
  it('counts only allowlisted Baileys messages, matched exactly, at any level', () => {
    const requests = new PhoneRequests()
    const logger = countingLogger(requests.count).child({ class: 'baileys' })
    logger.info({ msgAttrs: { id: 'X' }, retryCount: 1 }, 'sent retry receipt')
    logger.info({}, 'sent retry receipt')
    logger.debug({ messageKey: { id: 'Y' } }, 'already requested resend')
    logger.info({}, 'sent retry receipt for message')
    logger.warn('sent retry receipt')
    logger.error({ err: new Error('boom') }, 'failed to send retry')

    expect(requests.take()).toEqual({ retryReceipt: 2, placeholderResendBlocked: 1 })
    expect(requests.take()).toBeNull()
  })
})
