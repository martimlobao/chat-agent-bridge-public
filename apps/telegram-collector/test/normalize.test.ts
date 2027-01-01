import { IngestEvent } from '@bridge/shared'
import bigInt from 'big-integer'
import { Api } from 'telegram'
import { describe, expect, it } from 'vitest'
import type { Peers } from '../src/ids'
import {
  contactEvents,
  deleteEvents,
  editEvent,
  listedVotes,
  normalizeMessage,
  pollOptions,
  reactionUpdate,
} from '../src/normalize'

const SELF = '1000'
const peers: Peers = { selfId: SELF, isBroadcast: (id) => id === '777' }

const user = (id: string) => new Api.PeerUser({ userId: bigInt(id) })
const basicGroup = new Api.PeerChat({ chatId: bigInt('42') })
const supergroup = new Api.PeerChannel({ channelId: bigInt('555') })
const broadcast = new Api.PeerChannel({ channelId: bigInt('777') })

function message(fields: Partial<ConstructorParameters<typeof Api.Message>[0]> = {}) {
  return new Api.Message({
    id: 7,
    peerId: user('2000'),
    date: 1_700_000_000,
    message: 'hello',
    ...fields,
  })
}

/** Normalises and asserts every event satisfies the shared contract. */
function normalize(input: Api.TypeMessage) {
  const events = normalizeMessage(input, peers, 1_700_000_000_123)
  for (const event of events) expect(IngestEvent.safeParse(event).error).toBeUndefined()
  return events
}

const only = (input: Api.TypeMessage) => {
  const events = normalize(input)
  expect(events).toHaveLength(1)
  return events[0]
}

const document = (
  mimeType: string,
  attributes: Api.TypeDocumentAttribute[],
  thumbs?: Api.TypePhotoSize[],
) =>
  new Api.MessageMediaDocument({
    document: new Api.Document({
      id: bigInt(1),
      accessHash: bigInt(2),
      fileReference: Buffer.from([1]),
      date: 1,
      mimeType,
      size: bigInt(123_456),
      dcId: 2,
      attributes,
      ...(thumbs && { thumbs }),
    }),
  })

const stripped = new Api.PhotoStrippedSize({
  type: 'i',
  bytes: Buffer.from([1, 40, 30, 0xaa, 0xbb]),
})

describe('normalizeMessage', () => {
  it('maps a private message from the other side, with its reply', () => {
    expect(only(message({ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 5 }) }))).toEqual({
      kind: 'message',
      chatId: 'user:2000',
      messageId: '7',
      senderId: 'user:2000',
      fromMe: false,
      sentAt: 1_700_000_000,
      type: 'text',
      text: 'hello',
      quotedMessageId: '5',
      senderName: null,
      media: null,
      details: null,
    })
  })

  it('marks the account’s own messages, including those sent from other devices', () => {
    expect(only(message({ out: true, fromId: user(SELF) }))).toMatchObject({
      senderId: 'me',
      fromMe: true,
    })
  })

  it('names basic groups and supergroups, and their senders', () => {
    expect(only(message({ peerId: basicGroup, fromId: user('3000') }))).toMatchObject({
      chatId: 'group:42',
      senderId: 'user:3000',
    })
    // An anonymous admin posts as the group itself.
    expect(only(message({ peerId: supergroup }))).toMatchObject({
      chatId: 'supergroup:555',
      senderId: 'supergroup:555',
    })
  })

  it('skips broadcast channels, known or not, and service messages', () => {
    expect(normalize(message({ peerId: broadcast }))).toEqual([])
    expect(
      normalize(message({ peerId: new Api.PeerChannel({ channelId: bigInt(9) }), post: true })),
    ).toEqual([])
    expect(
      normalize(
        new Api.MessageService({
          id: 8,
          peerId: basicGroup,
          date: 1,
          action: new Api.MessageActionChatEditTitle({ title: 'x' }),
        }),
      ),
    ).toEqual([])
  })

  it('ignores a reply to a message in another chat', () => {
    const replyTo = new Api.MessageReplyHeader({ replyToMsgId: 5, replyToPeerId: user('9') })
    expect(only(message({ replyTo }))).toMatchObject({ quotedMessageId: null })
  })

  it('describes a photo by its largest size, with the stripped preview as a JPEG', () => {
    const photo = new Api.Photo({
      id: bigInt(1),
      accessHash: bigInt(2),
      fileReference: Buffer.from([1]),
      date: 1,
      dcId: 2,
      sizes: [
        stripped,
        new Api.PhotoSize({ type: 'm', w: 320, h: 240, size: 20_000 }),
        new Api.PhotoSizeProgressive({ type: 'y', w: 1280, h: 960, sizes: [10_000, 90_000] }),
      ],
    })
    const event = only(message({ message: '', media: new Api.MessageMediaPhoto({ photo }) }))
    expect(event).toMatchObject({
      type: 'image',
      text: null,
      media: { mime: 'image/jpeg', size: 90_000, width: 1280, height: 960 },
    })
    const thumbnail = event?.kind === 'message' ? event.media?.thumbnail : null
    expect(thumbnail?.startsWith('/9j/')).toBe(true)
  })

  it('maps voice notes, round videos, stickers and files onto the shared types', () => {
    const voice = only(
      message({
        media: document('audio/ogg', [
          new Api.DocumentAttributeAudio({ voice: true, duration: 12 }),
        ]),
      }),
    )
    expect(voice).toMatchObject({
      type: 'audio',
      media: { mime: 'audio/ogg', durationSeconds: 12, voiceNote: true, size: 123_456 },
    })
    const round = only(
      message({
        media: document(
          'video/mp4',
          [new Api.DocumentAttributeVideo({ roundMessage: true, duration: 4.6, w: 384, h: 384 })],
          [stripped],
        ),
      }),
    )
    expect(round).toMatchObject({ type: 'video', media: { durationSeconds: 5, width: 384 } })
    const sticker = only(
      message({
        media: document('image/webp', [
          new Api.DocumentAttributeSticker({
            alt: '🙂',
            stickerset: new Api.InputStickerSetEmpty(),
          }),
          new Api.DocumentAttributeImageSize({ w: 512, h: 512 }),
        ]),
      }),
    )
    expect(sticker).toMatchObject({ type: 'sticker', media: { mime: 'image/webp', width: 512 } })
    const file = only(
      message({
        media: document('Application/PDF', [
          new Api.DocumentAttributeFilename({ fileName: 'a.pdf' }),
        ]),
      }),
    )
    expect(file).toMatchObject({
      type: 'document',
      media: { mime: 'application/pdf', fileName: 'a.pdf', thumbnail: null },
    })
  })

  it('keeps dice and games as other, and a self-destructed photo without its file', () => {
    expect(
      only(message({ message: '', media: new Api.MessageMediaDice({ value: 3, emoticon: '🎲' }) })),
    ).toMatchObject({ type: 'other', media: null })
    expect(only(message({ media: new Api.MessageMediaPhoto({ ttlSeconds: 10 }) }))).toMatchObject({
      type: 'image',
      media: null,
    })
  })

  it('maps a poll, with the account’s own vote', () => {
    const poll = new Api.Poll({
      id: bigInt(99),
      question: new Api.TextWithEntities({ text: 'Lunch?', entities: [] }),
      answers: ['Soup', 'Salad'].map(
        (text, index) =>
          new Api.PollAnswer({
            text: new Api.TextWithEntities({ text, entities: [] }),
            option: Buffer.from([index]),
          }),
      ),
      multipleChoice: true,
    })
    const results = new Api.PollResults({
      results: [
        new Api.PollAnswerVoters({ option: Buffer.from([0]), voters: 1 }),
        new Api.PollAnswerVoters({ option: Buffer.from([1]), voters: 2, chosen: true }),
      ],
    })
    const [event, vote] = normalize(message({ media: new Api.MessageMediaPoll({ poll, results }) }))
    expect(event).toMatchObject({
      type: 'poll',
      text: 'Lunch?\n- Soup\n- Salad',
      details: {
        kind: 'poll',
        question: 'Lunch?',
        options: ['Soup', 'Salad'],
        multipleAnswers: true,
      },
    })
    expect(vote).toEqual({
      kind: 'pollVote',
      chatId: 'user:2000',
      messageId: '7',
      voterId: 'me',
      selectedOptions: [1],
      votedAtMs: 1_700_000_000_123,
    })
  })

  it('maps venues and shared contacts', () => {
    const venue = new Api.MessageMediaVenue({
      geo: new Api.GeoPoint({ lat: 38.7, long: -9.1, accessHash: bigInt(0) }),
      title: 'Café',
      address: 'Rua 1',
      provider: '',
      venueId: '',
      venueType: '',
    })
    expect(only(message({ message: '', media: venue }))).toMatchObject({
      type: 'location',
      text: 'Location: Café (38.7, -9.1)',
      details: { kind: 'location', name: 'Café', address: 'Rua 1', live: false },
    })
    const contact = new Api.MessageMediaContact({
      phoneNumber: '+447700900202',
      firstName: 'Ana',
      lastName: '',
      vcard: '',
      userId: bigInt(0),
    })
    expect(only(message({ message: '', media: contact }))).toMatchObject({
      type: 'contact',
      details: { kind: 'contacts', cards: [{ name: 'Ana', phones: ['+447700900202'] }] },
    })
  })

  it('reports the reactors Telegram lists', () => {
    const reactions = new Api.MessageReactions({
      results: [
        new Api.ReactionCount({ reaction: new Api.ReactionEmoji({ emoticon: '👍' }), count: 1 }),
      ],
      recentReactions: [
        new Api.MessagePeerReaction({
          peerId: user('3000'),
          date: 1,
          reaction: new Api.ReactionEmoji({ emoticon: '👍' }),
        }),
      ],
    })
    expect(normalize(message({ reactions }))[1]).toEqual({
      kind: 'reaction',
      chatId: 'user:2000',
      messageId: '7',
      reactorId: 'user:3000',
      emoji: '👍',
    })
  })
})

describe('edits and deletes', () => {
  it('turns a visible edit into an edit event, and ignores silent ones', () => {
    expect(editEvent(message({ message: 'fixed', editDate: 1_700_000_100 }), peers)).toEqual({
      kind: 'messageEdit',
      chatId: 'user:2000',
      messageId: '7',
      text: 'fixed',
      editedAt: 1_700_000_100,
    })
    expect(editEvent(message({ editDate: 5, editHide: true }), peers)).toBeNull()
    expect(editEvent(message(), peers)).toBeNull()
  })

  it('sends private and basic-group deletes without a chat, and supergroup ones with it', () => {
    const events = [
      ...deleteEvents([7, 8], null, 1_700_000_000),
      ...deleteEvents([9], { kind: 'supergroup', id: '555' }, 1_700_000_000),
    ]
    for (const event of events) expect(IngestEvent.safeParse(event).success).toBe(true)
    expect(events.map((event) => event.kind === 'messageDelete' && event.chatId)).toEqual([
      null,
      null,
      'supergroup:555',
    ])
  })
})

describe('reactionUpdate', () => {
  const target = { chatId: 'group:42', messageId: '7' }
  const thumbs = (count: number, recent: Api.MessagePeerReaction[], chosen = false) =>
    new Api.MessageReactions({
      results: [
        new Api.ReactionCount({
          reaction: new Api.ReactionEmoji({ emoticon: '👍' }),
          count,
          ...(chosen && { chosenOrder: 0 }),
        }),
      ],
      recentReactions: recent,
    })
  const by = (id: string) =>
    new Api.MessagePeerReaction({
      peerId: user(id),
      date: 1,
      reaction: new Api.ReactionEmoji({ emoticon: '👍' }),
    })

  it('clears reactors that are certainly gone once the list is complete', () => {
    const { events, reactors } = reactionUpdate(
      target,
      thumbs(1, [by('3000')]),
      new Set(['me', 'user:4000']),
      peers,
    )
    expect(events).toEqual([
      { kind: 'reaction', ...target, reactorId: 'user:3000', emoji: '👍' },
      { kind: 'reaction', ...target, reactorId: 'me', emoji: '' },
      { kind: 'reaction', ...target, reactorId: 'user:4000', emoji: '' },
    ])
    expect([...reactors]).toEqual(['user:3000'])
  })

  it('keeps others it cannot see, but always knows the account’s own reaction', () => {
    const { events, reactors } = reactionUpdate(
      target,
      thumbs(5, [by('3000')]),
      new Set(['me', 'user:4000']),
      peers,
    )
    expect(events.map((event) => [event.reactorId, event.emoji])).toEqual([
      ['user:3000', '👍'],
      ['me', ''],
    ])
    expect([...reactors].sort()).toEqual(['user:3000', 'user:4000'])
  })
})

describe('polls with public voters', () => {
  it('turns listed votes into one selection per voter, the account as "me"', () => {
    const options = [Buffer.from([0]), Buffer.from([1])].map((option) => option.toString('base64'))
    const votes = listedVotes(
      { chatId: 'group:42', messageId: '7' },
      options,
      [
        new Api.MessagePeerVoteMultiple({
          peer: user('3000'),
          options: [Buffer.from([0]), Buffer.from([1])],
          date: 10,
        }),
        new Api.MessagePeerVote({ peer: user(SELF), option: Buffer.from([1]), date: 12 }),
      ],
      peers,
    )
    expect(
      votes.map(({ voterId, selectedOptions, votedAtMs }) => ({
        voterId,
        selectedOptions,
        votedAtMs,
      })),
    ).toEqual([
      { voterId: 'user:3000', selectedOptions: [0, 1], votedAtMs: 10_000 },
      { voterId: 'me', selectedOptions: [1], votedAtMs: 12_000 },
    ])
  })

  it('identifies options by their bytes, in display order', () => {
    const poll = new Api.Poll({
      id: bigInt(1),
      question: new Api.TextWithEntities({ text: 'Q', entities: [] }),
      answers: [
        new Api.PollAnswer({
          text: new Api.TextWithEntities({ text: ' ', entities: [] }),
          option: Buffer.from([9]),
        }),
        new Api.PollAnswer({
          text: new Api.TextWithEntities({ text: 'B', entities: [] }),
          option: Buffer.from([1]),
        }),
      ],
    })
    expect(pollOptions(poll)).toEqual({
      names: ['B'],
      options: [Buffer.from([1]).toString('base64')],
    })
  })
})

describe('contactEvents', () => {
  it('names people with an E.164 phone, and groups as groups', () => {
    const events = contactEvents([
      new Api.User({
        id: bigInt(3000),
        accessHash: bigInt(1),
        firstName: 'Ana',
        lastName: 'Silva',
        phone: '447700900202',
      }),
      new Api.User({ id: bigInt(3001), username: 'bob' }),
      new Api.Chat({
        id: bigInt(42),
        title: 'Family',
        photo: new Api.ChatPhotoEmpty(),
        participantsCount: 3,
        date: 1,
        version: 1,
      }),
      new Api.Channel({
        id: bigInt(555),
        title: 'Club',
        megagroup: true,
        photo: new Api.ChatPhotoEmpty(),
        date: 1,
      }),
      new Api.Channel({
        id: bigInt(777),
        title: 'News',
        broadcast: true,
        photo: new Api.ChatPhotoEmpty(),
        date: 1,
      }),
    ])
    for (const event of events) expect(IngestEvent.safeParse(event).success).toBe(true)
    expect(events).toEqual([
      {
        kind: 'contact',
        jid: 'user:3000',
        name: 'Ana Silva',
        phone: '+447700900202',
        isGroup: false,
      },
      { kind: 'contact', jid: 'user:3001', name: 'bob', phone: null, isGroup: false },
      { kind: 'contact', jid: 'group:42', name: 'Family', phone: null, isGroup: true },
      { kind: 'contact', jid: 'supergroup:555', name: 'Club', phone: null, isGroup: true },
      { kind: 'contact', jid: 'channel:777', name: 'News', phone: null, isGroup: false },
    ])
  })
})
