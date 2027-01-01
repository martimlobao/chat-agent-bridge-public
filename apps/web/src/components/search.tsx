import { withMentionNames } from '@bridge/shared/mentions'
import { isGroupChatId } from '@bridge/shared/platform'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { Link, useLocation, useSearch } from 'wouter'
import { type ChatSummary, errorMessage, type Message, useChats, useSearchResults } from '../api'
import {
  chatTitle,
  formatDateTime,
  messagePreview,
  plural,
  senderLabel,
  TYPE_LABELS,
} from '../lib/format'
import { PLATFORM } from '../platform'
import { chatPath, searchPath } from '../routes'
import { Avatar, BackIcon, SearchIcon, Spinner } from './ui'

const MIN_QUERY = 2
const DEBOUNCE_MS = 250
// The API returns at most this many; it does not say whether there were more.
const MESSAGE_LIMIT = 50
const SNIPPET_CONTEXT = 60

export function SearchView() {
  const q = new URLSearchParams(useSearch()).get('q') ?? ''
  const [, navigate] = useLocation()
  const [input, setInput] = useState(q)
  const inputId = useId()

  // The URL is the source of truth for results; typing updates it in place.
  useEffect(() => {
    if (input === q) return
    const timer = setTimeout(() => navigate(searchPath(input), { replace: true }), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [input, q, navigate])

  const query = q.trim()
  const results = useSearchResults(query)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <title>
        {query ? `“${query}” · Search · ${PLATFORM.appName}` : `Search · ${PLATFORM.appName}`}
      </title>
      <header className="flex items-center gap-2 border-b border-line bg-surface px-2 py-2 md:px-4">
        <Link
          href="/"
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-raised md:hidden"
        >
          <BackIcon className="size-5" />
          <span className="sr-only">Back to chats</span>
        </Link>
        <h1 className="sr-only">Search</h1>
        <search className="relative flex-1">
          <label htmlFor={inputId} className="sr-only">
            Search chats and messages
          </label>
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
          <input
            id={inputId}
            type="search"
            // biome-ignore lint/a11y/noAutofocus: arriving here is an explicit request to search.
            autoFocus
            maxLength={200}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="Search chats and messages"
            className="h-10 w-full rounded-lg bg-raised pr-3 pl-9 text-base md:text-sm"
          />
        </search>
      </header>
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        aria-live="polite"
        aria-busy={results.isFetching}
      >
        <Results query={query} results={results} />
      </div>
    </div>
  )
}

function Results({
  query,
  results,
}: {
  query: string
  results: ReturnType<typeof useSearchResults>
}) {
  if (query.length < MIN_QUERY) {
    return (
      <Empty>
        {query.length === 0
          ? 'Search by contact, group name, phone number or message text.'
          : 'Type at least 2 characters to search.'}
      </Empty>
    )
  }
  if (results.isPending) {
    return (
      <Empty>
        <Spinner label="Searching…" />
      </Empty>
    )
  }
  if (results.isError) return <Empty>{errorMessage(results.error)}</Empty>

  const { chats, messages } = results.data
  if (chats.length === 0 && messages.length === 0) {
    return <Empty>No chats or messages match “{query}”.</Empty>
  }
  return (
    <div className="mx-auto max-w-3xl pb-6">
      {chats.length > 0 && (
        <section aria-labelledby="chat-results" className="pt-4">
          <h2
            id="chat-results"
            className="px-4 pb-2 text-xs font-semibold tracking-wide text-muted uppercase md:px-6"
          >
            {plural(chats.length, 'chat', 'chats')}
          </h2>
          <ul>
            {chats.map((chat) => (
              <li key={chat.chatId}>
                <ChatResult chat={chat} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {messages.length > 0 && (
        <section aria-labelledby="message-results" className="pt-4">
          <h2
            id="message-results"
            className="px-4 pb-2 text-xs font-semibold tracking-wide text-muted uppercase md:px-6"
          >
            {plural(messages.length, 'message', 'messages')}
            {messages.length >= MESSAGE_LIMIT && ' · most recent shown'}
          </h2>
          <ul className="divide-y divide-line">
            {messages.map((message) => (
              <li key={`${message.chatId}/${message.messageId}`}>
                <MessageResult message={message} query={query} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

const Empty = ({ children }: { children: ReactNode }) => (
  <div className="p-8 text-center text-sm text-muted">{children}</div>
)

function ChatResult({ chat }: { chat: ChatSummary }) {
  const title = chatTitle(chat)
  return (
    <Link
      href={chatPath(chat.chatId)}
      className="flex items-center gap-3 px-4 py-2 hover:bg-raised md:px-6"
    >
      <Avatar name={chat.name} isGroup={chat.isGroup} />
      <span className="min-w-0">
        <span className="block truncate font-medium">{title}</span>
        <span className="block truncate text-sm text-muted">
          {chat.name && chat.phone ? chat.phone : messagePreview(chat.lastMessage)}
        </span>
      </span>
    </Link>
  )
}

/** Message rows carry the chat's contact name but not its phone; the chat list may know more. */
function useMessageChatTitle(message: Message) {
  const { data } = useChats()
  const chat = data?.pages.flatMap((page) => page.chats).find((c) => c.chatId === message.chatId)
  if (chat) return chatTitle(chat)
  const isGroup = isGroupChatId(PLATFORM, message.chatId)
  const phone = !isGroup && message.senderId === message.chatId ? message.senderPhone : null
  return chatTitle({ name: message.chatName, phone, isGroup })
}

function MessageResult({ message, query }: { message: Message; query: string }) {
  const chat = useMessageChatTitle(message)
  const sender = senderLabel(message)
  const showSender = sender !== chat
  return (
    <Link
      href={chatPath(message.chatId, message.messageId)}
      className="block px-4 py-3 hover:bg-raised md:px-6"
    >
      <span className="flex items-baseline justify-between gap-3">
        <span className="truncate font-medium">{chat}</span>
        <time
          dateTime={new Date(message.sentAt * 1000).toISOString()}
          className="shrink-0 text-xs text-muted"
        >
          {formatDateTime(message.sentAt)}
        </time>
      </span>
      <span className="mt-0.5 line-clamp-3 text-sm text-muted">
        {showSender && <span className="font-medium text-ink">{sender}: </span>}
        <Highlighted text={snippet(resultText(message), query)} query={query} />
      </span>
    </Link>
  )
}

function resultText({ type, text, mentions }: Message) {
  const body = text === null ? '' : withMentionNames(text, mentions)
  return type === 'text' ? body : `${TYPE_LABELS[type]}: ${body}`
}

/** A window of the text around the first match, so long messages show why they matched. */
function snippet(text: string, query: string) {
  const flat = text.replace(/\s+/g, ' ').trim()
  const index = flat.toLowerCase().indexOf(query.toLowerCase())
  if (index <= SNIPPET_CONTEXT) return flat
  return `…${flat.slice(index - SNIPPET_CONTEXT / 2)}`
}

function Highlighted({ text, query }: { text: string; query: string }) {
  const index = text.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return text
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded-sm bg-highlight px-0.5 text-ink">
        {text.slice(index, index + query.length)}
      </mark>
      {text.slice(index + query.length)}
    </>
  )
}
