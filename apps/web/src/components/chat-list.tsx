import { Link, useRoute } from 'wouter'
import { type ChatSummary, errorMessage, useChats } from '../api'
import { chatTitle, formatListTimestamp, messagePreview } from '../lib/format'
import { chatPath, decodeParam } from '../routes'
import { useNow } from '../use-now'
import { useOnVisible } from '../use-on-visible'
import { Avatar, Button, cx, Spinner } from './ui'

export function ChatList() {
  const chats = useChats()
  const [, params] = useRoute('/chat/:chatId')
  const activeId = params ? decodeParam(params.chatId) : null
  const now = useNow()
  const sentinel = useOnVisible(
    () => {
      if (!chats.isFetchingNextPage) chats.fetchNextPage()
    },
    { enabled: chats.hasNextPage, version: chats.data?.pages.length ?? 0 },
  )

  if (chats.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center text-muted">
        <Spinner label="Loading chats…" />
      </div>
    )
  }
  // A failed "load more" also reports isError, but keeps the pages already loaded.
  if (chats.isError && !chats.data) {
    return (
      <div className="flex-1 p-4 text-sm">
        <p role="alert">{errorMessage(chats.error)}</p>
        <Button className="mt-3" onClick={() => chats.refetch()}>
          Try again
        </Button>
      </div>
    )
  }

  const list = chats.data.pages.flatMap((page) => page.chats)
  if (list.length === 0) {
    return (
      <div className="flex-1 p-6 text-center text-sm text-muted">
        <p className="font-medium text-ink">No chats yet</p>
        <p className="mt-1">
          Chats appear here as they’re imported. The first import after linking can take a while.
        </p>
      </div>
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <ul>
        {list.map((chat) => (
          <li key={chat.chatId}>
            <ChatRow chat={chat} active={chat.chatId === activeId} now={now} />
          </li>
        ))}
      </ul>
      <div ref={sentinel} className="flex h-12 items-center justify-center text-muted">
        {chats.isFetchingNextPage && <Spinner label="Loading more chats…" />}
        {chats.isFetchNextPageError && (
          <Button variant="ghost" onClick={() => chats.fetchNextPage()}>
            Couldn’t load more. Try again
          </Button>
        )}
      </div>
    </div>
  )
}

function ChatRow({ chat, active, now }: { chat: ChatSummary; active: boolean; now: Date }) {
  const title = chatTitle(chat)
  return (
    <Link
      href={chatPath(chat.chatId)}
      aria-current={active ? 'page' : undefined}
      className={cx(
        'relative flex items-center gap-3 px-4 py-3.5 focus-visible:-outline-offset-2',
        // The divider sits on the row's bottom edge (where a highlight ends), inset to the text column.
        'after:absolute after:right-0 after:bottom-0 after:left-[4.5rem] after:h-px after:bg-line',
        'beside-highlight:after:hidden [li:last-child_&]:after:hidden',
        active ? 'bg-accent-soft' : 'hover:bg-raised',
      )}
    >
      <Avatar name={chat.name} isGroup={chat.isGroup} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <span className="truncate font-medium">{title}</span>
          <time
            dateTime={new Date(chat.lastMessage.sentAt * 1000).toISOString()}
            className="shrink-0 text-xs text-muted"
          >
            {formatListTimestamp(chat.lastMessage.sentAt, now)}
          </time>
        </span>
        <span className="mt-0.5 block truncate text-sm text-muted">
          {messagePreview(chat.lastMessage)}
        </span>
      </span>
    </Link>
  )
}
