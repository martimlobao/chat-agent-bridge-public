import { type ComponentProps, type ReactNode, useEffect, useId, useRef } from 'react'
import { initials } from '../lib/format'

export const cx = (...classes: (string | false | null | undefined)[]) =>
  classes.filter(Boolean).join(' ')

const BUTTON = {
  primary: 'bg-accent text-on-accent hover:bg-accent-strong',
  secondary: 'border border-line bg-surface text-ink hover:bg-raised',
  danger: 'bg-danger text-on-accent hover:opacity-90',
  ghost: 'text-ink hover:bg-raised',
} as const

export const buttonClass = (variant: keyof typeof BUTTON = 'secondary') =>
  cx(
    'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-4 text-sm font-medium',
    'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
    BUTTON[variant],
  )

export function Button({
  variant,
  className,
  type = 'button',
  ...props
}: ComponentProps<'button'> & { variant?: keyof typeof BUTTON }) {
  return <button type={type} className={cx(buttonClass(variant), className)} {...props} />
}

export const IconButton = ({ className, type = 'button', ...props }: ComponentProps<'button'>) => (
  <button
    type={type}
    className={cx(
      'inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-raised hover:text-ink',
      className,
    )}
    {...props}
  />
)

export function Spinner({ label, className }: { label?: string; className?: string }) {
  return (
    <span
      role={label ? 'status' : undefined}
      className={cx('inline-flex items-center gap-2', className)}
    >
      <span
        aria-hidden="true"
        className="size-4 rounded-full border-2 border-current border-t-transparent opacity-70 motion-safe:animate-spin"
      />
      {label && <span>{label}</span>}
    </span>
  )
}

/** Initials from the contact's own name; an icon when there is none to draw from. */
export function Avatar({
  name,
  isGroup,
  size = 'md',
}: {
  name: string | null
  isGroup: boolean
  size?: 'md' | 'sm'
}) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'flex shrink-0 items-center justify-center rounded-full bg-accent-soft font-semibold text-accent',
        size === 'md' ? 'size-11 text-sm' : 'size-10 text-sm',
      )}
    >
      {isGroup ? (
        <GroupIcon className="size-5" />
      ) : name === null ? (
        <PersonIcon className="size-5" />
      ) : (
        initials(name)
      )}
    </span>
  )
}

/**
 * Native modal <dialog>: the browser makes the rest of the page inert (so
 * focus stays inside) and closes it on Escape.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  wide,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard users close with Escape (native) or the Close button.
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      // A click on the backdrop lands on the <dialog> element itself.
      onClick={(event) => event.target === event.currentTarget && onClose()}
      className={cx(
        'm-auto w-[calc(100%-2rem)] rounded-2xl bg-surface p-0 text-ink shadow-xl',
        wide ? 'max-w-3xl' : 'max-w-md',
      )}
    >
      {open && (
        <div className="p-5 sm:p-6">
          <div className="mb-3 flex items-start justify-between gap-4">
            <h2 id={titleId} className="text-lg font-semibold">
              {title}
            </h2>
            <IconButton aria-label="Close" onClick={onClose} className="-mt-2 -mr-2">
              <CloseIcon className="size-5" />
            </IconButton>
          </div>
          {children}
        </div>
      )}
    </dialog>
  )
}

type IconProps = { className?: string }

const Svg = ({ className, children }: IconProps & { children: ReactNode }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    {children}
  </svg>
)

export const SearchIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4 4" />
  </Svg>
)
export const BackIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M15 5l-7 7 7 7" />
  </Svg>
)
export const CloseIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Svg>
)
export const MoreIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="5" cy="12" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="19" cy="12" r="1" />
  </Svg>
)
export const GroupIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="9" cy="8" r="3.2" />
    <path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5" />
    <path d="M16 5.2a3 3 0 0 1 0 5.6M17.5 14.3c1.7.6 2.8 2.2 3.1 4.7" />
  </Svg>
)
export const PersonIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="12" cy="8" r="3.5" />
    <path d="M5 19.5c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5" />
  </Svg>
)
export const ImageIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m20 16-4.5-4.5L6 19" />
  </Svg>
)
export const DownIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </Svg>
)
export const ReplyIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M10 8 5 12l5 4" />
    <path d="M5 12h9a5 5 0 0 1 5 5v1" />
  </Svg>
)
export const VideoIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect x="3.5" y="6" width="12" height="12" rx="2" />
    <path d="m15.5 10.5 5-3v9l-5-3" />
  </Svg>
)
export const MicIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect x="9" y="3.5" width="6" height="11" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" />
  </Svg>
)
export const FileIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z" />
    <path d="M14 3.5V8h4.5" />
  </Svg>
)
export const PinIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z" />
    <circle cx="12" cy="10" r="2.3" />
  </Svg>
)
export const CalendarIcon = (props: IconProps) => (
  <Svg {...props}>
    <rect x="4" y="5.5" width="16" height="15" rx="2" />
    <path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" />
  </Svg>
)
export const DownloadIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" />
  </Svg>
)
