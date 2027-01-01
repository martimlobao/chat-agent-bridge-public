import type { LinkAnswer, LinkPrompt, Platform } from '@bridge/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react'
import { Link, useLocation } from 'wouter'
import {
  answerPrompt,
  disconnect,
  errorMessage,
  errorStatus,
  type LinkStatus,
  requestPairing,
  setLinkStatus,
} from '../api'
import { PLATFORM, PLATFORM_COPY, PLATFORM_ID } from '../platform'
import { QrCode } from './qr-code'
import { BackIcon, Button, Spinner } from './ui'

type Attempt = { method: 'qr' } | { method: 'phone'; phone: string }

const LINKED_DEVICES = 'Linked devices (in Settings, or the menu on some phones)'

/** The linking steps that differ by platform. */
const STEPS = {
  whatsapp: {
    phoneChoice: 'Get a code to type into WhatsApp, if you can’t scan.',
    scanQr: (
      <>
        <li>Open WhatsApp on your phone.</li>
        <li>
          Go to {LINKED_DEVICES} and tap <strong>Link a device</strong>.
        </li>
      </>
    ),
  },
  // With a phone number, Telegram sends a login code to the Telegram app; it is typed in here.
  telegram: {
    phoneChoice: 'Get a login code in Telegram to type in here, if you can’t scan.',
    scanQr: (
      <>
        <li>Open Telegram on your phone.</li>
        <li>
          Go to <strong>Settings</strong> → <strong>Devices</strong> and tap{' '}
          <strong>Link Desktop Device</strong>.
        </li>
      </>
    ),
  },
} satisfies Record<Platform, { phoneChoice: string; scanQr: ReactNode }>

function pairingError(error: unknown) {
  return errorStatus(error) === 429
    ? 'Too many codes were requested in a short time. Wait about 10 minutes, or link with a QR code instead.'
    : errorMessage(error)
}

function answerError(error: unknown) {
  return errorStatus(error) === 409
    ? `${PLATFORM.name} isn’t waiting for that any more. Wait a moment, or start again.`
    : errorMessage(error)
}

/** Pairing flow, shared by the /connect page and first-run onboarding. */
export function ConnectPanel({ link }: { link: LinkStatus }) {
  const queryClient = useQueryClient()
  const [attempt, setAttempt] = useState<Attempt | null>(null)
  const [enteringPhone, setEnteringPhone] = useState(false)
  // Set once a code or password went in: until the next prompt, the collector is checking it.
  const [answered, setAnswered] = useState(false)

  const pair = useMutation({
    mutationFn: (next: Attempt) => requestPairing(next.method === 'phone' ? next.phone : null),
    onSuccess: (result, next) => {
      setAttempt(next)
      setEnteringPhone(false)
      setAnswered(false)
      setLinkStatus(queryClient, result.link)
    },
  })
  const answer = useMutation({
    mutationFn: answerPrompt,
    onSuccess: (result) => {
      setAnswered(true)
      setLinkStatus(queryClient, result.link)
    },
  })
  const cancel = useMutation({
    mutationFn: disconnect,
    onSuccess: (result) => {
      setAttempt(null)
      pair.reset()
      answer.reset()
      setLinkStatus(queryClient, result.link)
    },
  })

  const error = (pair.error || answer.error || cancel.error) && (
    <p role="alert" className="mt-4 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
      {pair.error
        ? pairingError(pair.error)
        : answer.error
          ? answerError(answer.error)
          : errorMessage(cancel.error)}
    </p>
  )

  switch (link.status) {
    case 'collector_offline':
      return (
        <p className="rounded-lg bg-notice px-4 py-3 text-sm text-notice-ink">
          {link.linked
            ? `${PLATFORM.name} is linked, but the collector, the part of this service that talks to ${PLATFORM.name}, is offline. New messages will be saved once it’s back.`
            : `Linking isn’t available right now: the collector, the part of this service that talks to ${PLATFORM.name}, is offline. Your archive is still available. Try again later.`}
        </p>
      )
    case 'connected':
      return <p>{PLATFORM.name} is linked.</p>
    case 'reconnecting':
      return (
        <p className="text-muted">
          {PLATFORM.name} is already linked and is reconnecting. New messages will appear once it’s
          back.
        </p>
      )
  }

  if (enteringPhone) {
    return (
      <>
        <PhoneForm
          pending={pair.isPending}
          onSubmit={(phone) => pair.mutate({ method: 'phone', phone })}
          onBack={() => {
            setEnteringPhone(false)
            pair.reset()
          }}
        />
        {error}
      </>
    )
  }

  if (link.status === 'pairing') {
    const usingPhone =
      link.pairingCode !== null || link.prompt?.kind === 'code' || attempt?.method === 'phone'
    const switchMethod = usingPhone ? (
      <Button
        variant="ghost"
        disabled={pair.isPending}
        onClick={() => pair.mutate({ method: 'qr' })}
      >
        Use a QR code instead
      </Button>
    ) : (
      <Button variant="ghost" onClick={() => setEnteringPhone(true)}>
        Use a phone number instead
      </Button>
    )
    return (
      <>
        {link.prompt ? (
          <PromptForm
            // A fresh form for each prompt, so a rejected password is not left filled in.
            key={`${link.prompt.kind}-${link.prompt.rejected}`}
            prompt={link.prompt}
            pending={answer.isPending}
            onSubmit={(next) => answer.mutate(next)}
          />
        ) : link.pairingCode ? (
          <CodeStep code={link.pairingCode} />
        ) : link.qr ? (
          <QrStep qr={link.qr} />
        ) : (
          <div className="flex min-h-40 items-center justify-center rounded-xl bg-raised text-muted">
            <Spinner
              label={
                answered
                  ? 'Checking…'
                  : attempt?.method === 'phone'
                    ? `Requesting a code from ${PLATFORM.name}…`
                    : attempt?.method === 'qr'
                      ? 'Generating a QR code…'
                      : 'Getting ready to link…'
              }
            />
          </div>
        )}
        <p className="mt-4 text-sm text-muted">
          Keep this page open. It moves on by itself once {PLATFORM.name} is linked.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          {switchMethod}
          <Button variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            Cancel
          </Button>
        </div>
        {error}
      </>
    )
  }

  // Unlinked. If we started an attempt and are back here, its window closed.
  return (
    <>
      {attempt ? (
        <div className="rounded-xl bg-raised p-4">
          <p className="font-medium">
            {attempt.method === 'phone' ? 'That code expired' : 'That QR code expired'}
          </p>
          <p className="mt-1 text-sm text-muted">
            {PLATFORM.name} wasn’t linked within 5 minutes. You can get a new one.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={pair.isPending}
              onClick={() => pair.mutate(attempt)}
            >
              {pair.isPending ? <Spinner /> : null}Try again
            </Button>
            <Button variant="ghost" onClick={() => setAttempt(null)}>
              Choose another way
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <ChoiceButton
            title="Scan a QR code"
            detail="Best when this screen and your phone are separate devices."
            pending={pair.isPending && pair.variables?.method === 'qr'}
            onClick={() => pair.mutate({ method: 'qr' })}
          />
          <ChoiceButton
            title="Use a phone number"
            detail={STEPS[PLATFORM_ID].phoneChoice}
            onClick={() => setEnteringPhone(true)}
          />
        </div>
      )}
      {error}
    </>
  )
}

function ChoiceButton({
  title,
  detail,
  pending,
  onClick,
}: {
  title: string
  detail: string
  pending?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={pending}
      className="rounded-xl border border-line bg-surface p-4 text-left hover:border-accent disabled:opacity-60 motion-safe:transition-colors"
    >
      <span className="flex items-center gap-2 font-medium">
        {title}
        {pending && <Spinner />}
      </span>
      <span className="mt-1 block text-sm text-muted">{detail}</span>
    </button>
  )
}

function QrStep({ qr }: { qr: string }) {
  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
      <QrCode value={qr} />
      <ol className="list-decimal space-y-2 pl-5 text-sm">
        {STEPS[PLATFORM_ID].scanQr}
        <li>Point your phone at this code. It refreshes by itself.</li>
      </ol>
    </div>
  )
}

function CodeStep({ code }: { code: string }) {
  return (
    <div>
      <p className="text-sm text-muted">Your linking code</p>
      <p className="mt-1 font-mono text-3xl font-semibold tracking-[0.2em] sm:text-4xl">
        {code.slice(0, 4)}
        <span aria-hidden="true" className="px-2 text-muted">
          -
        </span>
        {code.slice(4)}
      </p>
      <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm">
        <li>Open WhatsApp on your phone.</li>
        <li>
          Go to {LINKED_DEVICES}, tap <strong>Link a device</strong>, then{' '}
          <strong>Link with phone number instead</strong>.
        </li>
        <li>Enter the code above.</li>
      </ol>
    </div>
  )
}

const PHONE_DIGITS = /^\d{7,15}$/

function PhoneForm({
  pending,
  onSubmit,
  onBack,
}: {
  pending: boolean
  onSubmit: (phone: string) => void
  onBack: () => void
}) {
  const inputId = useId()
  const hintId = useId()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const digits = value.replace(/\D/g, '')
    if (!PHONE_DIGITS.test(digits)) return setInvalid(true)
    setInvalid(false)
    onSubmit(digits)
  }
  return (
    <form onSubmit={submit} noValidate>
      <label htmlFor={inputId} className="block font-medium">
        Your {PLATFORM.name} phone number
      </label>
      <p id={hintId} className={invalid ? 'mt-1 text-sm text-danger' : 'mt-1 text-sm text-muted'}>
        {invalid
          ? 'Enter the full number, starting with the country code.'
          : 'Start with the country code. Spaces and dashes are fine.'}
      </p>
      <input
        id={inputId}
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        // biome-ignore lint/a11y/noAutofocus: the form opens in response to choosing this option.
        autoFocus
        aria-describedby={hintId}
        aria-invalid={invalid}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="+"
        className="mt-2 h-11 w-full rounded-lg border border-line bg-surface px-3 text-base"
      />
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={pending}>
          {pending && <Spinner />}Get code
        </Button>
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
      </div>
    </form>
  )
}

const LOGIN_CODE = /^\d{4,8}$/

/** The login code or two-step verification password the collector is waiting for. */
function PromptForm({
  prompt,
  pending,
  onSubmit,
}: {
  prompt: LinkPrompt
  pending: boolean
  onSubmit: (answer: LinkAnswer) => void
}) {
  const inputId = useId()
  const hintId = useId()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const isCode = prompt.kind === 'code'
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const code = value.replace(/\D/g, '')
    if (isCode ? !LOGIN_CODE.test(code) : value === '') return setInvalid(true)
    setInvalid(false)
    onSubmit(isCode ? { kind: 'code', code } : { kind: 'password', password: value })
  }
  const hint = invalid
    ? isCode
      ? 'Enter the code from the message, digits only.'
      : 'Enter your password.'
    : prompt.rejected
      ? isCode
        ? 'That code didn’t work. Check it and try again.'
        : 'That password didn’t work. Try again.'
      : prompt.kind === 'code'
        ? `${PLATFORM.name} sent it to your ${PLATFORM.name} app, in a message from ${PLATFORM.name}.`
        : `Your account has two-step verification.${prompt.hint ? ` Your hint: ${prompt.hint}` : ''}`
  return (
    <form onSubmit={submit} noValidate>
      <label htmlFor={inputId} className="block font-medium">
        {isCode ? 'Login code' : `Your ${PLATFORM.name} password`}
      </label>
      <p
        id={hintId}
        className={
          invalid || prompt.rejected ? 'mt-1 text-sm text-danger' : 'mt-1 text-sm text-muted'
        }
      >
        {hint}
      </p>
      <input
        id={inputId}
        {...(isCode
          ? { type: 'text', inputMode: 'numeric', autoComplete: 'one-time-code' }
          : { type: 'password', autoComplete: 'current-password' })}
        // biome-ignore lint/a11y/noAutofocus: the form appears because this is the next step.
        autoFocus
        aria-describedby={hintId}
        aria-invalid={invalid || prompt.rejected}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        className="mt-2 h-11 w-full rounded-lg border border-line bg-surface px-3 text-base"
      />
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={pending}>
          {pending && <Spinner />}Continue
        </Button>
      </div>
    </form>
  )
}

/** The /connect route inside the app shell. */
export function ConnectView({ link }: { link: LinkStatus }) {
  const [, navigate] = useLocation()
  useEffect(() => {
    if (link.status === 'connected') navigate('/', { replace: true })
  }, [link.status, navigate])
  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <title>{`Connect ${PLATFORM.name} · ${PLATFORM.appName}`}</title>
      <header className="flex items-center gap-2 border-b border-line bg-surface px-2 py-2 md:px-6">
        <Link
          href="/"
          className="inline-flex size-10 items-center justify-center rounded-full text-muted hover:bg-raised md:hidden"
        >
          <BackIcon className="size-5" />
          <span className="sr-only">Back to chats</span>
        </Link>
        <h1 className="text-lg font-semibold">Connect {PLATFORM.name}</h1>
      </header>
      <div className="mx-auto w-full max-w-2xl p-4 md:p-8">
        <p className="mb-6 text-muted">
          This archive {PLATFORM_COPY.connectsAs}. It never marks chats as read, and sends nothing
          unless you let an AI assistant send for you. After linking, your available message history
          is imported, which can take a while.
        </p>
        <ConnectPanel link={link} />
      </div>
    </div>
  )
}
