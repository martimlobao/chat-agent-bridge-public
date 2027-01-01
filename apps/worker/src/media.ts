import type { AccountId } from '@bridge/shared'

export const mediaPrefix = (accountId: AccountId) => `media/${accountId}/`

/** Deterministic, so deletes never need to look the key up first. */
export async function mediaKey(accountId: AccountId, chatId: string, messageId: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${chatId}|${messageId}`),
  )
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
  return `${mediaPrefix(accountId)}${hex.join('')}`
}

export async function deleteMediaPrefix(bucket: R2Bucket, prefix: string) {
  let cursor: string | undefined
  do {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor })
    if (page.objects.length > 0) await bucket.delete(page.objects.map((object) => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor !== undefined)
}

export function toBase64(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

export type ByteRange = { offset: number; length: number }

/**
 * A single `bytes=` range (what media elements send), clamped to the file.
 * Null means serve the whole file: no header, or one we do not support
 * (multiple ranges), which RFC 9110 allows ignoring.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  const match = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, startText = '', endText = ''] = match
  if (startText === '') {
    if (endText === '') return null
    const suffix = Number(endText)
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    const length = Math.min(suffix, size)
    return { offset: size - length, length }
  }
  const start = Number(startText)
  if (start >= size) return 'unsatisfiable'
  const end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1)
  if (end < start) return null
  return { offset: start, length: end - start + 1 }
}

/** RFC 6266 with an RFC 5987 UTF-8 name and a plain-ASCII fallback for old clients. */
export function attachmentDisposition(fileName: string) {
  const cleaned = Array.from(fileName.replace(/[\\/]/g, '_'))
    .filter((char) => (char.codePointAt(0) ?? 0) >= 0x20 && char !== '\u007f')
    .join('')
    .trim()
    .slice(0, 200)
  const name = cleaned || 'download'
  const ascii = name.replace(/[^\x20-\x7e]|["%;\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
