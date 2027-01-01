import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, type ToggleEvent, useId, useRef, useState } from 'react'
import { useLocation } from 'wouter'
import {
  deleteArchive,
  disconnect,
  errorMessage,
  MCP_URL,
  type Me,
  SIGN_OUT_URL,
  setLinkStatus,
  setSendEnabled,
  setSendEnabledCache,
} from '../api'
import { PLATFORM, PLATFORM_COPY } from '../platform'
import { applyTheme, currentTheme, THEMES, type Theme } from '../theme'
import { Button, cx, Dialog, MoreIcon, Spinner } from './ui'

type Panel = 'agent' | 'send' | 'disconnect' | 'delete' | null

const MENU_ITEM =
  'flex min-h-10 w-full items-center rounded-md px-3 text-left text-sm hover:bg-raised focus-visible:outline-offset-0'

/** Signed-in identity plus every account action, in one place. */
export function AccountMenu({ me }: { me: Me }) {
  const menuId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [panel, setPanel] = useState<Panel>(null)
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  // Turning sending off needs no confirmation; it takes effect at once.
  const sendOff = useMutation({
    mutationFn: () => setSendEnabled(false),
    onSuccess: (result) => setSendEnabledCache(queryClient, result.sendEnabled),
  })
  const linked =
    me.link.status === 'collector_offline' ? me.link.linked : me.link.status !== 'unlinked'

  // The menu lives in the top layer; pin it above the trigger as it opens.
  const place = (event: ToggleEvent<HTMLDivElement>) => {
    const trigger = triggerRef.current
    if (event.newState !== 'open' || !trigger) return
    const rect = trigger.getBoundingClientRect()
    const menu = event.currentTarget
    menu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`
    menu.style.bottom = `${window.innerHeight - rect.top + 6}px`
  }

  const open = (next: Panel) => {
    menuRef.current?.hidePopover()
    setPanel(next)
  }

  return (
    <footer className="flex items-center gap-3 border-t border-line px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted">Signed in as</p>
        <p className="truncate text-sm font-medium" title={me.email}>
          {me.email}
        </p>
      </div>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        aria-label="Account and settings"
        className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-raised hover:text-ink"
      >
        <MoreIcon className="size-5" />
      </button>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        onBeforeToggle={place}
        className="fixed m-0 w-72 rounded-xl border border-line bg-surface p-1.5 text-ink shadow-lg [inset:auto]"
      >
        <button type="button" className={MENU_ITEM} onClick={() => open('agent')}>
          Connect an AI agent
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={me.sendEnabled}
          disabled={sendOff.isPending}
          className={`${MENU_ITEM} justify-between gap-3`}
          onClick={() => (me.sendEnabled ? sendOff.mutate() : open('send'))}
        >
          Let AI agents send messages
          <span
            className={cx(
              'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
              me.sendEnabled ? 'bg-accent text-on-accent' : 'bg-raised text-muted',
            )}
          >
            {me.sendEnabled ? 'On' : 'Off'}
          </span>
        </button>
        <ErrorText error={sendOff.error} />
        {linked ? (
          <button type="button" className={MENU_ITEM} onClick={() => open('disconnect')}>
            Disconnect {PLATFORM.name}
          </button>
        ) : (
          <button
            type="button"
            className={MENU_ITEM}
            onClick={() => {
              menuRef.current?.hidePopover()
              navigate('/connect')
            }}
          >
            Connect {PLATFORM.name}
          </button>
        )}
        <button type="button" className={`${MENU_ITEM} text-danger`} onClick={() => open('delete')}>
          Delete archive…
        </button>
        <hr className="my-1.5 border-line" />
        <ThemeControl />
        <a href={SIGN_OUT_URL} className={MENU_ITEM}>
          Sign out
        </a>
      </div>

      <AgentDialog
        open={panel === 'agent'}
        onClose={() => setPanel(null)}
        sendEnabled={me.sendEnabled}
      />
      <SendDialog open={panel === 'send'} onClose={() => setPanel(null)} />
      <DisconnectDialog open={panel === 'disconnect'} onClose={() => setPanel(null)} />
      <DeleteDialog open={panel === 'delete'} onClose={() => setPanel(null)} email={me.email} />
    </footer>
  )
}

const THEME_LABELS: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' }

function ThemeControl() {
  const labelId = useId()
  const [theme, setTheme] = useState(currentTheme)
  return (
    <div className="flex min-h-10 items-center justify-between gap-3 px-3 text-sm">
      <span id={labelId}>Theme</span>
      <div role="radiogroup" aria-labelledby={labelId} className="flex rounded-lg bg-raised p-0.5">
        {THEMES.map((option) => (
          <label
            key={option}
            className="cursor-pointer rounded-md px-2 py-1 text-xs text-muted hover:text-ink has-checked:bg-surface has-checked:text-ink has-checked:shadow-sm has-focus-visible:outline-2 has-focus-visible:outline-accent"
          >
            <input
              type="radio"
              name={labelId}
              value={option}
              checked={theme === option}
              onChange={() => {
                applyTheme(option)
                setTheme(option)
              }}
              className="sr-only"
            />
            {THEME_LABELS[option]}
          </label>
        ))}
      </div>
    </div>
  )
}

const Actions = ({ children }: { children: ReactNode }) => (
  <div className="mt-6 flex flex-wrap justify-end gap-2">{children}</div>
)

const ErrorText = ({ error }: { error: unknown }) =>
  error ? (
    <p role="alert" className="mt-4 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
      {errorMessage(error)}
    </p>
  ) : null

function AgentDialog({
  open,
  onClose,
  sendEnabled,
}: {
  open: boolean
  onClose: () => void
  sendEnabled: boolean
}) {
  const [copied, setCopied] = useState(false)
  const urlRef = useRef<HTMLElement>(null)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(MCP_URL)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard access can be refused; select the URL to copy by hand.
      const url = urlRef.current
      if (url) window.getSelection()?.selectAllChildren(url)
    }
  }
  return (
    <Dialog open={open} onClose={onClose} title="Connect an AI agent">
      <p className="text-sm text-muted">
        Let an AI assistant search and read your archive. It never marks anything as read, and it
        only sees your own account.{' '}
        {sendEnabled
          ? 'It can also send messages as you, because you turned that on in this menu.'
          : 'It can’t send messages unless you turn that on in this menu.'}
      </p>
      <h3 className="mt-4 text-sm font-medium">MCP server URL</h3>
      <div className="mt-1 flex items-start gap-2">
        <code
          ref={urlRef}
          className="min-w-0 flex-1 rounded-lg border border-line bg-raised px-3 py-2 text-sm break-all select-all"
        >
          {MCP_URL}
        </code>
        <Button onClick={copy} aria-label="Copy MCP server URL">
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="sr-only" aria-live="polite">
        {copied ? 'Copied to clipboard' : ''}
      </p>
      <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm">
        <li>
          In your AI app, add a remote MCP server. Some apps call this a <em>custom connector</em>.
        </li>
        <li>Paste the URL above.</li>
        <li>When asked to sign in, use the same login you use for this page.</li>
      </ol>
      <Actions>
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </Actions>
    </Dialog>
  )
}

function SendDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationFn: () => setSendEnabled(true),
    onSuccess: (result) => {
      setSendEnabledCache(queryClient, result.sendEnabled)
      onClose()
    },
  })
  const close = () => {
    mutation.reset()
    onClose()
  }
  return (
    <Dialog open={open} onClose={close} title="Let AI agents send messages?">
      <ul className="list-disc space-y-2 pl-5 text-sm">
        <li>
          An AI assistant connected to this archive will be able to send {PLATFORM.name} messages as
          you, to any chat or phone number. It should check with you first, but that is up to the
          assistant.
        </li>
        <li>
          The messages it reads are written by other people, and could try to trick it into sending
          something.
        </li>
        {PLATFORM_COPY.sendRisk && <li>{PLATFORM_COPY.sendRisk}</li>}
      </ul>
      <p className="mt-3 text-sm text-muted">
        At most 20 messages an hour. You can turn this off at any time.
      </p>
      <ErrorText error={mutation.error} />
      <Actions>
        <Button onClick={close}>Cancel</Button>
        <Button variant="danger" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
          {mutation.isPending && <Spinner />}Turn on
        </Button>
      </Actions>
    </Dialog>
  )
}

function DisconnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationFn: disconnect,
    onSuccess: (result) => {
      setLinkStatus(queryClient, result.link)
      onClose()
    },
  })
  const close = () => {
    mutation.reset()
    onClose()
  }
  return (
    <Dialog open={open} onClose={close} title={`Disconnect ${PLATFORM.name}?`}>
      <p className="text-sm">
        This archive will stop collecting new messages and be removed from your{' '}
        {PLATFORM_COPY.devices}. Everything already archived stays here, and you can link again at
        any time.
      </p>
      <ErrorText error={mutation.error} />
      <Actions>
        <Button onClick={close}>Cancel</Button>
        <Button variant="danger" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
          {mutation.isPending && <Spinner />}Disconnect
        </Button>
      </Actions>
    </Dialog>
  )
}

function DeleteDialog({
  open,
  onClose,
  email,
}: {
  open: boolean
  onClose: () => void
  email: string
}) {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const [confirmation, setConfirmation] = useState('')
  const mutation = useMutation({
    mutationFn: deleteArchive,
    onSuccess: async () => {
      onClose()
      setConfirmation('')
      navigate('/', { replace: true })
      // Everything cached describes the archive that no longer exists.
      await queryClient.resetQueries()
    },
  })
  const close = () => {
    mutation.reset()
    setConfirmation('')
    onClose()
  }
  return (
    <Dialog open={open} onClose={close} title="Delete your archive?">
      <div className="space-y-3 text-sm">
        <p>
          This permanently deletes every message and photo this service has stored for{' '}
          <strong className="break-all">{email}</strong>, and disconnects {PLATFORM.name}.
        </p>
        <p>
          Nothing is deleted from your phone or from {PLATFORM.name} itself. This can’t be undone.
        </p>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (confirmation === 'DELETE') mutation.mutate()
        }}
      >
        <label htmlFor="delete-confirm" className="mt-5 block text-sm font-medium">
          Type DELETE to confirm
        </label>
        <input
          id="delete-confirm"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
          className="mt-1 h-10 w-full rounded-lg border border-line bg-surface px-3 text-base"
        />
        <ErrorText error={mutation.error} />
        <Actions>
          <Button onClick={close}>Cancel</Button>
          <Button
            type="submit"
            variant="danger"
            disabled={confirmation !== 'DELETE' || mutation.isPending}
          >
            {mutation.isPending && <Spinner />}Delete archive
          </Button>
        </Actions>
      </form>
    </Dialog>
  )
}
