import type { MessageType } from '@bridge/shared'
import { type Mentions, withMentionNames } from '@bridge/shared/mentions'

// Pure display logic. Dates are always shown in the viewer's local time;
// `locale` exists so tests are deterministic (undefined = the browser's).

type Locale = string | undefined

const DAY_MS = 24 * 60 * 60 * 1000

const toDate = (sentAt: number) => new Date(sentAt * 1000)

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

/** Calendar days from `date` to `now` in local time; 0 = same day. Rounding absorbs DST. */
export const daysAgo = (date: Date, now: Date) =>
  Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS)

export const formatTime = (sentAt: number, locale?: Locale) =>
  toDate(sentAt).toLocaleTimeString(locale, { timeStyle: 'short' })

/** Chat list: time today, "Yesterday", weekday this week, otherwise a short date. */
export function formatListTimestamp(sentAt: number, now: Date, locale?: Locale) {
  const date = toDate(sentAt)
  const days = daysAgo(date, now)
  if (days <= 0) return formatTime(sentAt, locale)
  if (days === 1) return 'Yesterday'
  if (days < 7) return date.toLocaleDateString(locale, { weekday: 'short' })
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(locale, { day: 'numeric', month: 'short' })
  }
  return date.toLocaleDateString(locale, { dateStyle: 'short' })
}

/** Search results need both, unambiguously. */
export const formatDateTime = (sentAt: number, locale?: Locale) =>
  toDate(sentAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

export function formatDayLabel(date: Date, now: Date, locale?: Locale) {
  const days = daysAgo(date, now)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days > 1 && days < 7) return date.toLocaleDateString(locale, { weekday: 'long' })
  return date.toLocaleDateString(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  })
}

export type DayGroup<T> = { key: string; date: Date; items: T[] }

/** Splits chronologically ordered messages into local calendar days. */
export function groupByDay<T extends { sentAt: number }>(messages: readonly T[]): DayGroup<T>[] {
  const groups: DayGroup<T>[] = []
  for (const message of messages) {
    const date = toDate(message.sentAt)
    const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
    const current = groups.at(-1)
    if (current?.key === key) current.items.push(message)
    else groups.push({ key, date, items: [message] })
  }
  return groups
}

export const TYPE_LABELS: Record<MessageType, string> = {
  text: 'Message',
  image: 'Photo',
  video: 'Video',
  audio: 'Audio',
  document: 'Document',
  sticker: 'Sticker',
  location: 'Location',
  contact: 'Contact card',
  poll: 'Poll',
  event: 'Event',
  other: 'Message type not supported',
}

export const typeLabel = (type: MessageType, voiceNote: boolean) =>
  type === 'audio' && voiceNote ? 'Voice message' : TYPE_LABELS[type]

export const DELETED_LABEL = 'This message was deleted'

type PreviewSource = {
  type: MessageType
  text: string | null
  mentions: Mentions
  fromMe: boolean
  voiceNote: boolean
}

/** One line for the chat list: type label for non-text, "You: " for own messages. */
export function messagePreview({ type, text, mentions, fromMe, voiceNote }: PreviewSource) {
  // Polls and events keep their options/description on later lines; the first names them.
  const relevant = type === 'poll' || type === 'event' ? text?.split('\n')[0] : text
  const body =
    (relevant && withMentionNames(relevant, mentions).replace(/\s+/g, ' ').trim()) || null
  const label = typeLabel(type, voiceNote)
  // Deleting clears the body; a text message without one can only be a deleted one.
  const content = type === 'text' ? (body ?? DELETED_LABEL) : body ? `${label}: ${body}` : label
  return fromMe ? `You: ${content}` : content
}

const UNITS = ['KB', 'MB', 'GB'] as const

/** Binary units, one decimal below 10 ("4.1 MB", "820 KB"). */
export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  let value = bytes
  let unit: (typeof UNITS)[number] = 'KB'
  for (const next of UNITS) {
    value /= 1024
    unit = next
    if (value < 1024) break
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`
}

/** "34 of 120 MB" (or "820 KB of 120 MB"): how much of a file has arrived so far. */
export function formatProgress(received: number, total: number | null) {
  const done = formatBytes(received)
  if (total === null) return done
  const whole = formatBytes(total)
  const unit = done.slice(done.indexOf(' '))
  return whole.endsWith(unit) ? `${done.slice(0, -unit.length)} of ${whole}` : `${done} of ${whole}`
}

/** "0:07", "12:34", "1:02:03". */
export function formatDuration(totalSeconds: number) {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = String(seconds % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

/** "Video · 0:32 · 4.1 MB": the label plus whichever of duration and size are known. */
export function mediaSummary(
  label: string,
  { durationSeconds, size }: { durationSeconds: number | null; size: number | null },
) {
  return [
    label,
    durationSeconds === null ? null : formatDuration(durationSeconds),
    size === null ? null : formatBytes(size),
  ]
    .filter(Boolean)
    .join(' · ')
}

/** A short type for a file card: the extension when there is one, else the MIME subtype. */
export function fileTypeLabel(fileName: string | null, mime: string) {
  const extension = fileName?.match(/\.([a-z0-9]{1,8})$/i)?.[1]
  const subtype = mime.split('/')[1]?.replace(/^(x-|vnd\.)/, '')
  const label = extension ?? (subtype && subtype !== 'octet-stream' ? subtype : null)
  return label ? label.toUpperCase() : 'File'
}

/** A plain OpenStreetMap link: no embedded map, no third-party scripts. */
export const mapUrl = (latitude: number, longitude: number) =>
  `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`

export const chatTitle = ({
  name,
  phone,
  isGroup,
}: {
  name: string | null
  phone: string | null
  isGroup: boolean
}) => name ?? phone ?? (isGroup ? 'Unnamed group' : 'Unknown contact')

export const senderLabel = ({
  fromMe,
  senderName,
  senderPhone,
}: {
  fromMe: boolean
  senderName: string | null
  senderPhone: string | null
}) => (fromMe ? 'You' : (senderName ?? senderPhone ?? 'Unknown contact'))

export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`

export function initials(title: string) {
  const words = title
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .split(/\s+/)
    .filter(Boolean)
  const letters = words.length > 1 ? [words[0], words.at(-1)] : [words[0]]
  return (
    letters
      .map((word) => [...(word ?? '')][0] ?? '')
      .join('')
      .toUpperCase() || '#'
  )
}
