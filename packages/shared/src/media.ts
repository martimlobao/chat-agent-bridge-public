import { z } from 'zod'

export const MEDIA_KINDS = ['image', 'sticker', 'video', 'audio', 'document'] as const
export const MediaKind = z.enum(MEDIA_KINDS)
export type MediaKind = z.infer<typeof MediaKind>

/**
 * Per-file cap, enforced by the collector and the Worker. It sits well under
 * the Workers request-body limit (100 MB on every plan) and covers photos,
 * stickers, voice notes and WhatsApp's compressed videos; anything larger
 * (mostly big documents) is described by its metadata instead of stored.
 */
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024

/**
 * Per-file cap on platforms whose media is fetched on demand (see `PlatformInfo.media`). Such
 * files go up in parts through the multipart endpoints, each part under the request-body limit.
 */
export const MAX_ON_DEMAND_BYTES = 2 * 1024 * 1024 * 1024

/**
 * The part size collectors use for multipart uploads. R2 needs every part but the last to be at
 * least 5 MB and all of them the same size; the Worker accepts parts up to `MAX_MEDIA_BYTES`.
 */
export const MEDIA_PART_BYTES = 16 * 1024 * 1024

/** R2 multipart uploads have at most this many parts. */
export const MAX_MEDIA_PARTS = 10_000

/**
 * How long a file fetched on demand counts as stored. R2's lifecycle rule deletes it a while
 * after that, so the archive stops offering a file before it disappears.
 */
export const MEDIA_CACHE_SECONDS = 24 * 60 * 60

/**
 * Whether a message's file can be read:
 * - `stored`: in the archive now.
 * - `on_demand`: not stored, but the collector can fetch it when asked (on-demand platforms only).
 * - `unavailable`: never will be (too large, expired, view-once…).
 */
export const MediaAvailability = z.enum(['stored', 'on_demand', 'unavailable'])
export type MediaAvailability = z.infer<typeof MediaAvailability>

/** A lowercase MIME essence (`type/subtype`, no parameters). */
export const Mime = z
  .string()
  .max(127)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/)

/**
 * The only types ever served `inline`, with their own Content-Type. Files are
 * attacker-controlled bytes, so everything else (documents, SVG, HTML, PDF…)
 * is served as an `application/octet-stream` attachment.
 */
export const INLINE_MEDIA_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/wav',
])

/** Documents are always downloads, whatever type they declare. */
export const isInlineMedia = (kind: MediaKind, mime: string) =>
  kind !== 'document' && INLINE_MEDIA_MIME_TYPES.has(mime)

const Dimension = z.number().int().positive().max(100_000)

/** A thumbnail's bytes, before base64. */
export const MAX_THUMBNAIL_BYTES = 8 * 1024

/** Base64 of a small JPEG preview (it starts with JPEG's FF D8 FF marker). */
export const Thumbnail = z
  .base64()
  .max(Math.ceil(MAX_THUMBNAIL_BYTES / 3) * 4)
  .startsWith('/9j/')

/** What the platform declares about a message's file; fields that do not apply to the kind are null. */
export const MediaInfo = z.strictObject({
  mime: Mime,
  size: z.number().int().nonnegative().nullable(),
  /** Documents only. */
  fileName: z.string().min(1).max(255).nullable(),
  /** Image, video and sticker only. */
  width: Dimension.nullable(),
  height: Dimension.nullable(),
  /** Audio and video only. */
  durationSeconds: z.number().int().nonnegative().max(1_000_000).nullable(),
  /** Audio only: a recorded voice message rather than a shared audio file. */
  voiceNote: z.boolean().nullable(),
  /**
   * Image, video and sticker only: a tiny preview to show until the file itself is stored.
   * Defaults to null so collectors that predate it keep ingesting.
   */
  thumbnail: Thumbnail.nullable().default(null),
})
/** What a collector sends: fields added later may be left out. */
export type MediaInfo = z.input<typeof MediaInfo>

/** Which MediaInfo fields may be non-null for each kind. */
export const MEDIA_FIELDS: Record<
  MediaKind,
  Record<'fileName' | 'dimensions' | 'durationSeconds' | 'voiceNote' | 'thumbnail', boolean>
> = {
  image: {
    fileName: false,
    dimensions: true,
    durationSeconds: false,
    voiceNote: false,
    thumbnail: true,
  },
  sticker: {
    fileName: false,
    dimensions: true,
    durationSeconds: false,
    voiceNote: false,
    thumbnail: true,
  },
  video: {
    fileName: false,
    dimensions: true,
    durationSeconds: true,
    voiceNote: false,
    thumbnail: true,
  },
  audio: {
    fileName: false,
    dimensions: false,
    durationSeconds: true,
    voiceNote: true,
    thumbnail: false,
  },
  document: {
    fileName: true,
    dimensions: false,
    durationSeconds: false,
    voiceNote: false,
    thumbnail: false,
  },
}
