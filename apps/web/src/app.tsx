import { Link, Route, Switch, useLocation } from 'wouter'
import { errorMessage, type Me, SIGN_OUT_URL, useChats, useMe } from './api'
import { AccountMenu } from './components/account-menu'
import { ChatList } from './components/chat-list'
import { ConnectPanel, ConnectView } from './components/connect'
import { LinkNotice } from './components/link-notice'
import { SearchView } from './components/search'
import { Thread } from './components/thread'
import { Button, cx, SearchIcon, Spinner } from './components/ui'
import { PLATFORM, PLATFORM_COPY } from './platform'
import { decodeParam } from './routes'

export function App() {
  const me = useMe()
  const chats = useChats()

  if (me.isPending || (me.isSuccess && chats.isPending)) {
    return (
      <div className="flex h-dvh items-center justify-center text-muted">
        <Spinner label="Loading your archive…" />
      </div>
    )
  }
  // Background refetch failures keep the last good data; only a failed first load is fatal.
  if (me.isError && !me.data) {
    return (
      <main className="flex h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <h1 className="text-lg font-semibold">Can’t open your archive</h1>
        <p role="alert" className="max-w-sm text-muted">
          {errorMessage(me.error)}
        </p>
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => me.refetch()}>
            Try again
          </Button>
          <a
            href={SIGN_OUT_URL}
            className="inline-flex min-h-10 items-center px-4 text-sm font-medium text-accent"
          >
            Sign out
          </a>
        </div>
      </main>
    )
  }

  if (!me.data) return null
  const { link } = me.data
  const archiveEmpty = chats.data?.pages[0]?.chats.length === 0
  const notLinked =
    link.status === 'unlinked' ||
    link.status === 'pairing' ||
    (link.status === 'collector_offline' && !link.linked)
  if (archiveEmpty && notLinked) {
    return <Onboarding me={me.data} />
  }
  return <Shell me={me.data} />
}

const MAIN_ROUTES = /^\/(chat\/|search$|connect$)/

function Shell({ me }: { me: Me }) {
  const [location] = useLocation()
  // Phones show one pane at a time: the chat list, or whatever is open.
  const showingMain = MAIN_ROUTES.test(location)
  return (
    <div className="flex h-dvh overflow-hidden">
      <div
        className={cx(
          'min-h-0 w-full flex-col bg-surface md:flex md:w-[22rem] md:shrink-0 md:border-r md:border-line',
          showingMain ? 'hidden' : 'flex',
        )}
      >
        <header className="px-4 pt-4 pb-3">
          <h1 className="text-xl font-semibold">{PLATFORM.name} Chats</h1>
          <Link
            href="/search"
            className="mt-3 flex h-10 items-center gap-2 rounded-lg bg-raised px-3 text-sm text-muted hover:text-ink"
          >
            <SearchIcon className="size-4" />
            Search chats and messages
          </Link>
        </header>
        <LinkNotice link={me.link} />
        <nav aria-label="Chats" className="flex min-h-0 flex-1 flex-col">
          <ChatList />
        </nav>
        <AccountMenu me={me} />
      </div>
      <main
        className={cx('min-h-0 min-w-0 flex-1 flex-col', showingMain ? 'flex' : 'hidden md:flex')}
      >
        <Switch>
          <Route path="/chat/:chatId">
            {(params) => <Thread key={params.chatId} chatId={decodeParam(params.chatId)} />}
          </Route>
          <Route path="/search">
            <SearchView />
          </Route>
          <Route path="/connect">
            <ConnectView link={me.link} />
          </Route>
          <Route>
            <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-raised p-8 text-center text-muted">
              <title>{PLATFORM.appName}</title>
              <p className="font-medium text-ink">Choose a chat to read it</p>
              <p className="max-w-sm text-sm">
                Nothing you do here sends messages or marks them as read.
              </p>
            </div>
          </Route>
        </Switch>
      </main>
    </div>
  )
}

/** First run: nothing archived and nothing linked yet. */
function Onboarding({ me }: { me: Me }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <title>{`Connect ${PLATFORM.name} · ${PLATFORM.appName}`}</title>
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line bg-surface px-4 py-3">
        <span className="font-semibold">{PLATFORM.appName}</span>
        <span className="flex min-w-0 items-center gap-3 text-sm">
          <span className="truncate text-muted">
            Signed in as <span className="font-medium text-ink">{me.email}</span>
          </span>
          <a href={SIGN_OUT_URL} className="shrink-0 font-medium text-accent hover:underline">
            Sign out
          </a>
        </span>
      </header>
      <main className="flex flex-1 justify-center px-4 py-10 sm:items-center">
        <div className="w-full max-w-xl">
          <h1 className="text-2xl font-semibold">Connect your {PLATFORM.name}</h1>
          <p className="mt-3 text-muted">
            Link your {PLATFORM.name} account to keep a private archive of your chats that only you
            can see. You can browse and search it here, and let an AI assistant read it too.
          </p>
          <p className="mt-2 mb-6 text-muted">
            It {PLATFORM_COPY.linksAs} and never marks chats as read. It sends nothing unless you
            let an AI assistant send for you. After linking, your available history is imported,
            which can take a while.
          </p>
          <ConnectPanel link={me.link} />
        </div>
      </main>
    </div>
  )
}
