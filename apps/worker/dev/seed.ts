// Local dev data and link states, through the real collector endpoints.
//
//   bun run dev:seed                              seed alice@ and bob@, provision carol@ (empty)
//   bun run dev:link <state> [email]              put an account (default alice@example.com) in a link state
//
// States: connected | reconnecting | pairing-qr | pairing-code | unlinked | follow | offline.
// "follow" (every account's default) acts like a real collector: it shows a QR or code when
// pairing is requested from the UI and "connects" 30 s later. "offline" stops the fake
// collector syncing for all accounts; any other state resumes it.
// Every state except "offline" needs `bun run dev:collector` running.
// Ids are shaped like those of the platform the dev Worker serves (`--env telegram` or not).
import type {
  AccountId,
  IngestEvent,
  MediaInfo,
  MessageDetails,
  MessageType,
  Platform,
} from '@bridge/shared'
import { MAX_INGEST_EVENTS } from '@bridge/shared'
import {
  CLIP_THUMBNAIL,
  CLIP_WEBM,
  HOSTILE_HTML,
  LANDSCAPE_THUMBNAIL,
  landscapePng,
  stickerPng,
  textPdf,
  toneWav,
  towerPng,
} from './files'
import {
  collectorFetch,
  collectorJson,
  type LinkMode,
  readState,
  signIn,
  userFetch,
  workerPlatform,
  writeState,
} from './lib'

const PLATFORM = await workerPlatform()

// ---------------------------------------------------------------------------
// Time: all relative to now, in the machine's local time zone (the browser's).

const NOW = Math.floor(Date.now() / 1000)

/** Local wall-clock time `daysAgo` days back; clamped so nothing lands in the future. */
function at(daysAgo: number, hours: number, minutes: number, seconds = 0) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hours, minutes, seconds, 0)
  return Math.min(Math.floor(date.getTime() / 1000), NOW - 60)
}

const minutesAgo = (minutes: number) => NOW - minutes * 60

// ---------------------------------------------------------------------------
// Event builders

type MessageEvent = Extract<IngestEvent, { kind: 'message' }>

/** Telegram's ids are per account in private chats and basic groups, so one counter serves all. */
let telegramMessageId = 1000

function chat(chatId: string) {
  let counter = 0
  const prefix = chatId.split('@')[0]?.slice(-4).toUpperCase() ?? 'X'
  const newId = {
    whatsapp: () => `3EB0${prefix}${String(counter).padStart(4, '0')}`,
    telegram: () => String(++telegramMessageId),
  } satisfies Record<Platform, () => string>
  return (
    sentAt: number,
    from: 'me' | string,
    text: string | null,
    options: {
      type?: MessageType
      quoted?: string
      senderName?: string
      media?: MediaInfo
      details?: MessageDetails
    } = {},
  ): MessageEvent => {
    counter += 1
    return {
      kind: 'message',
      chatId,
      messageId: newId[PLATFORM](),
      senderId: from,
      fromMe: from === 'me',
      sentAt,
      type: options.type ?? 'text',
      text,
      quotedMessageId: options.quoted ?? null,
      senderName: options.senderName ?? null,
      media: options.media ?? null,
      details: options.details ?? null,
    }
  }
}

/** Declared metadata; fields not given do not apply (or are unknown). */
const declared = (mime: string, fields: Partial<MediaInfo> = {}): MediaInfo => ({
  mime,
  size: null,
  fileName: null,
  width: null,
  height: null,
  durationSeconds: null,
  voiceNote: null,
  thumbnail: null,
  ...fields,
})

const vote = (
  message: MessageEvent,
  voterId: string,
  selectedOptions: number[],
  votedAt: number,
): IngestEvent => ({
  kind: 'pollVote',
  chatId: message.chatId,
  messageId: message.messageId,
  voterId,
  selectedOptions,
  votedAtMs: votedAt * 1000,
})

const contact = (
  jid: string,
  name: string | null,
  phone: string | null,
  isGroup = false,
): IngestEvent => ({ kind: 'contact', jid, name, phone, isGroup })

const reaction = (message: MessageEvent, reactorId: string, emoji: string): IngestEvent => ({
  kind: 'reaction',
  chatId: message.chatId,
  messageId: message.messageId,
  reactorId,
  emoji,
})

type SeedFile = { chatId: string; messageId: string; bytes: Uint8Array }

// ---------------------------------------------------------------------------
// Alice: every message shape the UI has to render.

const IDS = {
  whatsapp: {
    MAYA: '447700900101@s.whatsapp.net',
    SAM: '447700900102@s.whatsapp.net',
    PRIYA: '447700900103@s.whatsapp.net',
    JONAS: '447700900104@s.whatsapp.net',
    PHONE_ONLY: '447700900105@s.whatsapp.net',
    GROUP_PHONE_ONLY: '447700900106@s.whatsapp.net',
    UNKNOWN: '100000000000005@lid',
    // LIDs as WhatsApp now addresses group members: Jonas's name is only on his phone
    // number's contact; Rui's phone has no contact of its own.
    JONAS_LID: '100000000000004@lid',
    RUI_LID: '98765432109876@lid',
    CLAIRE: '447700900107@s.whatsapp.net',
    FLAT: '120363041234567890@g.us',
    UNNAMED_GROUP: '120363099999999999@g.us',
    DENTIST: '442079460000@s.whatsapp.net',
    CREW: '120363055555555555@g.us',
    LEA: '447700900108@s.whatsapp.net',
  },
  // Telegram has no LIDs: Jonas is one id, and Rui is a group member with no name.
  telegram: {
    MAYA: 'user:5012345678',
    SAM: 'user:6023456789',
    PRIYA: 'user:7034567890',
    JONAS: 'user:1045678901',
    PHONE_ONLY: 'user:2056789012',
    GROUP_PHONE_ONLY: 'user:3067890123',
    UNKNOWN: 'user:8078901234',
    JONAS_LID: 'user:1045678901',
    RUI_LID: 'user:4089012345',
    CLAIRE: 'user:5090123456',
    FLAT: 'supergroup:1987654321',
    UNNAMED_GROUP: 'group:4455667788',
    DENTIST: 'user:6001234567',
    CREW: 'supergroup:1876543210',
    LEA: 'user:7002345678',
  },
} satisfies Record<Platform, Record<string, string>>

const {
  MAYA,
  SAM,
  PRIYA,
  JONAS,
  PHONE_ONLY,
  GROUP_PHONE_ONLY,
  UNKNOWN,
  JONAS_LID,
  RUI_LID,
  CLAIRE,
  FLAT,
  UNNAMED_GROUP,
  DENTIST,
  CREW,
  LEA,
} = IDS[PLATFORM]

/** How a mention is written in text: WhatsApp uses the id's digits, Telegram the name. */
const mention = (id: string, name: string) =>
  PLATFORM === 'whatsapp' ? `@${id.split('@')[0]}` : `@${name}`

const LONG_TEXT = `Okay, so here's the full plan for the weekend, because I know the group chat is going to bury this otherwise.

Saturday: we meet at the station at 8:15, the train leaves at 8:32 and gets in a little after ten. From there it's about a 25 minute walk to the trailhead. The loop is roughly 14 km with one steep section in the middle, so bring proper shoes and at least a litre and a half of water each. There's a café at the halfway point but it's cash only and closes at three.

Sunday is the lazy day: late breakfast, market, then whoever wants can join the swim. I'll book the table for brunch once everyone confirms.

Rain plan: museum in the morning and the cinema in the afternoon. I'll check the forecast again on Friday night and post here.`

function aliceEvents() {
  const priya = chat(PRIYA)
  const flat = chat(FLAT)
  const sam = chat(SAM)
  const maya = chat(MAYA)
  const phoneOnly = chat(PHONE_ONLY)
  const unknown = chat(UNKNOWN)
  const unnamedGroup = chat(UNNAMED_GROUP)
  const claire = chat(CLAIRE)

  const contacts = [
    contact(MAYA, 'Maya Fernandes', '+447700900101'),
    contact(SAM, 'Sam Okafor', '+447700900102'),
    contact(PRIYA, 'Priya Raman', '+447700900103'),
    contact(JONAS, 'Jonas Weber', '+447700900104'),
    contact(PHONE_ONLY, null, '+447700900105'),
    contact(GROUP_PHONE_ONLY, null, '+447700900106'),
    contact(CLAIRE, 'Claire Martin', '+447700900107'),
    contact(FLAT, 'Flat 4B', null, true),
    contact(UNNAMED_GROUP, null, null, true),
    contact(JONAS_LID, null, '+447700900104'),
    contact(RUI_LID, null, '+447700900109'),
  ]

  // Priya: crosses midnight two days ago, and carries every non-text type.
  const files: SeedFile[] = []
  const stored = (message: MessageEvent, bytes: Uint8Array) => {
    files.push({ chatId: message.chatId, messageId: message.messageId, bytes })
    return message
  }
  const pdf = textPdf('Lease agreement - section 4: deposit and notice period')
  const voice = toneWav(4, 330)
  const song = toneWav(6, 440)
  const landscape = landscapePng(800, 500)
  const tower = towerPng(360, 640)
  const sticker = stickerPng(256)
  const lateNight = priya(at(2, 23, 52), PRIYA, 'Are you still up?')
  const toEdit = priya(at(2, 23, 54), 'me', 'Yes, finishing the slides for tomorow')
  const toDelete = priya(at(1, 10, 5), 'me', 'Oops, wrong chat')
  const dinnerPoll = priya(
    at(1, 10, 3),
    PRIYA,
    'Dinner on Friday? 🍝\n- Thai\n- Pizza\n- Cook at mine',
    {
      type: 'poll',
      details: {
        kind: 'poll',
        question: 'Dinner on Friday? 🍝',
        options: ['Thai', 'Pizza', 'Cook at mine'],
        multipleAnswers: false,
      },
    },
  )
  const priyaMessages = [
    priya(at(3, 18, 2), PRIYA, 'Here is the lease, can you look at section 4 before Friday?'),
    stored(
      priya(at(3, 18, 3), PRIYA, 'Lease_2026_final.pdf', {
        type: 'document',
        media: declared('application/pdf', { size: pdf.length, fileName: 'Lease_2026_final.pdf' }),
      }),
      pdf,
    ),
    stored(
      priya(at(3, 18, 4), PRIYA, 'The listing page they sent, saved', {
        type: 'document',
        media: declared('text/html', {
          size: HOSTILE_HTML.length,
          fileName: 'riverside-listing.html',
        }),
      }),
      HOSTILE_HTML,
    ),
    priya(at(3, 18, 5), PRIYA, 'Floor_plans_full_res.zip', {
      type: 'document',
      media: declared('application/zip', {
        size: 187_000_000,
        fileName: 'Floor_plans_full_res.zip',
      }),
    }),
    priya(at(3, 18, 30), 'me', 'Will do. Is the deposit the same as last year?'),
    lateNight,
    toEdit,
    priya(
      at(2, 23, 58),
      PRIYA,
      'Same. Did you see https://example.com/flats/riverside?ref=chat — the new one by the river',
    ),
    priya(
      at(1, 0, 3),
      'me',
      'Just now. The photos look great, but the price… www.example.org/rent-index says it is way above average',
    ),
    stored(
      priya(at(1, 0, 7), PRIYA, null, {
        type: 'audio',
        media: declared('audio/wav', { size: voice.length, durationSeconds: 4, voiceNote: true }),
      }),
      voice,
    ),
    stored(
      priya(at(1, 0, 8), PRIYA, null, {
        type: 'audio',
        media: declared('audio/wav', { size: song.length, durationSeconds: 6, voiceNote: false }),
      }),
      song,
    ),
    priya(at(1, 0, 8), 'me', null, {
      type: 'audio',
      media: declared('audio/ogg', { size: 21_400, durationSeconds: 14, voiceNote: true }),
    }),
    priya(at(1, 0, 9), PRIYA, 'Ok going to sleep. Night!'),
    stored(
      priya(at(1, 9, 15), PRIYA, 'View from the balcony this morning', {
        type: 'image',
        media: declared('image/png', { size: landscape.length, width: 800, height: 500 }),
      }),
      landscape,
    ),
    stored(
      priya(at(1, 9, 15, 30), PRIYA, null, {
        type: 'image',
        media: declared('image/png', { size: tower.length, width: 360, height: 640 }),
      }),
      tower,
    ),
    priya(at(1, 9, 16), PRIYA, null, {
      type: 'image',
      media: declared('image/jpeg', { size: 2_310_000, width: 1600, height: 1200 }),
    }),
    priya(at(1, 9, 20), 'me', LONG_TEXT),
    priya(at(1, 10, 2), PRIYA, 'Location: Café Lumen, 12 Harbour Street (51.5079, -0.0877)', {
      type: 'location',
      details: {
        kind: 'location',
        latitude: 51.5079,
        longitude: -0.0877,
        name: 'Café Lumen',
        address: '12 Harbour Street',
        live: false,
      },
    }),
    dinnerPoll,
    stored(
      priya(at(1, 10, 4), PRIYA, null, {
        type: 'sticker',
        media: declared('image/png', { size: sticker.length, width: 256, height: 256 }),
      }),
      sticker,
    ),
    priya(at(1, 10, 4, 30), 'me', null, {
      type: 'sticker',
      media: declared('image/webp', { size: 18_000, width: 512, height: 512 }),
    }),
    toDelete,
    priya(at(1, 10, 6), PRIYA, 'Contact: Jonas Weber', {
      type: 'contact',
      details: {
        kind: 'contacts',
        cards: [{ name: 'Jonas Weber', phones: ['+44 7700 900104', '+44 20 7946 0001'] }],
      },
    }),
    stored(
      priya(at(1, 10, 8), PRIYA, 'The view walking in', {
        type: 'video',
        media: declared('video/webm', {
          size: CLIP_WEBM.length,
          width: 160,
          height: 90,
          durationSeconds: 3,
        }),
      }),
      CLIP_WEBM,
    ),
    priya(at(1, 10, 8, 30), PRIYA, null, {
      type: 'video',
      media: declared('video/mp4', {
        size: 4_299_161,
        width: 720,
        height: 1280,
        durationSeconds: 32,
      }),
    }),
    priya(at(1, 10, 9), PRIYA, 'House-warming\nBring a plant 🌱', {
      type: 'event',
      details: {
        kind: 'event',
        name: 'House-warming',
        // Three days ahead, on the hour (`at` never returns future times).
        startsAt: Math.floor(NOW / 3600) * 3600 + 3 * 24 * 3600,
        place: 'Riverside flat',
        canceled: false,
      },
    }),
    priya(at(1, 10, 10), PRIYA, null, { type: 'other' }),
  ]
  // Telegram fetches files on demand, so these are never uploaded here: the fake collector
  // fetches them when asked, slowly enough to watch, and fails `broken-` files to show a retry.
  if (PLATFORM === 'telegram') {
    const MB = 1024 * 1024
    priyaMessages.push(
      priya(at(1, 11, 0), PRIYA, 'The whole walk, unedited', {
        type: 'video',
        media: declared('video/webm', {
          size: 120 * MB,
          width: 1280,
          height: 720,
          durationSeconds: 95,
          thumbnail: CLIP_THUMBNAIL,
        }),
      }),
      priya(at(1, 11, 1), PRIYA, 'Full-res panorama', {
        type: 'image',
        media: declared('image/png', {
          size: 3_400_000,
          width: 1600,
          height: 1000,
          thumbnail: LANDSCAPE_THUMBNAIL,
        }),
      }),
      priya(at(1, 11, 2), PRIYA, null, {
        type: 'image',
        media: declared('image/png', { size: 640_000, width: 800, height: 500 }),
      }),
      priya(at(1, 11, 3), PRIYA, 'Holiday photos backup.zip', {
        type: 'document',
        media: declared('application/zip', {
          size: 260 * MB,
          fileName: 'Holiday photos backup.zip',
        }),
      }),
      priya(at(1, 11, 4), PRIYA, 'broken-archive.rar', {
        type: 'document',
        media: declared('application/vnd.rar', { size: 40 * MB, fileName: 'broken-archive.rar' }),
      }),
      // Over the on-demand cap: described, never fetched.
      priya(at(1, 11, 5), PRIYA, 'Drone flight, 4K', {
        type: 'video',
        media: declared('video/mp4', {
          size: 3 * 1024 * MB,
          width: 3840,
          height: 2160,
          durationSeconds: 1500,
          thumbnail: CLIP_THUMBNAIL,
        }),
      }),
    )
  }
  const quoted = priya(
    minutesAgo(95),
    PRIYA,
    'Yes! Booked for 8pm. Javascript:alert(1) is not a link, but <b>this</b> is just text.',
    {
      quoted: lateNight.messageId,
    },
  )
  priyaMessages.push(quoted)

  // Flat 4B: several senders, one known only by phone.
  const flatMessages = [
    flat(at(0, 0, 0) + 60, MAYA, 'Who took my oat milk 👀', { senderName: 'Maya' }),
    flat(minutesAgo(240), JONAS, 'Not me. Also, the boiler guy comes Thursday between 10 and 12', {
      senderName: 'Jonas',
    }),
    flat(
      minutesAgo(238),
      GROUP_PHONE_ONLY,
      'Hi all, this is Alex from 4C — is anyone getting a parcel? There is a big box downstairs',
      { senderName: 'Alex' },
    ),
    flat(minutesAgo(200), 'me', 'That might be mine, grabbing it now'),
    flat(
      minutesAgo(199),
      MAYA,
      'The rota for this week:\n- Kitchen: Jonas\n- Bathroom: me\n- Bins: you know who',
      { senderName: 'Maya' },
    ),
  ]
  const choresPoll = flat(
    minutesAgo(150),
    MAYA,
    'Which evenings work for the deep clean?\n- Monday\n- Wednesday\n- Sunday',
    {
      senderName: 'Maya',
      type: 'poll',
      details: {
        kind: 'poll',
        question: 'Which evenings work for the deep clean?',
        options: ['Monday', 'Wednesday', 'Sunday'],
        multipleAnswers: true,
      },
    },
  )
  flatMessages.push(choresPoll)
  const rota = flatMessages[4]
  const parcel = flatMessages[3]
  flatMessages.push(flat(minutesAgo(25), JONAS_LID, 'Boiler guy is done, hot water is back 🔥'))
  // Mentions as stored: two LIDs, a phone number, and digits that are nobody.
  const thanks = flat(
    minutesAgo(20),
    MAYA,
    `Huge thanks ${mention(JONAS_LID, 'Jonas')} and ${mention(RUI_LID, 'Rui')} for sorting the boiler 🙌 ${mention(PRIYA, 'Priya')} you missed all the fun. Ticket @12345, invoice: https://example.com/flat/boiler-invoice`,
    { senderName: 'Maya' },
  )
  flatMessages.push(thanks)

  // Sam: 320 messages over nine days; every tenth shares a second with the previous one.
  const openers = [
    'Morning!',
    'Quick one:',
    'Ha,',
    'Honestly',
    'Update:',
    'Also',
    'Btw',
    'Right,',
    'So',
    'Okay',
    'Wait,',
    'Fun fact:',
    'Reminder:',
  ]
  const bodies = [
    'the meeting moved to 3.',
    'did you get the invoice?',
    'I think we should push the launch a week.',
    'that bug is fixed on staging.',
    'lunch at the usual place?',
    'can you send me the numbers from Tuesday?',
    'the client loved it.',
  ]
  const samStart = at(9, 8, 0)
  const samMessages: MessageEvent[] = []
  for (let i = 0; i < 320; i++) {
    const previous = samMessages.at(-1)
    const sentAt =
      previous && i % 10 === 0
        ? previous.sentAt
        : samStart + Math.floor((i * (NOW - 3600 - samStart)) / 320)
    samMessages.push(
      sam(
        sentAt,
        i % 3 === 0 ? 'me' : SAM,
        `${openers[i % openers.length]} ${bodies[i % bodies.length]}`,
      ),
    )
  }
  // Quotes a message far outside the latest page, so the thread cannot show it inline.
  const firstSam = samMessages[4]
  if (firstSam) {
    samMessages.push(
      sam(minutesAgo(30), SAM, 'Going back to what you said on the first day — agreed.', {
        quoted: firstSam.messageId,
      }),
    )
  }

  const mayaMessages = [
    maya(minutesAgo(70), MAYA, 'Are we still on for the climbing gym tonight?'),
    maya(minutesAgo(12), 'me', 'Yes! See you at 7'),
  ]

  const others = [
    phoneOnly(
      at(1, 15, 30),
      PHONE_ONLY,
      'Hi, I am calling about the bike you listed. Is it still available?',
    ),
    phoneOnly(at(1, 15, 41), 'me', 'It is! You can come see it this weekend.'),
    phoneOnly(at(1, 15, 44), PHONE_ONLY, 'Great, Saturday morning works.'),
    unknown(
      at(3, 11, 0),
      UNKNOWN,
      'Your parcel is waiting at the pickup point. Reply STOP to unsubscribe.',
    ),
    unnamedGroup(at(5, 20, 15), MAYA, 'Made a group for the surprise party, do not tell Jonas!', {
      senderName: 'Maya',
    }),
    unnamedGroup(at(5, 20, 17), 'me', 'My lips are sealed 🤐'),
    claire(at(400, 14, 20), CLAIRE, 'It was lovely working with you. Keep in touch!'),
    claire(at(400, 14, 35), 'me', 'Likewise, Claire. All the best with the move.'),
  ]

  const events: IngestEvent[] = [
    ...contacts,
    ...priyaMessages,
    ...flatMessages,
    ...samMessages,
    ...mayaMessages,
    ...others,
    {
      kind: 'messageEdit',
      chatId: PRIYA,
      messageId: toEdit.messageId,
      text: 'Yes, finishing the slides for tomorrow',
      editedAt: at(2, 23, 55),
    },
    // Telegram reports deletes in private chats without the chat.
    {
      kind: 'messageDelete',
      chatId: PLATFORM === 'telegram' ? null : PRIYA,
      messageId: toDelete.messageId,
      deletedAt: at(1, 10, 6),
    },
    vote(dinnerPoll, PRIYA, [0], at(1, 10, 3, 20)),
    vote(dinnerPoll, 'me', [1], at(1, 10, 3, 30)),
    // Changed their mind: the later vote wins.
    vote(dinnerPoll, 'me', [0], at(1, 10, 3, 40)),
    vote(choresPoll, MAYA, [0, 2], minutesAgo(149)),
    vote(choresPoll, JONAS, [1], minutesAgo(148)),
    vote(choresPoll, 'me', [0, 1], minutesAgo(147)),
    vote(choresPoll, GROUP_PHONE_ONLY, [2], minutesAgo(146)),
    // Voted, then took it back.
    vote(choresPoll, GROUP_PHONE_ONLY, [], minutesAgo(145)),
    reaction(lateNight, 'me', '😴'),
    reaction(quoted, 'me', '🎉'),
    reaction(quoted, PRIYA, '🎉'),
    reaction(thanks, 'me', '❤️'),
    reaction(thanks, PRIYA, '😂'),
    reaction(thanks, JONAS_LID, '🙌'),
    reaction(thanks, RUI_LID, '🙌'),
  ]
  if (rota && parcel) {
    events.push(
      reaction(rota, JONAS, '😂'),
      reaction(rota, GROUP_PHONE_ONLY, '😂'),
      reaction(rota, 'me', '👍'),
      reaction(parcel, MAYA, '🙏'),
    )
  }
  return { events, files }
}

// ---------------------------------------------------------------------------
// Bob: a small, different archive, to compare isolation between accounts.

function bobEvents() {
  const dentist = chat(DENTIST)
  const crew = chat(CREW)
  const events: IngestEvent[] = [
    contact(DENTIST, 'Riverside Dental', '+442079460000'),
    contact(CREW, 'Climbing crew', null, true),
    contact(LEA, 'Léa Dubois', '+447700900108'),
    dentist(at(6, 9, 0), DENTIST, 'Reminder: your check-up is on Thursday at 10:30.'),
    dentist(at(6, 9, 12), 'me', 'Thanks, I will be there.'),
    crew(at(2, 19, 0), LEA, 'Bouldering Wednesday?', { senderName: 'Léa' }),
    crew(at(2, 19, 4), 'me', 'In!'),
    crew(minutesAgo(45), LEA, 'New routes are up on the overhang wall', { senderName: 'Léa' }),
  ]
  return { events, files: [] }
}

// ---------------------------------------------------------------------------

async function seedAccount(
  email: string,
  { events, files }: { events: IngestEvent[]; files: SeedFile[] },
) {
  const accountId = await signIn(email)
  for (let i = 0; i < events.length; i += MAX_INGEST_EVENTS) {
    await collectorJson('/ingest', { accountId, events: events.slice(i, i + MAX_INGEST_EVENTS) })
  }
  for (const { chatId, messageId, bytes } of files) {
    await collectorFetch(
      `/media/${accountId}/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}`,
      { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes },
    )
  }
  console.log(`${email}: ${events.length} events, ${files.length} files (account ${accountId})`)
}

const LinkState = [
  'connected',
  'reconnecting',
  'pairing-qr',
  'pairing-code',
  'unlinked',
  'follow',
  'offline',
] as const
type LinkState = (typeof LinkState)[number]
const isLinkState = (value: string | undefined): value is LinkState =>
  LinkState.some((state) => state === value)

async function expectOk(response: Response, what: string) {
  if (!response.ok) throw new Error(`${what}: ${response.status} ${await response.text()}`)
}

async function setLink(state: LinkState, email: string) {
  const current = readState()
  if (state === 'offline') {
    writeState({ ...current, offline: true })
    console.log('fake collector paused: every account now reads as collector_offline within 60 s')
    return
  }
  const accountId: AccountId = await signIn(email)
  const mode: LinkMode = state === 'pairing-qr' || state === 'pairing-code' ? 'pairing' : state
  writeState({ offline: false, accounts: { ...current.accounts, [accountId]: { email, mode } } })

  const post = (path: string, body?: unknown) =>
    userFetch(email, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
  if (state === 'unlinked') {
    await expectOk(await post('/link/disconnect'), 'disconnect')
  } else if (state !== 'follow') {
    // Linked states need want_linked; a QR request sets it and is not rate limited.
    const phone = state === 'pairing-code' ? '447700900110' : null
    await expectOk(await post('/link/pair', { phone }), 'pair')
  }
  console.log(`${email}: ${state} (needs \`bun run dev:collector\` running)`)
}

const [flag, value, email = 'alice@example.com'] = process.argv.slice(2)
if (flag === '--link') {
  if (!isLinkState(value)) throw new Error(`--link expects one of: ${LinkState.join(', ')}`)
  await setLink(value, email)
} else {
  await seedAccount('alice@example.com', aliceEvents())
  await seedAccount('bob@example.com', bobEvents())
  await signIn('carol@example.com')
  console.log('carol@example.com: provisioned with an empty archive')
}
