// No zod here: the web app imports this module on its own, without the contract's schemas.

/**
 * WhatsApp writes a mention into the text as `@` plus the user part of the
 * mentioned JID: a phone number or a LID. Never right after a word character,
 * so e-mail addresses and handles are not read as one.
 */
const MENTION = /(?<!\w)@(\d{5,20})(?!\d)/g

/** Mentioned user part (the digits) → display name, for those that are contacts of the account. */
export type Mentions = Record<string, string>

export type MentionMatch = { index: number; token: string; user: string }

export const findMentions = (text: string): MentionMatch[] =>
  [...text.matchAll(MENTION)].map((match) => ({
    index: match.index,
    token: match[0],
    user: match[0].slice(1),
  }))

/** The text with each resolved mention written as `@Name`; unresolved ones are left as they are. */
export const withMentionNames = (text: string, mentions: Mentions) =>
  text.replace(MENTION, (token) => {
    const name = mentions[token.slice(1)]
    return name === undefined ? token : `@${name}`
  })
