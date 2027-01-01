import { findMentions, type Mentions } from '@bridge/shared/mentions'

export type TextPart =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'mention'; text: string }

const CANDIDATE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi
const TRAILING_PUNCTUATION = /[.,;:!?…'")\]}>]+$/

/** Drops sentence punctuation after a URL, but keeps a ")" that closes one inside it. */
function trimUrl(raw: string) {
  let url = raw.replace(TRAILING_PUNCTUATION, '')
  const tail = raw.slice(url.length)
  for (const char of tail) {
    const opens = url.split('(').length - 1
    const closes = url.split(')').length - 1
    if (char === ')' && opens > closes) url += char
    else break
  }
  return url
}

function safeHref(text: string) {
  try {
    const url = new URL(text.toLowerCase().startsWith('www.') ? `https://${text}` : text)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

/** Splits message text into plain text and http(s) links. Nothing else becomes a link. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = []
  let cursor = 0
  for (const match of text.matchAll(CANDIDATE)) {
    const url = trimUrl(match[0])
    const href = safeHref(url)
    if (!href) continue
    if (match.index > cursor) parts.push({ kind: 'text', text: text.slice(cursor, match.index) })
    parts.push({ kind: 'link', text: url, href })
    cursor = match.index + url.length
  }
  if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) })
  return parts
}

/** Links first, so a mention-like token inside a URL stays part of the link. */
export function splitText(text: string, mentions: Mentions): TextPart[] {
  return splitLinks(text).flatMap((part) => {
    if (part.kind !== 'text') return [part]
    const parts: TextPart[] = []
    let cursor = 0
    for (const { index, token, user } of findMentions(part.text)) {
      const name = mentions[user]
      if (name === undefined) continue
      if (index > cursor) parts.push({ kind: 'text', text: part.text.slice(cursor, index) })
      parts.push({ kind: 'mention', text: `@${name}` })
      cursor = index + token.length
    }
    if (cursor < part.text.length) parts.push({ kind: 'text', text: part.text.slice(cursor) })
    return parts
  })
}
