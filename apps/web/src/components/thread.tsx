import { isGroupChatId } from '@bridge/shared/platform'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useSearch } from 'wouter'
import { errorMessage, errorStatus, type Message, useChats, useThread, useThreadTail } from '../api'
import { chatTitle, formatDayLabel, groupByDay } from '../lib/format'
import { PLATFORM } from '../platform'
import { chatPath } from '../routes'
import { useNow } from '../use-now'
import { useOnVisible } from '../use-on-visible'
import { MessageItem } from './message'
import { Avatar, BackIcon, Button, DownIcon, Spinner } from './ui'

const NEAR_BOTTOM_PX = 64

export function Thread({ chatId }: { chatId: string }) {
  const focusId = new URLSearchParams(useSearch()).get('m')
  const { data: chats } = useChats()
  const summary = chats?.pages.flatMap((page) => page.chats).find((chat) => chat.chatId === chatId)
  const [fallback, setFallback] = useState<Message | null>(null)

  // A deep link can open a chat that is not among the loaded list pages.
  const isGroup = summary?.isGroup ?? isGroupChatId(PLATFORM, chatId)
  const incoming = fallback && !fallback.fromMe ? fallback : null
  const info = summary ?? {
    name: fallback?.chatName ?? null,
    phone: isGroup ? null : (incoming?.senderPhone ?? null),
    isGroup,
  }
  const title = chatTitle(info)
  const subtitle = info.isGroup ? 'Group' : info.name !== null ? info.phone : null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <title>{`${title} · ${PLATFORM.appName}`}</title>
      <header className="flex items-center gap-2 border-b border-line bg-surface px-2 py-2 md:px-4">
        <Link
          href="/"
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-raised md:hidden"
        >
          <BackIcon className="size-5" />
          <span className="sr-only">Back to chats</span>
        </Link>
        <Avatar name={info.name} isGroup={info.isGroup} size="sm" />
        <div className="min-w-0">
          <h1 className="truncate font-semibold">{title}</h1>
          {subtitle && <p className="truncate text-xs text-muted">{subtitle}</p>}
        </div>
      </header>
      <ThreadMessages
        key={focusId ?? ''}
        chatId={chatId}
        focusId={focusId}
        isGroup={info.isGroup}
        onFirstMessage={setFallback}
      />
    </div>
  )
}

function ThreadMessages({
  chatId,
  focusId,
  isGroup,
  onFirstMessage,
}: {
  chatId: string
  focusId: string | null
  isGroup: boolean
  onFirstMessage: (message: Message) => void
}) {
  const [, navigate] = useLocation()
  const now = useNow()
  const thread = useThread(chatId, focusId)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [highlightId, setHighlightId] = useState(focusId)
  const atBottomRef = useRef(focusId === null)
  const [atBottom, setAtBottom] = useState(focusId === null)

  const pages = thread.data?.pages
  const messages = useMemo(() => pages?.flatMap((page) => page.messages) ?? [], [pages])
  const byId = useMemo(() => new Map(messages.map((m) => [m.messageId, m])), [messages])
  const days = useMemo(() => groupByDay(messages), [messages])
  const reachedNewest = pages !== undefined && pages.at(-1)?.newerCursor === null

  useThreadTail(chatId, focusId, reachedNewest && atBottom)

  const measure = () => {
    const el = scrollRef.current
    if (!el) return
    const next = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
    atBottomRef.current = next
    setAtBottom(next)
  }

  const version = pages?.length ?? 0
  const top = useOnVisible(
    () => {
      if (!thread.isFetchingPreviousPage) thread.fetchPreviousPage()
    },
    { enabled: thread.hasPreviousPage, version, root: scrollRef },
  )
  const bottom = useOnVisible(
    () => {
      if (!thread.isFetchingNextPage) thread.fetchNextPage()
    },
    { enabled: thread.hasNextPage, version, root: scrollRef },
  )

  // Keep the reader's place as pages load: land on the focused message (or
  // the bottom) first, stick to the bottom as messages arrive, and hold
  // position when older messages are prepended above.
  const firstId = messages[0]?.messageId
  const lastId = messages.at(-1)?.messageId
  const snapshot = useRef<{ firstId: string; lastId: string | undefined; height: number } | null>(
    null,
  )
  useLayoutEffect(() => {
    const el = scrollRef.current
    const first = messages[0]
    if (!el || !first || firstId === undefined) return
    const previous = snapshot.current
    if (!previous) {
      onFirstMessage(first)
      const target =
        focusId !== null && el.querySelector(`[data-message-id="${CSS.escape(focusId)}"]`)
      if (target) target.scrollIntoView({ block: 'center' })
      else el.scrollTop = el.scrollHeight
    } else if (lastId !== previous.lastId && atBottomRef.current) {
      el.scrollTop = el.scrollHeight
    } else if (firstId !== previous.firstId) {
      el.scrollTop += el.scrollHeight - previous.height
    }
    snapshot.current = { firstId, lastId, height: el.scrollHeight }
    measure()
  })

  const showQuoted = (messageId: string) => {
    const el = scrollRef.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
      setHighlightId(messageId)
    } else {
      navigate(chatPath(chatId, messageId))
    }
  }

  const jumpToLatest = () => {
    const el = scrollRef.current
    if (thread.hasNextPage || focusId !== null) navigate(chatPath(chatId))
    else
      el?.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }

  if (thread.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center bg-thread text-muted">
        <Spinner label="Loading messages…" />
      </div>
    )
  }
  if (thread.isError && !thread.data) {
    const missing = errorStatus(thread.error) === 404
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-thread p-6 text-center">
        <p role="alert">
          {missing
            ? 'That message isn’t in this chat’s archive anymore.'
            : errorMessage(thread.error)}
        </p>
        {missing ? (
          <Link
            href={chatPath(chatId)}
            className="font-medium text-accent underline-offset-2 hover:underline"
          >
            Show the latest messages
          </Link>
        ) : (
          <Button onClick={() => thread.refetch()}>Try again</Button>
        )}
      </div>
    )
  }

  return (
    <div className="relative min-h-0 flex-1 bg-thread">
      <div
        ref={scrollRef}
        onScroll={measure}
        className="h-full overflow-y-auto overscroll-contain pb-4"
      >
        {/* Constant height whether loading or not, so prepending never jumps. */}
        <div ref={top} className="flex h-12 items-center justify-center text-xs text-muted">
          {thread.hasPreviousPage ? (
            thread.isFetchingPreviousPage && <Spinner label="Loading earlier messages…" />
          ) : (
            <span>Start of the archived conversation</span>
          )}
          {thread.isFetchPreviousPageError && (
            <Button variant="ghost" onClick={() => thread.fetchPreviousPage()}>
              Couldn’t load earlier messages. Try again
            </Button>
          )}
        </div>
        {days.map((day) => (
          <section key={day.key} aria-label={formatDayLabel(day.date, now)}>
            <h2 className="sticky top-2 z-10 my-3 flex justify-center">
              <span className="rounded-full bg-surface px-3 py-1 text-xs font-medium text-muted shadow-xs">
                {formatDayLabel(day.date, now)}
              </span>
            </h2>
            <ol>
              {day.items.map((message, index) => {
                const previous = day.items[index - 1]
                const showSender =
                  isGroup &&
                  !message.fromMe &&
                  (!previous || previous.fromMe || previous.senderId !== message.senderId)
                const quoted =
                  message.quotedMessageId === null
                    ? undefined
                    : (byId.get(message.quotedMessageId) ?? null)
                return (
                  <MessageItem
                    key={message.messageId}
                    message={message}
                    showSender={showSender}
                    quoted={quoted}
                    highlighted={message.messageId === highlightId}
                    onQuoteClick={showQuoted}
                  />
                )
              })}
            </ol>
          </section>
        ))}
        {thread.hasNextPage && (
          <div ref={bottom} className="flex h-12 items-center justify-center text-xs text-muted">
            {thread.isFetchingNextPage && <Spinner label="Loading newer messages…" />}
          </div>
        )}
      </div>
      {(!atBottom || thread.hasNextPage) && (
        <button
          type="button"
          onClick={jumpToLatest}
          aria-label="Jump to the latest messages"
          className="absolute right-4 bottom-4 inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-2 text-sm font-medium shadow-md hover:bg-raised"
        >
          <DownIcon className="size-4" />
          Latest
        </button>
      )}
    </div>
  )
}

const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
