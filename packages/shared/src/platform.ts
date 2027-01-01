// No zod here: the web app imports this at runtime. The `Platform` schema is in primitives.ts.

/** The messaging services a deployment can bridge: each has its own Worker, database and web app. */
export const PLATFORM_IDS = ['whatsapp', 'telegram'] as const

export type PlatformInfo = {
  /** The service's own name, as users know it. */
  name: string
  /** This app's name for that service. */
  appName: string
  /** Lowercase and URL-safe: the MCP server name and its resource URI scheme. */
  slug: string
  /** Matches group chat ids, for when no contact says whether a chat is a group. */
  groupChatId: RegExp
  /**
   * `eager`: the collector uploads every file it can as soon as it sees it (WhatsApp media
   * expires on WhatsApp's servers). `on_demand`: a file is fetched only when someone asks for it,
   * and kept for `MEDIA_CACHE_SECONDS` (Telegram keeps everything, and files can be huge).
   */
  media: MediaPolicy
}

export type MediaPolicy = 'eager' | 'on_demand'

export const PLATFORMS = {
  whatsapp: {
    name: 'WhatsApp',
    appName: 'WA Bridge',
    slug: 'wa-bridge',
    groupChatId: /@g\.us$/,
    media: 'eager',
  },
  // Chat ids are `user:<id>`, `group:<id>` (a basic group) or `supergroup:<id>`; broadcast
  // channels are never archived.
  telegram: {
    name: 'Telegram',
    appName: 'TG Bridge',
    slug: 'tg-bridge',
    groupChatId: /^(group|supergroup):/,
    media: 'on_demand',
  },
} as const satisfies Record<(typeof PLATFORM_IDS)[number], PlatformInfo>

export const isGroupChatId = (platform: PlatformInfo, chatId: string) =>
  platform.groupChatId.test(chatId)
