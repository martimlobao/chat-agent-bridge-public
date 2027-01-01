import type { MediaFailure } from '@bridge/shared'
import { type ReactNode, type ToggleEvent, useId, useRef, useState } from 'react'
import { type Message, mediaUrl, useOnDemandMedia } from '../api'
import {
  DELETED_LABEL,
  fileTypeLabel,
  formatBytes,
  formatDateTime,
  formatProgress,
  formatTime,
  mapUrl,
  mediaSummary,
  messagePreview,
  plural,
  senderLabel,
  TYPE_LABELS,
  typeLabel,
} from '../lib/format'
import { PLATFORM } from '../platform'
import { RichText } from './rich-text'
import {
  CalendarIcon,
  cx,
  Dialog,
  DownloadIcon,
  FileIcon,
  ImageIcon,
  MicIcon,
  PinIcon,
  ReplyIcon,
  Spinner,
  VideoIcon,
} from './ui'

type Media = NonNullable<Message['media']>
type Details = NonNullable<Message['details']>
type DetailsOf<Kind extends Details['kind']> = Extract<Details, { kind: Kind }>

export function MessageItem({
  message,
  showSender,
  quoted,
  highlighted,
  onQuoteClick,
}: {
  message: Message
  showSender: boolean
  /** The quoted message if it is loaded, null if it is not, undefined if this is not a reply. */
  quoted: Message | null | undefined
  highlighted: boolean
  onQuoteClick: (messageId: string) => void
}) {
  const deleted = message.deletedAt !== null
  const time = (
    <>
      <HistoryLabel message={message} />
      <time dateTime={new Date(message.sentAt * 1000).toISOString()}>
        {formatTime(message.sentAt)}
      </time>
    </>
  )
  // Stickers are shown bare, like WhatsApp does, when there is a picture to show.
  const sticker =
    !deleted &&
    message.type === 'sticker' &&
    message.media?.availability === 'stored' &&
    message.media.inline
      ? message.media
      : null
  return (
    <li
      data-message-id={message.messageId}
      className={cx(
        'flex flex-col px-3 md:px-6',
        message.fromMe ? 'items-end' : 'items-start',
        showSender ? 'mt-3' : 'mt-1',
      )}
    >
      {sticker ? (
        <div
          className={cx(
            'flex flex-col rounded-2xl',
            message.fromMe ? 'items-end' : 'items-start',
            highlighted && 'ring-2 ring-accent ring-offset-2 ring-offset-thread',
          )}
        >
          {showSender && <SenderLine message={message} />}
          <img
            src={mediaUrl(message.chatId, message.messageId)}
            alt={`Sticker from ${senderLabel(message)}`}
            loading="lazy"
            decoding="async"
            width={128}
            height={128}
            className="size-32 object-contain"
          />
          <p className="mt-0.5 flex gap-1.5 rounded-full bg-surface/80 px-2 text-[0.6875rem] text-muted shadow-xs">
            {time}
          </p>
        </div>
      ) : (
        <div
          className={cx(
            'max-w-[85%] rounded-2xl px-3 py-2 shadow-xs md:max-w-[min(70%,40rem)]',
            message.fromMe ? 'rounded-br-md bg-bubble-out' : 'rounded-bl-md bg-bubble-in',
            highlighted && 'ring-2 ring-accent ring-offset-2 ring-offset-thread',
          )}
        >
          {showSender && <SenderLine message={message} />}
          {message.quotedMessageId !== null && !deleted && (
            <QuotedSnippet
              id={message.quotedMessageId}
              quoted={quoted ?? null}
              onClick={onQuoteClick}
            />
          )}
          {deleted ? (
            <p className="text-sm text-muted italic">{DELETED_LABEL}</p>
          ) : (
            <MessageBody message={message} />
          )}
          <p className="mt-0.5 flex justify-end gap-1.5 text-[0.6875rem] text-muted">{time}</p>
        </div>
      )}
      {message.reactions.length > 0 && (
        <Reactions reactions={message.reactions} fromMe={message.fromMe} />
      )}
    </li>
  )
}

function SenderLine({ message }: { message: Message }) {
  const name = senderLabel(message)
  return (
    <p className="mb-0.5 flex min-w-0 items-baseline gap-2 text-xs">
      <span className="truncate font-semibold text-accent">{name}</span>
      {message.senderPhone && message.senderPhone !== name && (
        <span className="shrink-0 text-muted">{message.senderPhone}</span>
      )}
    </p>
  )
}

function QuotedSnippet({
  id,
  quoted,
  onClick,
}: {
  id: string
  quoted: Message | null
  onClick: (messageId: string) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onClick(id)}
      className="mb-1.5 block w-full rounded-lg border-l-4 border-accent bg-raised/70 px-2.5 py-1.5 text-left text-xs hover:bg-raised"
    >
      {quoted ? (
        <>
          <span className="block font-semibold text-accent">{senderLabel(quoted)}</span>
          <span className="line-clamp-2 text-muted">
            {quoted.deletedAt !== null
              ? DELETED_LABEL
              : messagePreview({
                  ...quoted,
                  fromMe: false,
                  voiceNote: quoted.media?.voiceNote === true,
                })}
          </span>
        </>
      ) : (
        <span className="flex items-center gap-1.5 text-muted">
          <ReplyIcon className="size-3.5" />
          Reply to an earlier message · Show it
        </span>
      )}
    </button>
  )
}

/**
 * "edited" on an edited message, "history" on a deleted one with saved text; either opens the
 * earlier texts when the archive saw any.
 */
function HistoryLabel({ message }: { message: Message }) {
  const [open, setOpen] = useState(false)
  const { previousVersions, editedAt, deletedAt, mentions } = message
  const label = deletedAt !== null ? 'history' : editedAt !== null ? 'edited' : null
  if (label === null) return null
  if (previousVersions.length === 0) return deletedAt === null ? <span>{label}</span> : null
  const versions =
    deletedAt === null && editedAt !== null
      ? [...previousVersions, { text: message.text, writtenAt: editedAt }]
      : previousVersions
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="underline decoration-dotted underline-offset-2 hover:text-ink"
      >
        {label}
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Message history">
        <ol className="flex flex-col gap-3">
          {versions.map((version, index) => (
            <li key={version.writtenAt} className="flex flex-col gap-0.5">
              <span className="text-xs text-muted">
                {index === 0 && version.writtenAt === message.sentAt ? 'Sent' : 'Edited'}{' '}
                {formatDateTime(version.writtenAt)}
                {index === versions.length - 1 && deletedAt === null && ' · current'}
              </span>
              {version.text ? (
                <RichText text={version.text} mentions={mentions} />
              ) : (
                <span className="text-sm text-muted italic">No text</span>
              )}
            </li>
          ))}
          {deletedAt !== null && (
            <li className="text-xs text-muted">Deleted {formatDateTime(deletedAt)}</li>
          )}
        </ol>
      </Dialog>
    </>
  )
}

function MessageBody({ message }: { message: Message }) {
  const { type, text, media, details, mentions } = message
  if (type === 'text') return <RichText text={text ?? ''} mentions={mentions} />
  const caption = text && <RichText text={text} mentions={mentions} />
  switch (details?.kind) {
    case 'poll':
      return <Poll poll={details} />
    case 'location':
      return <Location location={details} />
    case 'contacts':
      return <Contacts contacts={details} />
    case 'event': {
      // The text starts with the name, which the card already shows.
      const description = text?.split('\n').slice(1).join('\n')
      return (
        <>
          <Event event={details} />
          {description && <RichText text={description} mentions={mentions} />}
        </>
      )
    }
    case undefined:
      break
  }
  if (media) {
    // A document's text is its caption, or its file name when it has none.
    const showCaption = !(media.kind === 'document' && text === media.fileName)
    return (
      <>
        <MediaView message={message} media={media} />
        {showCaption && caption}
      </>
    )
  }
  return (
    <>
      <MediaPlaceholder
        kind={type}
        label={MEDIA_TYPES.has(type) ? `${TYPE_LABELS[type]} · not available` : TYPE_LABELS[type]}
      />
      {caption}
    </>
  )
}

function MediaView({ message, media }: { message: Message; media: Media }) {
  return media.availability === 'on_demand' ? (
    <OnDemandMedia message={message} media={media} />
  ) : (
    <FileView message={message} media={media} />
  )
}

const FAILURE_TEXT = {
  timed_out: 'Timed out',
  not_found: `No longer on ${PLATFORM.name}`,
  too_large: 'Too large to download',
  download_failed: 'Couldn’t download',
  upload_failed: 'Couldn’t save the file',
} satisfies Record<MediaFailure, string>

/** Shown as stored media once it is fetched, and as a card to fetch it until then. */
function OnDemandMedia({ message, media: initial }: { message: Message; media: Media }) {
  const { media, request } = useOnDemandMedia(message.chatId, message.messageId, initial)
  if (media.availability !== 'on_demand') return <FileView message={message} media={media} />
  const state = media.request
  const fetching =
    request.isPending || state?.status === 'pending' || state?.status === 'downloading'
  const failed = request.isError || state?.status === 'failed'
  const status = fetching ? (
    <Spinner
      label={
        state?.status === 'downloading'
          ? formatProgress(state.receivedBytes, state.totalBytes ?? media.size)
          : `Asking ${PLATFORM.name}…`
      }
    />
  ) : failed ? (
    <span className="text-danger">
      {state?.status === 'failed' ? FAILURE_TEXT[state.reason] : 'Couldn’t download'}
    </span>
  ) : null
  const button = !fetching && (
    <button
      type="button"
      onClick={() => request.mutate()}
      className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-surface px-3 text-xs font-medium text-accent shadow-xs hover:bg-raised"
    >
      <DownloadIcon className="size-4" />
      {failed
        ? 'Try again'
        : `Download${media.size === null ? '' : ` · ${formatBytes(media.size)}`}`}
    </button>
  )
  const label = typeLabel(media.kind, media.voiceNote === true)

  if (media.kind === 'image' || media.kind === 'video' || media.kind === 'sticker') {
    return (
      <figure className="mb-1">
        <div
          className={cx(
            'relative flex flex-col items-center justify-center gap-2 overflow-hidden rounded-lg bg-raised p-3 text-xs text-muted',
            media.kind === 'sticker' ? 'size-32' : MEDIA_WIDTH,
          )}
          style={media.kind === 'sticker' ? undefined : { aspectRatio: aspectRatio(media, 4 / 3) }}
        >
          {media.thumbnail !== null && <ThumbnailBackdrop thumbnail={media.thumbnail} />}
          {media.thumbnail === null && <MediaIcon kind={media.kind} />}
          <span className="relative flex flex-col items-center gap-2">
            {button}
            {status && (
              <span className="rounded-full bg-surface/90 px-2.5 py-1 text-ink shadow-xs">
                {status}
              </span>
            )}
          </span>
        </div>
        {media.kind !== 'sticker' && (
          <figcaption className="mt-1 text-xs text-muted">{mediaSummary(label, media)}</figcaption>
        )}
      </figure>
    )
  }
  const name = media.fileName ?? label
  return (
    <div className="mb-1 flex w-64 max-w-full items-center gap-3 rounded-lg bg-raised p-2.5 sm:w-72">
      <MediaIcon kind={media.kind} className="size-8 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={name}>
          {name}
        </p>
        <p className="text-xs text-muted">
          {status ??
            mediaSummary(fileTypeLabel(media.fileName, media.mime), {
              durationSeconds: media.durationSeconds,
              size: media.size,
            })}
        </p>
      </div>
      {!fetching && (
        <button
          type="button"
          onClick={() => request.mutate()}
          aria-label={failed ? `Try downloading ${name} again` : `Download ${name}`}
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-accent hover:bg-surface"
        >
          <DownloadIcon className="size-5" />
        </button>
      )}
    </div>
  )
}

/** A tiny preview, blurred and stretched to fill the space the file will take. */
function ThumbnailBackdrop({ thumbnail }: { thumbnail: string }) {
  return (
    <img
      src={`data:image/jpeg;base64,${thumbnail}`}
      alt=""
      aria-hidden="true"
      className="absolute inset-0 size-full scale-110 object-cover blur-md"
    />
  )
}

function MediaIcon({
  kind,
  className = 'size-6 shrink-0',
}: {
  kind: Message['type']
  className?: string
}) {
  const Icon = KIND_ICONS[kind] ?? FileIcon
  return <Icon className={className} />
}

function FileView({ message, media }: { message: Message; media: Media }) {
  const label = typeLabel(media.kind, media.voiceNote === true)
  const stored = media.availability === 'stored'
  const playable = stored && media.inline
  if (media.kind === 'document' || (stored && !media.inline)) {
    return <DocumentCard message={message} media={media} />
  }
  if (!playable) {
    return (
      <MediaPlaceholder
        kind={media.kind}
        label={`${mediaSummary(label, media)} · not available`}
        media={media}
      />
    )
  }
  const src = mediaUrl(message.chatId, message.messageId)
  switch (media.kind) {
    case 'image':
    case 'sticker':
      return <ChatImage message={message} media={media} src={src} />
    case 'video':
      return (
        <figure className="mb-1">
          {/* biome-ignore lint/a11y/useMediaCaption: WhatsApp videos carry no caption tracks to offer. */}
          <video
            src={src}
            controls
            preload="metadata"
            playsInline
            className={cx(MEDIA_WIDTH, 'block rounded-lg bg-black')}
            style={{ aspectRatio: aspectRatio(media, 16 / 9) }}
          />
          <figcaption className="mt-1 text-xs text-muted">{mediaSummary(label, media)}</figcaption>
        </figure>
      )
    case 'audio':
      return (
        <figure className="mb-1 w-64 max-w-full">
          <figcaption className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted">
            <MicIcon className="size-4" />
            {mediaSummary(label, media)}
          </figcaption>
          {/* biome-ignore lint/a11y/useMediaCaption: WhatsApp audio carries no caption tracks to offer. */}
          <audio src={src} controls preload="none" className="w-full" />
        </figure>
      )
  }
}

const MEDIA_WIDTH = 'w-64 max-w-full sm:w-72'

/** Types that have a file; without metadata (archived before it was recorded) they are just unavailable. */
const MEDIA_TYPES: ReadonlySet<Message['type']> = new Set([
  'image',
  'sticker',
  'video',
  'audio',
  'document',
])

/** Width/height ratio from the declared size, clamped so panoramas and tall shots stay usable. */
function aspectRatio(media: Media, fallback: number) {
  const ratio = media.width && media.height ? media.width / media.height : fallback
  return String(Math.min(2.5, Math.max(0.5, ratio)))
}

const KIND_ICONS: Partial<Record<Message['type'], typeof FileIcon>> = {
  image: ImageIcon,
  sticker: ImageIcon,
  video: VideoIcon,
  audio: MicIcon,
  location: PinIcon,
  event: CalendarIcon,
}

/** Stands in for a file that is not (yet) in the archive, sized like the real thing. */
function MediaPlaceholder({
  kind,
  label,
  media,
}: {
  kind: Message['type']
  label: string
  media?: Media
}) {
  const visual = kind === 'image' || kind === 'video' || kind === 'sticker'
  const thumbnail = visual ? (media?.thumbnail ?? null) : null
  return (
    <div
      className={cx(
        'relative mb-1 flex items-center gap-2 overflow-hidden rounded-lg bg-raised px-3 text-xs text-muted',
        kind === 'sticker'
          ? 'size-32 flex-col justify-center text-center'
          : visual
            ? cx(MEDIA_WIDTH, 'flex-col justify-center text-center')
            : 'py-2',
      )}
      style={
        visual && kind !== 'sticker'
          ? { aspectRatio: media ? aspectRatio(media, 4 / 3) : '4 / 3' }
          : undefined
      }
    >
      {thumbnail !== null && <ThumbnailBackdrop thumbnail={thumbnail} />}
      <MediaIcon kind={kind} className="relative size-6 shrink-0" />
      <span
        className={cx(
          'relative',
          thumbnail !== null && 'rounded-full bg-surface/90 px-2.5 py-1 text-ink',
        )}
      >
        {label}
      </span>
    </div>
  )
}

function ChatImage({ message, media, src }: { message: Message; media: Media; src: string }) {
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const alt = message.text ? `Photo: ${message.text}` : `Photo from ${senderLabel(message)}`
  if (failed)
    return <MediaPlaceholder kind="image" label="Photo couldn’t be loaded" media={media} />
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cx(MEDIA_WIDTH, 'mb-1 block overflow-hidden rounded-lg bg-raised')}
        style={{ aspectRatio: aspectRatio(media, 4 / 3) }}
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title={message.text ?? 'Photo'} wide>
        <img
          src={src}
          alt={alt}
          className="mx-auto max-h-[75vh] w-auto rounded-lg object-contain"
        />
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 inline-block text-sm text-accent underline underline-offset-2"
        >
          Open full size in a new tab
        </a>
      </Dialog>
    </>
  )
}

/** Files the browser should not render: name, type, size and a download, never a preview. */
function DocumentCard({ message, media }: { message: Message; media: Media }) {
  const name = media.fileName ?? typeLabel(media.kind, media.voiceNote === true)
  const facts = [
    fileTypeLabel(media.fileName, media.mime),
    media.size === null ? null : formatBytes(media.size),
  ]
  return (
    <div className="mb-1 flex w-64 max-w-full items-center gap-3 rounded-lg bg-raised p-2.5 sm:w-72">
      <FileIcon className="size-8 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={name}>
          {name}
        </p>
        <p className="text-xs text-muted">
          {[...facts, media.availability === 'stored' ? null : 'not available']
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
      {media.availability === 'stored' && (
        <a
          href={mediaUrl(message.chatId, message.messageId)}
          download={media.fileName ?? ''}
          aria-label={`Download ${name}`}
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-accent hover:bg-surface"
        >
          <DownloadIcon className="size-5" />
        </a>
      )}
    </div>
  )
}

function Poll({ poll }: { poll: DetailsOf<'poll'> }) {
  const voters = new Set(poll.options.flatMap((option) => option.voters.map((v) => v.voterId)))
  const mine = (option: (typeof poll.options)[number]) =>
    option.voters.some((voter) => voter.voterId === 'me')
  const most = Math.max(1, ...poll.options.map((option) => option.voters.length))
  return (
    <div className="w-64 max-w-full sm:w-72">
      <p className="text-[0.9375rem] font-semibold break-words">{poll.question}</p>
      <p className="mb-2 text-xs text-muted">
        {poll.multipleAnswers ? 'Poll · select one or more' : 'Poll · select one'}
      </p>
      <ul className="space-y-2">
        {poll.options.map((option) => (
          <li key={option.name} className="text-sm">
            <span className="flex items-baseline justify-between gap-2">
              <span className="break-words">
                {option.name}
                {mine(option) && <span className="sr-only"> (your vote)</span>}
              </span>
              <span
                className={cx(
                  'shrink-0 text-xs',
                  mine(option) ? 'font-semibold text-accent' : 'text-muted',
                )}
              >
                {option.voters.length}
              </span>
            </span>
            <span
              aria-hidden="true"
              className="mt-1 block h-1.5 overflow-hidden rounded-full bg-raised"
            >
              <span
                className="block h-full rounded-full bg-accent"
                style={{ width: `${(option.voters.length / most) * 100}%` }}
              />
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted">
        {voters.size === 0 ? 'No votes recorded' : plural(voters.size, 'voter', 'voters')}
      </p>
    </div>
  )
}

function Location({ location }: { location: DetailsOf<'location'> }) {
  const title = location.name ?? (location.live ? 'Live location' : 'Location')
  return (
    <CardRow icon={<PinIcon className="size-6" />}>
      <p className="text-sm font-medium break-words">{title}</p>
      {location.address && <p className="text-xs break-words text-muted">{location.address}</p>}
      {location.live && location.name !== null && (
        <p className="text-xs text-muted">Live location</p>
      )}
      <a
        href={mapUrl(location.latitude, location.longitude)}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-1 inline-block text-sm text-accent underline underline-offset-2"
      >
        Open in maps
      </a>
    </CardRow>
  )
}

function Contacts({ contacts }: { contacts: DetailsOf<'contacts'> }) {
  return (
    <ul className="w-64 max-w-full space-y-2 sm:w-72">
      {contacts.cards.map((card, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: cards are immutable message content.
        <li key={index} className="rounded-lg bg-raised p-2.5">
          <p className="text-sm font-medium break-words">{card.name ?? 'Unnamed contact'}</p>
          {card.phones.length === 0 ? (
            <p className="text-xs text-muted">No phone number</p>
          ) : (
            card.phones.map((phone) => (
              <a
                key={phone}
                href={`tel:${phone.replace(/[^\d+]/g, '')}`}
                className="block text-sm text-accent underline-offset-2 hover:underline"
              >
                {phone}
              </a>
            ))
          )}
        </li>
      ))}
    </ul>
  )
}

function Event({ event }: { event: DetailsOf<'event'> }) {
  return (
    <CardRow icon={<CalendarIcon className="size-6" />}>
      <p className={cx('text-sm font-medium break-words', event.canceled && 'line-through')}>
        {event.name}
      </p>
      {event.canceled && <p className="text-xs font-medium text-danger">Canceled</p>}
      {event.startsAt !== null && (
        <p className="text-xs text-muted">{formatDateTime(event.startsAt)}</p>
      )}
      {event.place && <p className="text-xs break-words text-muted">{event.place}</p>}
    </CardRow>
  )
}

function CardRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-1 flex w-64 max-w-full gap-3 rounded-lg bg-raised p-2.5 sm:w-72">
      <span className="shrink-0 text-muted">{icon}</span>
      <div className="min-w-0">{children}</div>
    </div>
  )
}

type Reaction = Message['reactions'][number]

const reactorLabel = ({ reactorId, reactorName }: Reaction) =>
  reactorId === 'me' ? 'You' : (reactorName ?? 'Unknown contact')

/** Chips per emoji; activating the row lists who reacted, for touch and keyboard alike. */
function Reactions({ reactions, fromMe }: { reactions: Message['reactions']; fromMe: boolean }) {
  const popoverId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  // Most used emoji first, chips and list alike; in the list you come first, numbers last.
  const emojis = reactions.map((reaction) => reaction.emoji)
  const count = (emoji: string) => emojis.filter((other) => other === emoji).length
  const order = [...new Set(emojis)].sort((a, b) => count(b) - count(a))
  const rows = reactions
    .map((reaction) => {
      const name = reactorLabel(reaction)
      return {
        id: reaction.reactorId,
        emoji: reaction.emoji,
        name,
        // Tells apart two people with the same name; pointless when the name already is the number.
        phone: reaction.reactorPhone === name ? null : reaction.reactorPhone,
        me: reaction.reactorId === 'me',
      }
    })
    .sort(
      (a, b) =>
        Number(b.me) - Number(a.me) ||
        order.indexOf(a.emoji) - order.indexOf(b.emoji) ||
        Number(a.name.startsWith('+')) - Number(b.name.startsWith('+')) ||
        a.name.localeCompare(b.name),
    )
  const groups = order.map((emoji) => ({
    emoji,
    names: rows.filter((row) => row.emoji === emoji).map((row) => row.name),
  }))

  // The list lives in the top layer; pin it to the row, on the side with more room.
  const place = (event: ToggleEvent<HTMLDivElement>) => {
    const trigger = triggerRef.current
    if (event.newState !== 'open' || !trigger) return
    const rect = trigger.getBoundingClientRect()
    const style = event.currentTarget.style
    const below = rect.bottom + 6 <= window.innerHeight - rect.top
    style.top = below ? `${rect.bottom + 6}px` : ''
    style.bottom = below ? '' : `${window.innerHeight - rect.top + 6}px`
    style.left = fromMe ? '' : `${Math.max(8, rect.left)}px`
    style.right = fromMe ? `${Math.max(8, window.innerWidth - rect.right)}px` : ''
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={popoverId}
        aria-label={`Reactions: ${groups.map(({ emoji, names }) => `${emoji} ${names.length}`).join(', ')}. Show who reacted`}
        className="group -mt-1 mx-2 flex flex-wrap gap-1 rounded-full"
      >
        {groups.map(({ emoji, names }) => (
          <span
            key={emoji}
            title={`${emoji} ${names.join(', ')}`}
            className="rounded-full border border-line bg-surface px-1.5 text-xs leading-5 shadow-xs group-hover:bg-raised"
          >
            {emoji}
            {names.length > 1 && <span className="ml-0.5 text-muted">{names.length}</span>}
          </span>
        ))}
      </button>
      <div
        id={popoverId}
        popover="auto"
        onBeforeToggle={place}
        className="fixed m-0 max-h-[50vh] w-72 max-w-[calc(100vw-1rem)] flex-col rounded-xl border border-line bg-surface p-1.5 text-ink shadow-lg [inset:auto] open:flex"
      >
        <p className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted">
          {plural(reactions.length, 'reaction', 'reactions')}
        </p>
        {/* Seven and a half rows: a row cut in half shows there are more to scroll to. */}
        <ul className="max-h-[16.875rem] min-h-0 overflow-y-auto overscroll-contain">
          {rows.map((row) => (
            <li key={row.id} className="flex min-h-9 items-center gap-3 px-2.5 text-sm">
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className={cx('truncate', row.me && 'font-medium')}>{row.name}</span>
                {row.phone && <span className="shrink-0 text-xs text-muted">{row.phone}</span>}
              </span>
              <span className="shrink-0 text-base">{row.emoji}</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}
