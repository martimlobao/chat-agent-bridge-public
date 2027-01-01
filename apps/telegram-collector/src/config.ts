import { BaseConfig } from '@bridge/collector-core'
import { z } from 'zod'

export const Config = BaseConfig.extend({
  /** From my.telegram.org: identifies this app to Telegram, not any account. */
  TELEGRAM_API_ID: z.coerce.number().int().positive(),
  TELEGRAM_API_HASH: z.string().regex(/^[0-9a-f]{32}$/, 'must be 32 lowercase hex characters'),
})
export type Config = z.output<typeof Config>
