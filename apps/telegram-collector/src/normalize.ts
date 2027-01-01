import {
  type ContactCard,
  type IngestEvent,
  MAX_POLL_OPTIONS,
  MAX_THUMBNAIL_BYTES,
  type MediaInfo,
  type MediaKind,
  type MessageDetails,
  type MessageType,
  Mime,
} from '@bridge/shared'
import { Api, utils } from 'telegram'
import { actorOfPeer, type ChatRef, chatIdOf, chatOfPeer, type Peers } from './ids'

export type MessageEvent = Extract<IngestEvent, { kind: 'message' }>
type ContactEvent = Extract<IngestEvent, { kind: 'contact' }>
type ReactionEvent = Extract<IngestEvent, { kind: 'reaction' }>
type PollVoteEvent = Extract<IngestEvent, { kind: 'pollVote' }>

const MAX_TEXT = 16384
const MAX_NAME = 256

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text)

function displayName(...candidates: (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed) return clip(trimmed, MAX_NAME)
  }
  return null
}

const lines = (...parts: (string | null | undefined)[]) =>
  parts.flatMap((part) => (part?.trim() ? [part.trim()] : [])).join('\n')

/** E.164 as the Worker stores it; Telegram gives the digits alone. */
export function e164(phone: string | undefined): string | null {
  return phone && /^\d{5,20}$/.test(phone) ? `+${phone}` : null
}

/** The chat a message belongs to; null for broadcast channels and empty messages. */
export function messageChat(message: Api.TypeMessage, peers: Peers): ChatRef | null {
  if (message instanceof Api.MessageEmpty) {
    return message.peerId ? chatOfPeer(message.peerId, peers) : null
  }
  // A channel post is a broadcast even before the channel itself was seen.
  if (message.post && message.peerId instanceof Api.PeerChannel) return null
  return chatOfPeer(message.peerId, peers)
}

/** Who sent a message: `"me"` for the account, else the sending user, group or channel. */
function senderOf(message: Api.Message, chat: ChatRef, peers: Peers): string {
  if (message.out) return 'me'
  if (message.fromId) return actorOfPeer(message.fromId, peers)
  // Private chats leave the sender out (it is the other side); groups do for anonymous admins.
  return chat.kind === 'user' ? (chat.id === peers.selfId ? 'me' : chatIdOf(chat)) : chatIdOf(chat)
}

// --- Media ---------------------------------------------------------------------------------

type PhotoSizeWithBytes = Api.PhotoSize | Api.PhotoSizeProgressive

const sizeBytes = (size: PhotoSizeWithBytes) =>
  size instanceof Api.PhotoSize ? size.size : Math.max(0, ...size.sizes)

/** The size a photo downloads as: its largest. */
export function largestPhotoSize(photo: Api.Photo): PhotoSizeWithBytes | null {
  let best: PhotoSizeWithBytes | null = null
  for (const size of photo.sizes) {
    if (!(size instanceof Api.PhotoSize || size instanceof Api.PhotoSizeProgressive)) continue
    if (!best || sizeBytes(size) > sizeBytes(best)) best = size
  }
  return best
}

/** Telegram's inline preview (a few hundred bytes, headerless) as a whole JPEG, base64. */
export function strippedThumbnail(sizes: Api.TypePhotoSize[] | undefined): string | null {
  const stripped = sizes?.find((size) => size instanceof Api.PhotoStrippedSize)
  if (!stripped || stripped.bytes.length < 3) return null
  const jpeg = utils.strippedPhotoToJpg(stripped.bytes)
  return jpeg.length <= MAX_THUMBNAIL_BYTES ? jpeg.toString('base64') : null
}

const dimension = (value: number | undefined) =>
  value !== undefined && Number.isInteger(value) && value > 0 && value <= 100_000 ? value : null

const seconds = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1_000_000
    ? Math.round(value)
    : null

const byteCount = (value: { toString(): string }) => {
  const size = Number(value.toString())
  return Number.isSafeInteger(size) && size >= 0 ? size : null
}

const mime = (raw: string, fallback: string) => {
  const parsed = Mime.safeParse(raw.toLowerCase().split(';')[0]?.trim())
  return parsed.success ? parsed.data : fallback
}

const emptyInfo = (mimeType: string): MediaInfo => ({
  mime: mimeType,
  size: null,
  fileName: null,
  width: null,
  height: null,
  durationSeconds: null,
  voiceNote: null,
  thumbnail: null,
})

export type MediaFacts = { kind: MediaKind; info: MediaInfo }

function photoFacts(photo: Api.Photo): MediaFacts {
  const largest = largestPhotoSize(photo)
  return {
    kind: 'image',
    info: {
      ...emptyInfo('image/jpeg'),
      size: largest && sizeBytes(largest),
      width: dimension(largest?.w),
      height: dimension(largest?.h),
      thumbnail: strippedThumbnail(photo.sizes),
    },
  }
}

function documentFacts(document: Api.Document): MediaFacts {
  const attribute = <T>(type: abstract new (...args: never[]) => T) =>
    document.attributes.find((a): a is T & Api.TypeDocumentAttribute => a instanceof type)
  const video = attribute(Api.DocumentAttributeVideo)
  const audio = attribute(Api.DocumentAttributeAudio)
  const image = attribute(Api.DocumentAttributeImageSize)
  const fileName = displayName(attribute(Api.DocumentAttributeFilename)?.fileName)
  const size = byteCount(document.size)
  const thumbnail = strippedThumbnail(document.thumbs)
  if (attribute(Api.DocumentAttributeSticker)) {
    return {
      kind: 'sticker',
      info: {
        ...emptyInfo(mime(document.mimeType, 'image/webp')),
        size,
        width: dimension(image?.w ?? video?.w),
        height: dimension(image?.h ?? video?.h),
        thumbnail,
      },
    }
  }
  // Round video notes and GIFs (silent MP4s) are videos too.
  if (video) {
    return {
      kind: 'video',
      info: {
        ...emptyInfo(mime(document.mimeType, 'video/mp4')),
        size,
        width: dimension(video.w),
        height: dimension(video.h),
        durationSeconds: seconds(video.duration),
        thumbnail,
      },
    }
  }
  if (audio) {
    return {
      kind: 'audio',
      info: {
        ...emptyInfo(mime(document.mimeType, audio.voice ? 'audio/ogg' : 'audio/mpeg')),
        size,
        durationSeconds: seconds(audio.duration),
        voiceNote: audio.voice === true,
      },
    }
  }
  return {
    kind: 'document',
    info: {
      ...emptyInfo(mime(document.mimeType, 'application/octet-stream')),
      size,
      fileName,
    },
  }
}

/** The file of a message, as declared; null when it has none (or it self-destructed). */
export function mediaFacts(media: Api.TypeMessageMedia | undefined): MediaFacts | null {
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    return photoFacts(media.photo)
  }
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    return documentFacts(media.document)
  }
  return null
}

// --- Structured content --------------------------------------------------------------------

const coordinate = (value: number, limit: number) =>
  Number.isFinite(value) && Math.abs(value) <= limit ? value : null

function locationDetails(media: Api.TypeMessageMedia): MessageDetails | null {
  const geo =
    media instanceof Api.MessageMediaGeo ||
    media instanceof Api.MessageMediaVenue ||
    media instanceof Api.MessageMediaGeoLive
      ? media.geo
      : null
  if (!(geo instanceof Api.GeoPoint)) return null
  const latitude = coordinate(geo.lat, 90)
  const longitude = coordinate(geo.long, 180)
  if (latitude === null || longitude === null) return null
  const venue = media instanceof Api.MessageMediaVenue ? media : null
  return {
    kind: 'location',
    latitude,
    longitude,
    name: displayName(venue?.title),
    address: venue?.address.trim() ? clip(venue.address.trim(), 512) : null,
    live: media instanceof Api.MessageMediaGeoLive,
  }
}

function contactCard(media: Api.MessageMediaContact): ContactCard {
  const phone = displayName(media.phoneNumber)
  return {
    name: displayName(`${media.firstName} ${media.lastName}`),
    phones: phone ? [clip(phone, 64)] : [],
  }
}

/** A poll's options as Telegram identifies them in votes, in display order. */
export function pollOptions(poll: Api.Poll) {
  const answers = poll.answers
    .filter((answer): answer is Api.PollAnswer => answer instanceof Api.PollAnswer)
    .flatMap((answer) => {
      const name = displayName(answer.text.text)
      return name ? [{ name, option: Buffer.from(answer.option).toString('base64') }] : []
    })
    .slice(0, MAX_POLL_OPTIONS)
  return { names: answers.map((answer) => answer.name), options: answers.map((a) => a.option) }
}

function pollDetails(poll: Api.Poll): MessageDetails | null {
  const question = displayName(poll.question.text)
  const { names } = pollOptions(poll)
  if (!question || names.length === 0) return null
  return {
    kind: 'poll',
    question: clip(question, 1024),
    options: names,
    multipleAnswers: poll.multipleChoice === true,
  }
}

type Content = { type: MessageType; text: string | null; details: MessageDetails | null }

function content(message: Api.Message): Content {
  const caption = message.message.trim() ? message.message : null
  const { media } = message
  if (
    !media ||
    media instanceof Api.MessageMediaEmpty ||
    media instanceof Api.MessageMediaWebPage
  ) {
    return { type: 'text', text: caption, details: null }
  }
  const facts = mediaFacts(media)
  if (facts) return { type: facts.kind, text: caption, details: null }
  // A self-destructing photo or video: the type is known, the file is not.
  if (media instanceof Api.MessageMediaPhoto) return { type: 'image', text: caption, details: null }
  if (media instanceof Api.MessageMediaDocument) {
    return { type: media.voice ? 'audio' : 'video', text: caption, details: null }
  }
  const location = locationDetails(media)
  if (location?.kind === 'location') {
    const coordinates = `(${location.latitude}, ${location.longitude})`
    const label = displayName(location.name, location.address)
    return {
      type: 'location',
      text: ['Location:', label, coordinates].filter(Boolean).join(' '),
      details: location,
    }
  }
  if (media instanceof Api.MessageMediaContact) {
    const card = contactCard(media)
    return {
      type: 'contact',
      text: `Contact: ${card.name ?? card.phones[0] ?? 'unknown'}`,
      details: card.name || card.phones.length ? { kind: 'contacts', cards: [card] } : null,
    }
  }
  if (media instanceof Api.MessageMediaPoll) {
    const details = pollDetails(media.poll)
    const text =
      details?.kind === 'poll'
        ? lines(details.question, ...details.options.map((name) => `- ${name}`))
        : null
    return { type: 'poll', text, details }
  }
  // Dice, games, invoices, stories, giveaways, paid media…: kept as what they are not.
  return { type: 'other', text: caption, details: null }
}

// --- Events --------------------------------------------------------------------------------

/** The message event for a message in an archived chat; null for anything else. */
export function messageEvent(message: Api.TypeMessage, peers: Peers): MessageEvent | null {
  if (!(message instanceof Api.Message)) return null
  const chat = messageChat(message, peers)
  if (!chat) return null
  const { type, text, details } = content(message)
  const senderId = senderOf(message, chat, peers)
  const reply = message.replyTo
  // A reply to a message in another chat cannot point at anything in this one.
  const quoted =
    reply?.replyToMsgId !== undefined && !reply.replyToPeerId ? reply.replyToMsgId : null
  const facts = mediaFacts(message.media)
  return {
    kind: 'message',
    chatId: chatIdOf(chat),
    messageId: String(message.id),
    senderId,
    fromMe: senderId === 'me',
    sentAt: message.date,
    type,
    text: text && clip(text, MAX_TEXT),
    quotedMessageId: quoted === null ? null : String(quoted),
    senderName: null,
    media: facts && facts.kind === type ? facts.info : null,
    details,
  }
}

/**
 * Everything one message says: the message, the reactions Telegram shows who made, and the
 * account's own poll vote. Only what is there is reported; nothing is cleared.
 */
export function normalizeMessage(
  message: Api.TypeMessage,
  peers: Peers,
  nowMs = Date.now(),
): IngestEvent[] {
  const event = messageEvent(message, peers)
  if (!event || !(message instanceof Api.Message)) return []
  const events: IngestEvent[] = [event]
  if (message.reactions) {
    const { reactions } = reactionState(message.reactions, peers)
    for (const [reactorId, emoji] of reactions) {
      events.push(reactionEvent(event, reactorId, emoji))
    }
  }
  const media = message.media
  if (media instanceof Api.MessageMediaPoll) {
    const vote = ownVote(event.chatId, event.messageId, media.poll, media.results, nowMs)
    if (vote && vote.selectedOptions.length > 0) events.push(vote)
  }
  return events
}

/** An edit; null when nothing user-visible changed (Telegram also "edits" to update buttons). */
export function editEvent(message: Api.TypeMessage, peers: Peers): IngestEvent | null {
  const event = messageEvent(message, peers)
  if (!event || !(message instanceof Api.Message) || !message.editDate || message.editHide) {
    return null
  }
  return {
    kind: 'messageEdit',
    chatId: event.chatId,
    messageId: event.messageId,
    text: event.text ?? '',
    editedAt: message.editDate,
  }
}

/**
 * Deletes. Private chats and basic groups share one message id space per account, and Telegram
 * reports those deletes without a chat; supergroups number their own messages.
 */
export function deleteEvents(
  messageIds: number[],
  supergroup: ChatRef | null,
  deletedAt: number,
): IngestEvent[] {
  return messageIds.map((id) => ({
    kind: 'messageDelete',
    chatId: supergroup && chatIdOf(supergroup),
    messageId: String(id),
    deletedAt,
  }))
}

const reactionEvent = (
  { chatId, messageId }: { chatId: string; messageId: string },
  reactorId: string,
  emoji: string,
): ReactionEvent => ({ kind: 'reaction', chatId, messageId, reactorId, emoji })

const reactionEmoji = (reaction: Api.TypeReaction) =>
  reaction instanceof Api.ReactionEmoji ? clip(reaction.emoticon, 64) || null : null

/**
 * Who reacted with what, as far as Telegram says. `complete` means everyone who reacted is
 * listed, so anyone missing has no reaction. Custom-emoji and paid reactions have no emoji to
 * show and are left out.
 */
export function reactionState(reactions: Api.MessageReactions, peers: Peers) {
  const found = new Map<string, string>()
  // Our own choice is always known, unless Telegram sent the trimmed (`min`) form.
  const mine = reactions.min
    ? undefined
    : reactions.results
        .filter((result) => result.chosenOrder !== undefined)
        .sort((a, b) => (a.chosenOrder ?? 0) - (b.chosenOrder ?? 0))[0]
  const recent = reactions.recentReactions ?? []
  for (const reaction of recent) {
    const reactorId = reaction.my ? 'me' : actorOfPeer(reaction.peerId, peers)
    const emoji = reactionEmoji(reaction.reaction)
    if (emoji && !found.has(reactorId)) found.set(reactorId, emoji)
  }
  const myEmoji = mine && reactionEmoji(mine.reaction)
  if (myEmoji) found.set('me', myEmoji)
  const total = reactions.results.reduce((sum, result) => sum + result.count, 0)
  return {
    reactions: found,
    /** Whether a missing reactor certainly has no reaction. */
    complete: recent.length > 0 ? recent.length >= total : total === 0,
    mineKnown: !reactions.min,
  }
}

/**
 * A live reaction update: the reactions now, plus removals for reactors `previous` had that are
 * certainly gone.
 */
export function reactionUpdate(
  target: { chatId: string; messageId: string },
  reactions: Api.MessageReactions,
  previous: ReadonlySet<string>,
  peers: Peers,
): { events: ReactionEvent[]; reactors: Set<string> } {
  const state = reactionState(reactions, peers)
  const events = [...state.reactions].map(([reactorId, emoji]) =>
    reactionEvent(target, reactorId, emoji),
  )
  for (const reactorId of previous) {
    if (state.reactions.has(reactorId)) continue
    const gone = state.complete || (reactorId === 'me' && state.mineKnown)
    if (gone) events.push(reactionEvent(target, reactorId, ''))
  }
  // Without a complete list, removals stay unknown: keep remembering the earlier reactors.
  const reactors = new Set(state.reactions.keys())
  if (!state.complete) {
    for (const reactorId of previous)
      if (reactorId !== 'me' || !state.mineKnown) reactors.add(reactorId)
  }
  return { events, reactors }
}

/** The account's own vote, from the results Telegram attaches to the poll. */
export function ownVote(
  chatId: string,
  messageId: string,
  poll: Api.Poll,
  results: Api.PollResults,
  nowMs: number,
): PollVoteEvent | null {
  if (results.min || !results.results) return null
  const { options } = pollOptions(poll)
  const chosen = new Set(
    results.results
      .filter((result) => result.chosen)
      .map((result) => Buffer.from(result.option).toString('base64')),
  )
  return {
    kind: 'pollVote',
    chatId,
    messageId,
    voterId: 'me',
    selectedOptions: options.flatMap((option, index) => (chosen.has(option) ? [index] : [])),
    votedAtMs: nowMs,
  }
}

/** Voters of a public poll, as `messages.getPollVotes` lists them. */
export function listedVotes(
  target: { chatId: string; messageId: string },
  options: string[],
  votes: Api.TypeMessagePeerVote[],
  peers: Peers,
): PollVoteEvent[] {
  const byVoter = new Map<string, { selected: Set<number>; date: number }>()
  for (const vote of votes) {
    const chosen =
      vote instanceof Api.MessagePeerVote
        ? [vote.option]
        : vote instanceof Api.MessagePeerVoteMultiple
          ? vote.options
          : []
    const voterId = actorOfPeer(vote.peer, peers)
    const entry = byVoter.get(voterId) ?? { selected: new Set<number>(), date: vote.date }
    for (const option of chosen) {
      const index = options.indexOf(Buffer.from(option).toString('base64'))
      if (index >= 0) entry.selected.add(index)
    }
    entry.date = Math.max(entry.date, vote.date)
    byVoter.set(voterId, entry)
  }
  return [...byVoter].flatMap(([voterId, { selected, date }]) =>
    selected.size > 0 && date > 0
      ? [
          {
            kind: 'pollVote' as const,
            ...target,
            voterId,
            selectedOptions: [...selected].sort((a, b) => a - b),
            votedAtMs: date * 1000,
          },
        ]
      : [],
  )
}

/** Names for the people and chats in a batch; broadcast channels only name their posts. */
export function contactEvents(entities: (Api.TypeUser | Api.TypeChat)[]): ContactEvent[] {
  return entities.flatMap((entity): ContactEvent[] => {
    if (entity instanceof Api.User) {
      if (entity.min) return []
      return [
        {
          kind: 'contact',
          jid: `user:${entity.id.toString()}`,
          // A contact's first and last names are the ones the account saved them under.
          name: entity.deleted
            ? null
            : displayName(
                [entity.firstName, entity.lastName].filter(Boolean).join(' '),
                entity.username,
              ),
          phone: e164(entity.phone),
          isGroup: false,
        },
      ]
    }
    if (entity instanceof Api.Chat || entity instanceof Api.ChatForbidden) {
      const name = displayName(entity.title)
      return [
        { kind: 'contact', jid: `group:${entity.id.toString()}`, name, phone: null, isGroup: true },
      ]
    }
    if (entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden) {
      const name = displayName(entity.title)
      const id = entity.id.toString()
      return entity.broadcast
        ? [{ kind: 'contact', jid: `channel:${id}`, name, phone: null, isGroup: false }]
        : [{ kind: 'contact', jid: `supergroup:${id}`, name, phone: null, isGroup: true }]
    }
    return []
  })
}
