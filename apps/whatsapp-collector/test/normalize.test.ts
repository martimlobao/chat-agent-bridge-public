import { createHash } from 'node:crypto'
import { IngestEvent } from '@bridge/shared'
import { proto, type WAMessage, type WAMessageKey } from '@whiskeysockets/baileys'
import { describe, expect, it } from 'vitest'
import {
  lidContact,
  mappingsFromKey,
  mediaSource,
  normalizeChat,
  normalizeContact,
  normalizeMessage,
  type PnForLid,
  parseVcard,
  unwrapMessage,
} from '../src/normalize'

const DIRECT = '447700900202@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const LID = '987654321@lid'
const LID_PN = '447700900204@s.whatsapp.net'

const noMappings: PnForLid = () => undefined
const knownLid: PnForLid = (lid) => (lid === LID ? LID_PN : undefined)

const poll = (name: string, options: string[]): proto.Message.IPollCreationMessage => ({
  name,
  options: options.map((optionName) => ({ optionName })),
})

function message(
  content: proto.IMessage,
  key: Partial<WAMessageKey> = {},
  extra: Partial<WAMessage> = {},
): WAMessage {
  return {
    key: { remoteJid: DIRECT, id: 'MSG1', fromMe: false, ...key },
    messageTimestamp: 1_700_000_000,
    message: content,
    ...extra,
  }
}

/** Normalises and asserts every produced event satisfies the shared contract. */
function normalize(input: WAMessage, pnForLid: PnForLid = noMappings) {
  const events = normalizeMessage(input, pnForLid)
  for (const event of events) expect(IngestEvent.safeParse(event).success).toBe(true)
  return events
}

const only = (input: WAMessage, pnForLid?: PnForLid) => {
  const events = normalize(input, pnForLid)
  expect(events).toHaveLength(1)
  return events[0]
}

describe('normalizeMessage', () => {
  it('maps plain and extended text, the push name and the quoted id', () => {
    expect(only(message({ conversation: 'hello' }, {}, { pushName: ' Ana ' }))).toEqual({
      kind: 'message',
      chatId: DIRECT,
      messageId: 'MSG1',
      senderId: DIRECT,
      fromMe: false,
      sentAt: 1_700_000_000,
      type: 'text',
      text: 'hello',
      quotedMessageId: null,
      senderName: 'Ana',
      media: null,
      details: null,
    })
    expect(
      only(message({ extendedTextMessage: { text: 'reply', contextInfo: { stanzaId: 'Q1' } } })),
    ).toMatchObject({ type: 'text', text: 'reply', quotedMessageId: 'Q1' })
  })

  it('uses captions for image, video and document', () => {
    expect(only(message({ imageMessage: { caption: 'pic' } }))).toMatchObject({
      type: 'image',
      text: 'pic',
    })
    expect(only(message({ videoMessage: { caption: 'clip' } }))).toMatchObject({
      type: 'video',
      text: 'clip',
    })
    expect(only(message({ audioMessage: {} }))).toMatchObject({ type: 'audio', text: null })
  })

  it.each([
    ['ephemeral', { ephemeralMessage: { message: { conversation: 'inner' } } }, 'text', 'inner'],
    [
      'document with caption',
      { documentWithCaptionMessage: { message: { documentMessage: { caption: 'doc' } } } },
      'document',
      'doc',
    ],
    [
      'nested ephemeral + view once',
      {
        ephemeralMessage: {
          message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'secret' } } } },
        },
      },
      'image',
      null,
    ],
    [
      'view once v1',
      { viewOnceMessage: { message: { videoMessage: { caption: 'secret' } } } },
      'video',
      null,
    ],
  ] satisfies [string, proto.IMessage, string, string | null][])(
    'unwraps %s',
    (_name, content, type, text) => {
      expect(only(message(content))).toMatchObject({ type, text })
    },
  )

  it('structures polls, keeping question and options as searchable text', () => {
    expect(
      only(
        message({
          messageContextInfo: { messageSecret: new Uint8Array(32) },
          pollCreationMessageV3: {
            name: 'Lunch?',
            options: [{ optionName: 'Yes' }, { optionName: ' ' }, { optionName: 'No' }],
          },
        }),
      ),
    ).toMatchObject({
      type: 'poll',
      text: 'Lunch?\n- Yes\n- No',
      details: { kind: 'poll', question: 'Lunch?', options: ['Yes', 'No'], multipleAnswers: false },
    })
    expect(
      only(
        message({
          pollCreationMessage: {
            name: 'Toppings',
            options: [{ optionName: 'Ham' }],
            selectableOptionsCount: 0,
          },
        }),
      ),
    ).toMatchObject({ details: { multipleAnswers: true } })
  })

  it('emits the votes history sync attaches to a poll, by option index', () => {
    const hash = (name: string) => createHash('sha256').update(name).digest()
    const events = normalize(
      message(
        { pollCreationMessage: { name: 'Q', options: [{ optionName: 'A' }, { optionName: 'B' }] } },
        { remoteJid: GROUP, participant: LID_PN },
        {
          pollUpdates: [
            {
              pollUpdateMessageKey: { remoteJid: GROUP, participant: LID, fromMe: false },
              vote: { selectedOptions: [hash('B'), hash('unknown')] },
              senderTimestampMs: 1_700_000_000_500,
            },
            {
              pollUpdateMessageKey: { remoteJid: GROUP, fromMe: true },
              vote: { selectedOptions: [] },
              senderTimestampMs: 1_700_000_000_600,
            },
          ],
        },
      ),
      knownLid,
    )
    expect(events.slice(1)).toEqual([
      {
        kind: 'pollVote',
        chatId: GROUP,
        messageId: 'MSG1',
        voterId: LID_PN,
        selectedOptions: [1],
        votedAtMs: 1_700_000_000_500,
      },
      {
        kind: 'pollVote',
        chatId: GROUP,
        messageId: 'MSG1',
        voterId: 'me',
        selectedOptions: [],
        votedAtMs: 1_700_000_000_600,
      },
    ])
  })

  it('keeps coordinates for locations and live locations', () => {
    expect(
      only(
        message({
          locationMessage: { degreesLatitude: 38.7, degreesLongitude: -9.1, name: 'Home' },
        }),
      ),
    ).toMatchObject({
      type: 'location',
      text: 'Location: Home (38.7, -9.1)',
      details: { kind: 'location', latitude: 38.7, longitude: -9.1, name: 'Home', live: false },
    })
    expect(
      only(message({ liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2 } })),
    ).toMatchObject({ details: { live: true, name: null } })
    expect(
      only(message({ locationMessage: { degreesLatitude: 200, degreesLongitude: 2 } })),
    ).toMatchObject({ type: 'location', details: null })
  })

  it('reads names and numbers from contact cards', () => {
    const vcard = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Bob',
      ' Builder',
      'item1.TEL;waid=447700900202:+44 7700 900202',
      'TEL;TYPE=HOME:javascript:alert(1)',
      'END:VCARD',
    ].join('\r\n')
    expect(only(message({ contactMessage: { displayName: 'Bob', vcard } }))).toMatchObject({
      type: 'contact',
      text: 'Contact: Bob',
      details: { kind: 'contacts', cards: [{ name: 'Bob', phones: ['+44 7700 900202'] }] },
    })
    expect(parseVcard(vcard)).toEqual({ name: 'BobBuilder', phones: ['+44 7700 900202'] })
    expect(parseVcard('garbage\n:\nTEL')).toEqual({ name: null, phones: [] })
  })

  it('labels events and group invites honestly, and drops album containers', () => {
    expect(
      only(
        message({
          eventMessage: { name: 'Party', description: 'Bring snacks', startTime: 1_700_100_000 },
        }),
      ),
    ).toMatchObject({
      type: 'event',
      text: 'Party\nBring snacks',
      details: {
        kind: 'event',
        name: 'Party',
        startsAt: 1_700_100_000,
        place: null,
        canceled: false,
      },
    })
    expect(
      only(message({ groupInviteMessage: { groupName: 'Climbers', caption: 'Join us' } })),
    ).toMatchObject({ type: 'text', text: 'Group invite: Climbers\nJoin us' })
    expect(normalize(message({ albumMessage: { expectedImageCount: 3 } }))).toEqual([])
    expect(
      only(message({ associatedChildMessage: { message: { imageMessage: { caption: 'one' } } } })),
    ).toMatchObject({ type: 'image', text: 'one' })
  })

  it.each([
    [
      'poll v4 (future-proof wrapper)',
      { pollCreationMessageV4: { message: { pollCreationMessage: poll('Where?', ['A', 'B']) } } },
      'poll',
      'Where?\n- A\n- B',
    ],
    ['poll v5', { pollCreationMessageV5: poll('When?', ['Now']) }, 'poll', 'When?\n- Now'],
    [
      'buttons',
      { buttonsMessage: { text: 'Order 42', contentText: 'Shipped', footerText: 'Shop' } },
      'text',
      'Order 42\nShipped\nShop',
    ],
    [
      'list',
      { listMessage: { title: 'Menu', description: 'Pick one', buttonText: 'Open' } },
      'text',
      'Menu\nPick one',
    ],
    [
      'hydrated template',
      {
        templateMessage: {
          hydratedTemplate: { hydratedTitleText: 'Hi', hydratedContentText: 'Your code is 1234' },
        },
      },
      'text',
      'Hi\nYour code is 1234',
    ],
    [
      'interactive',
      {
        interactiveMessage: {
          header: { title: 'Flight' },
          body: { text: 'Boarding at 10:00' },
          footer: { text: 'Airline' },
        },
      },
      'text',
      'Flight\nBoarding at 10:00\nAirline',
    ],
    ['button reply', { buttonsResponseMessage: { selectedDisplayText: 'Yes' } }, 'text', 'Yes'],
    ['list reply', { listResponseMessage: { title: 'Pizza' } }, 'text', 'Pizza'],
    [
      'template reply',
      { templateButtonReplyMessage: { selectedDisplayText: 'Confirm' } },
      'text',
      'Confirm',
    ],
    [
      'interactive reply',
      { interactiveResponseMessage: { body: { text: 'Sent' } } },
      'text',
      'Sent',
    ],
    [
      'live location',
      { liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2, caption: 'Walking' } },
      'location',
      'Location: Walking (1, 2)',
    ],
    [
      'view once v2 extension',
      { viewOnceMessageV2Extension: { message: { audioMessage: { ptt: true } } } },
      'audio',
      null,
    ],
    [
      'edited wrapper around a business reply',
      { editedMessage: { message: { buttonsResponseMessage: { selectedDisplayText: 'No' } } } },
      'text',
      'No',
    ],
  ] satisfies [string, proto.IMessage, string, string | null][])(
    'keeps the readable content of %s',
    (_name, content, type, text) => {
      expect(only(message(content))).toMatchObject({ type, text })
    },
  )

  it('maps remaining unknown content to other', () => {
    expect(only(message({ stickerPackMessage: { name: 'Cats' } }))).toMatchObject({
      type: 'other',
      text: null,
    })
  })

  it('turns an edit into messageEdit, including the editedMessage wrapper', () => {
    const edit: proto.IMessage = {
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        key: { id: 'ORIGINAL' },
        editedMessage: { conversation: 'fixed' },
        timestampMs: 1_700_000_100_500,
      },
    }
    const expected = {
      kind: 'messageEdit',
      chatId: DIRECT,
      messageId: 'ORIGINAL',
      text: 'fixed',
      editedAt: 1_700_000_100,
    }
    expect(only(message(edit))).toEqual(expected)
    expect(only(message({ editedMessage: { message: edit } }))).toEqual(expected)
  })

  it('turns a revoke into messageDelete', () => {
    expect(
      only(
        message({
          protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: 'GONE' } },
        }),
      ),
    ).toEqual({
      kind: 'messageDelete',
      chatId: DIRECT,
      messageId: 'GONE',
      deletedAt: 1_700_000_000,
    })
  })

  it('emits reactions, with an empty emoji for removal', () => {
    const react = (text: string | null, fromMe = false) =>
      only(
        message(
          { reactionMessage: { key: { id: 'TARGET', remoteJid: GROUP }, text } },
          { remoteJid: GROUP, participant: '447700900205:7@s.whatsapp.net', fromMe },
        ),
      )
    expect(react('👍')).toEqual({
      kind: 'reaction',
      chatId: GROUP,
      messageId: 'TARGET',
      reactorId: '447700900205@s.whatsapp.net',
      emoji: '👍',
    })
    expect(react(null)).toMatchObject({ emoji: '' })
    expect(react('❤️', true)).toMatchObject({ reactorId: 'me' })
  })

  it('emits the reactions history sync attaches to their target message', () => {
    const reacted = (key: Partial<WAMessageKey>, reactions: proto.IReaction[]) =>
      normalize(message({ conversation: 'hi' }, key, { reactions }), knownLid).slice(1)
    expect(
      reacted({ remoteJid: GROUP, participant: LID_PN }, [
        {
          key: { remoteJid: GROUP, participant: LID, fromMe: false, id: 'R1' },
          text: '😂',
          senderTimestampMs: 1_700_000_000_500,
        },
        { key: { remoteJid: GROUP, fromMe: true, id: 'R2' }, text: '👍' },
        { key: { remoteJid: GROUP, fromMe: false, id: 'R3' }, text: '🙃' },
      ]),
    ).toEqual([
      { kind: 'reaction', chatId: GROUP, messageId: 'MSG1', reactorId: LID_PN, emoji: '😂' },
      { kind: 'reaction', chatId: GROUP, messageId: 'MSG1', reactorId: 'me', emoji: '👍' },
    ])
    expect(
      reacted({}, [{ key: { remoteJid: DIRECT, fromMe: false, id: 'R4' }, text: '' }]),
    ).toEqual([
      { kind: 'reaction', chatId: DIRECT, messageId: 'MSG1', reactorId: DIRECT, emoji: '' },
    ])
  })

  it.each(['status@broadcast', '12345@broadcast', '120363111111111111@newsletter'])(
    'skips %s',
    (remoteJid) => {
      expect(normalize(message({ conversation: 'x' }, { remoteJid }))).toEqual([])
    },
  )

  it('skips protocol and key-distribution noise', () => {
    expect(
      normalize(
        message({ senderKeyDistributionMessage: { groupId: GROUP }, messageContextInfo: {} }),
      ),
    ).toEqual([])
    expect(
      normalize(
        message({
          protocolMessage: { type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION },
        }),
      ),
    ).toEqual([])
  })

  it('strips device suffixes from chat and sender ids', () => {
    expect(
      only(
        message(
          { conversation: 'hi' },
          { remoteJid: GROUP, participant: '447700900205:12@s.whatsapp.net' },
        ),
      ),
    ).toMatchObject({ chatId: GROUP, senderId: '447700900205@s.whatsapp.net' })
  })

  it('canonicalises LID chats and senders to the phone number when the mapping is known', () => {
    expect(
      only(message({ conversation: 'hi' }, { remoteJid: `987654321:3@lid` }), knownLid),
    ).toMatchObject({
      chatId: LID_PN,
      senderId: LID_PN,
    })
    expect(
      only(message({ conversation: 'hi' }, { remoteJid: GROUP, participant: LID }), knownLid),
    ).toMatchObject({ chatId: GROUP, senderId: LID_PN })
  })

  it('keeps the LID when no mapping is known', () => {
    expect(only(message({ conversation: 'hi' }, { remoteJid: LID }))).toMatchObject({
      chatId: LID,
      senderId: LID,
    })
  })

  it('uses "me" as sender exactly when fromMe', () => {
    const mine = only(message({ conversation: 'hi' }, { fromMe: true }, { pushName: 'Me' }))
    expect(mine).toMatchObject({ fromMe: true, senderId: 'me', senderName: null })
    const theirs = only(message({ conversation: 'hi' }, { fromMe: false }))
    expect(theirs).toMatchObject({ fromMe: false, senderId: DIRECT })
  })

  it('drops messages without a valid timestamp', () => {
    for (const messageTimestamp of [null, 0, -5]) {
      expect(normalize(message({ conversation: 'hi' }, {}, { messageTimestamp }))).toEqual([])
    }
  })

  it('takes the group sender from the message when history omits it from the key', () => {
    expect(
      only(
        message(
          { conversation: 'old' },
          { remoteJid: GROUP },
          { participant: '447700900206@s.whatsapp.net' },
        ),
      ),
    ).toMatchObject({ senderId: '447700900206@s.whatsapp.net' })
  })
})

describe('LID mapping', () => {
  it('reads alternate ids from message keys in both directions', () => {
    expect(mappingsFromKey({ remoteJid: LID, remoteJidAlt: LID_PN })).toEqual([
      { lid: LID, pn: LID_PN },
    ])
    expect(mappingsFromKey({ remoteJid: GROUP, participant: LID_PN, participantAlt: LID })).toEqual(
      [{ lid: LID, pn: LID_PN }],
    )
  })

  it('emits the phone on the LID contact', () => {
    const event = lidContact({ lid: LID, pn: LID_PN })
    expect(event).toEqual({
      kind: 'contact',
      jid: LID,
      name: null,
      phone: '+447700900204',
      isGroup: false,
    })
    expect(IngestEvent.safeParse(event).success).toBe(true)
  })

  it('files LID contacts and chats under the phone number when known', () => {
    expect(normalizeContact({ id: LID, notify: 'Ana' }, knownLid)).toEqual({
      kind: 'contact',
      jid: LID_PN,
      name: 'Ana',
      phone: '+447700900204',
      isGroup: false,
    })
    expect(normalizeChat({ id: GROUP, name: 'Family' }, knownLid)).toMatchObject({
      jid: GROUP,
      isGroup: true,
      phone: null,
    })
  })
})

describe('media', () => {
  const source = (content: proto.IMessage) => mediaSource(unwrapMessage(content))

  it('declares each kind with only the fields that apply', () => {
    expect(
      only(
        message({
          imageMessage: { mimetype: 'image/jpeg', fileLength: 10, width: 800, height: 600 },
        }),
      ),
    ).toMatchObject({
      media: {
        mime: 'image/jpeg',
        size: 10,
        fileName: null,
        width: 800,
        height: 600,
        durationSeconds: null,
        voiceNote: null,
      },
    })
    expect(
      only(
        message({ audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true } }),
      ),
    ).toMatchObject({
      type: 'audio',
      media: { mime: 'audio/ogg', durationSeconds: 7, voiceNote: true },
    })
    expect(
      only(
        message({
          documentMessage: { mimetype: 'TEXT/HTML', fileName: 'page.html', fileLength: 99 },
        }),
      ),
    ).toMatchObject({ media: { mime: 'text/html', fileName: 'page.html', size: 99 } })
    expect(only(message({ stickerMessage: { mimetype: 'not a type' } }))).toMatchObject({
      media: { mime: 'image/webp' },
    })
  })

  it('treats a video note as a video, so download and re-upload accept it', () => {
    const note = { mimetype: 'video/mp4', seconds: 12, url: 'https://mmg.whatsapp.net/x' }
    expect(only(message({ ptvMessage: note }))).toMatchObject({
      type: 'video',
      media: { durationSeconds: 12 },
    })
    expect(source({ ptvMessage: note })?.content).toEqual({ videoMessage: note })
  })

  it('never offers view-once media for download', () => {
    expect(
      source({ viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }),
    ).toBeNull()
    expect(source({ imageMessage: { mimetype: 'image/jpeg', viewOnce: true } })).toBeNull()
    expect(
      only(message({ viewOnceMessage: { message: { videoMessage: { mimetype: 'video/mp4' } } } })),
    ).toMatchObject({ type: 'video', media: null })
  })
})
