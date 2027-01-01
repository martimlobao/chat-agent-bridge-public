import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { IngestEvent } from '@bridge/shared'
import {
  decryptPollVote,
  isJidGroup,
  isLidUser,
  jidNormalizedUser,
  type WAMessage,
  type WAMessageKey,
} from '@whiskeysockets/baileys'
import { z } from 'zod'
import {
  canonicalJid,
  isArchivedChat,
  optionIndexes,
  type PnForLid,
  pollOptions,
  unixMillis,
  unixSeconds,
  unwrapMessage,
} from './normalize'

type PollVoteEvent = Extract<IngestEvent, { kind: 'pollVote' }>

/**
 * What decrypting a vote needs, kept after the poll message itself is gone
 * from memory (votes can arrive days later, across restarts). No option text
 * is stored: votes name options by hash.
 */
const PollRecord = z.strictObject({
  /** Base64 of the poll's message secret. */
  secret: z.string().min(1),
  /** Every JID form the poll's author may have been addressed by when votes were encrypted. */
  creators: z.array(z.string().min(1)).min(1),
  optionHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
})
export type PollRecord = z.infer<typeof PollRecord>

/** One file per poll under `DATA_DIR/polls/<accountId>/`. */
export class PollStore {
  constructor(private readonly dir: string) {}

  private file(pollId: string) {
    return path.join(this.dir, `${createHash('sha256').update(pollId).digest('hex')}.json`)
  }

  async save(pollId: string, record: PollRecord) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const file = this.file(pollId)
    await writeFile(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 })
    await rename(`${file}.tmp`, file)
  }

  async load(pollId: string): Promise<PollRecord | null> {
    try {
      const parsed = PollRecord.safeParse(JSON.parse(await readFile(this.file(pollId), 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
}

/**
 * The JIDs a message's author may be known by. Which one WhatsApp used for
 * the vote encryption depends on the chat's addressing mode (phone number or
 * LID), and Baileys' own guess (`getKeyAuthor`) is not reliable, so every
 * form is kept and tried.
 */
export function authorJids(
  key: WAMessageKey,
  participant: string | null | undefined,
  me: string[],
  pnForLid: PnForLid,
): string[] {
  const candidates = key.fromMe
    ? me
    : isJidGroup(key.remoteJid ?? '')
      ? [key.participant, key.participantAlt, participant]
      : [key.remoteJid, key.remoteJidAlt]
  const jids = candidates.flatMap((jid) => {
    const normalized = jid ? jidNormalizedUser(jid) : ''
    if (!normalized) return []
    const pn = isLidUser(normalized) ? pnForLid(normalized) : undefined
    return pn ? [normalized, pn] : [normalized]
  })
  return [...new Set(jids)]
}

/** The record to keep for a poll message, or null if it is not one that votes can be decrypted for. */
export function pollRecord(message: WAMessage, me: string[], pnForLid: PnForLid) {
  if (!message.message || !message.key.id) return null
  const { content, messageSecret, viewOnce } = unwrapMessage(message.message)
  const poll =
    content.pollCreationMessage ??
    content.pollCreationMessageV2 ??
    content.pollCreationMessageV3 ??
    content.pollCreationMessageV5
  // History sync carries the secret on the message info rather than in the content.
  const secret = messageSecret ?? message.messageSecret ?? poll?.encKey
  if (!poll || viewOnce || !secret?.length) return null
  const creators = authorJids(message.key, message.participant, me, pnForLid)
  if (creators.length === 0) return null
  return {
    pollId: message.key.id,
    record: {
      secret: Buffer.from(secret).toString('base64'),
      creators,
      optionHashes: pollOptions(poll).hashes,
    } satisfies PollRecord,
  }
}

/** The poll a live vote message refers to; null for any other message. */
export function voteTarget(message: WAMessage) {
  if (!message.message) return null
  const update = unwrapMessage(message.message).content.pollUpdateMessage
  const pollId = update?.pollCreationMessageKey?.id
  return update?.vote && pollId ? { pollId, vote: update.vote, update } : null
}

/**
 * Decrypts a live vote against its poll and returns the voter's whole new
 * selection. AES-GCM authenticates, so a wrong author/voter JID pairing fails
 * rather than producing a wrong vote.
 */
export function decryptVote(
  message: WAMessage,
  record: PollRecord,
  me: string[],
  pnForLid: PnForLid,
): PollVoteEvent | null {
  const target = voteTarget(message)
  const remoteJid = message.key.remoteJid
  if (!target || !remoteJid || !isArchivedChat(remoteJid)) return null
  const fromMe = message.key.fromMe === true
  const voters = authorJids(message.key, message.participant, me, pnForLid)
  const sentAt = unixSeconds(message.messageTimestamp)
  const votedAtMs =
    unixMillis(target.update.senderTimestampMs) ?? (sentAt === null ? null : sentAt * 1000)
  const voter = voters[0]
  if (!voter || votedAtMs === null) return null
  const pollEncKey = Buffer.from(record.secret, 'base64')
  for (const pollCreatorJid of record.creators) {
    for (const voterJid of voters) {
      let selected: Uint8Array[]
      try {
        selected = decryptPollVote(target.vote, {
          pollCreatorJid,
          pollMsgId: target.pollId,
          pollEncKey,
          voterJid,
        }).selectedOptions
      } catch {
        continue
      }
      return {
        kind: 'pollVote',
        chatId: canonicalJid(remoteJid, pnForLid),
        messageId: target.pollId,
        voterId: fromMe ? 'me' : canonicalJid(voter, pnForLid),
        selectedOptions: optionIndexes(selected, record.optionHashes),
        votedAtMs,
      }
    }
  }
  return null
}
