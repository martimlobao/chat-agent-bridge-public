import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { IngestEvent } from '@bridge/shared'
import { proto, type WAMessage } from '@whiskeysockets/baileys'
import { afterEach, describe, expect, it } from 'vitest'
import { decryptVote, PollStore, pollRecord } from '../src/polls'

const GROUP = '120363000000000000@g.us'
const ALICE_LID = '111111111@lid'
const ALICE_PN = '447700900202@s.whatsapp.net'
const BOB_LID = '222222222@lid'
const BOB_PN = '447700900204@s.whatsapp.net'
const ME = ['447700900200@s.whatsapp.net', '999999999@lid']
const pnForLid = (lid: string) => ({ [ALICE_LID]: ALICE_PN, [BOB_LID]: BOB_PN })[lid] ?? undefined

const hash = (name: string) => createHash('sha256').update(name).digest()

/** What a WhatsApp client does to cast a vote: the inverse of Baileys' `decryptPollVote`. */
function encryptVote(
  secret: Uint8Array,
  pollId: string,
  creatorJid: string,
  voterJid: string,
  options: string[],
) {
  const key0 = createHmac('sha256', new Uint8Array(32)).update(secret).digest()
  const sign = Buffer.concat([
    Buffer.from(pollId),
    Buffer.from(creatorJid),
    Buffer.from(voterJid),
    Buffer.from('Poll Vote'),
    new Uint8Array([1]),
  ])
  const key = createHmac('sha256', key0).update(sign).digest()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(`${pollId}\u0000${voterJid}`))
  const plain = proto.Message.PollVoteMessage.encode({
    selectedOptions: options.map(hash),
  }).finish()
  return {
    encPayload: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]),
    encIv: iv,
  }
}

const secret = randomBytes(32)

const poll: WAMessage = {
  key: { remoteJid: GROUP, id: 'POLL1', fromMe: false, participant: ALICE_LID },
  messageTimestamp: 1_700_000_000,
  message: {
    messageContextInfo: { messageSecret: secret },
    pollCreationMessage: {
      name: 'Lunch?',
      options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }],
    },
  },
}

function voteMessage(
  voterKey: Partial<WAMessage['key']>,
  vote: proto.Message.IPollEncValue,
): WAMessage {
  return {
    key: { remoteJid: GROUP, id: 'VOTE1', fromMe: false, ...voterKey },
    messageTimestamp: 1_700_000_100,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { remoteJid: GROUP, id: 'POLL1', participant: ALICE_LID },
        vote,
        senderTimestampMs: 1_700_000_100_250,
      },
    },
  }
}

const record = () => {
  const created = pollRecord(poll, ME, pnForLid)
  if (!created) throw new Error('expected a poll record')
  return created.record
}

describe('poll votes', () => {
  it('decrypts whichever JID forms the voter’s client used, and reports the voter canonically', () => {
    // Creator by phone number, voter by LID: neither is what the keys say first.
    const vote = encryptVote(secret, 'POLL1', ALICE_PN, BOB_LID, ['Sushi'])
    const event = decryptVote(
      voteMessage({ participant: BOB_LID, participantAlt: BOB_PN }, vote),
      record(),
      ME,
      pnForLid,
    )
    expect(event).toEqual({
      kind: 'pollVote',
      chatId: GROUP,
      messageId: 'POLL1',
      voterId: BOB_PN,
      selectedOptions: [1],
      votedAtMs: 1_700_000_100_250,
    })
    expect(IngestEvent.safeParse(event).success).toBe(true)
  })

  it('decrypts our own votes and vote removals', () => {
    const vote = encryptVote(secret, 'POLL1', ALICE_LID, '999999999@lid', [])
    expect(decryptVote(voteMessage({ fromMe: true }, vote), record(), ME, pnForLid)).toMatchObject({
      voterId: 'me',
      selectedOptions: [],
    })
  })

  it('returns nothing rather than a wrong vote when the secret does not match', () => {
    const vote = encryptVote(randomBytes(32), 'POLL1', ALICE_LID, BOB_LID, ['Pizza'])
    expect(
      decryptVote(voteMessage({ participant: BOB_LID }, vote), record(), ME, pnForLid),
    ).toBeNull()
  })

  it('keeps the secret from history sync, which carries it on the message info', () => {
    const fromHistory: WAMessage = {
      ...poll,
      message: { pollCreationMessage: poll.message?.pollCreationMessage ?? null },
      messageSecret: secret,
    }
    expect(pollRecord(fromHistory, ME, pnForLid)?.record.secret).toBe(secret.toString('base64'))
    expect(pollRecord({ ...fromHistory, messageSecret: null }, ME, pnForLid)).toBeNull()
  })
})

describe('PollStore', () => {
  let dir: string | undefined
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('persists records across instances, so votes decrypt after a restart', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'polls-'))
    await new PollStore(dir).save('POLL1', record())
    const reopened = new PollStore(dir)
    expect(await reopened.load('POLL1')).toEqual(record())
    expect(await reopened.load('OTHER')).toBeNull()
  })
})
