import type { Platform } from '@bridge/shared'
import { PLATFORMS } from '@bridge/shared/platform'

// Replaced at build time from Vite's --mode; see vite.config.ts.
declare const __PLATFORM__: Platform

export const PLATFORM_ID = __PLATFORM__
export const PLATFORM = PLATFORMS[PLATFORM_ID]

/** Wording that differs between platforms by more than the name. */
type Copy = {
  /** How the archive connects, after "This archive …". */
  connectsAs: string
  /** The same, after "It …" on first run. */
  linksAs: string
  /** Where the archive shows up in the user's account, after "removed from your …". */
  devices: string
  /** A warning about sending from this client, if there is one. */
  sendRisk: string | null
}

const COPY = {
  whatsapp: {
    connectsAs: 'links to your WhatsApp account as a linked device, like WhatsApp on a computer',
    linksAs: 'links as a device, like WhatsApp on a computer,',
    devices: 'WhatsApp linked devices',
    sendRisk:
      'Sending from an unofficial client like this one makes it more likely that WhatsApp restricts your account.',
  },
  // Telegram's user API is official: signing in this way is what Telegram Desktop does.
  telegram: {
    connectsAs: 'signs in to your Telegram account as another device, like Telegram Desktop',
    linksAs: 'signs in as another device, like Telegram Desktop,',
    devices: 'Telegram devices',
    sendRisk: null,
  },
} satisfies Record<Platform, Copy>

export const PLATFORM_COPY: Copy = COPY[PLATFORM_ID]
