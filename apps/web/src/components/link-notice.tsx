import { Link, useLocation } from 'wouter'
import type { LinkStatus } from '../api'
import { PLATFORM } from '../platform'

/** Non-blocking: the archive stays browsable in every state shown here. */
export function LinkNotice({ link }: { link: LinkStatus }) {
  const [location] = useLocation()
  const action = (label: string) =>
    location === '/connect' ? null : (
      <Link
        href="/connect"
        className="mt-2 inline-block font-medium text-accent underline-offset-2 hover:underline"
      >
        {label}
      </Link>
    )

  const notice = (() => {
    switch (link.status) {
      case 'connected':
        return null
      case 'reconnecting':
        return {
          title: `Reconnecting to ${PLATFORM.name}…`,
          body: null,
        }
      case 'collector_offline':
        return link.linked
          ? {
              title: 'New messages are paused',
              body: 'The collector, the part of this service that saves new messages, is offline. Everything already archived is still here.',
            }
          : {
              title: `${PLATFORM.name} isn’t linked`,
              body: 'New messages aren’t being saved. Your archive is still here.',
              action: action(`Connect ${PLATFORM.name}`),
            }
      case 'unlinked':
        return {
          title: `${PLATFORM.name} isn’t linked`,
          body: 'New messages aren’t being saved. Your archive is still here.',
          action: action(`Connect ${PLATFORM.name}`),
        }
      case 'pairing':
        return {
          title: `Linking ${PLATFORM.name}`,
          body: 'Finish linking to start saving new messages.',
          action: action('Continue'),
        }
    }
  })()

  return (
    <div role="status" className="empty:hidden">
      {notice && (
        <div className="mx-3 mb-2 rounded-lg bg-notice px-3 py-2 text-sm text-notice-ink">
          <p className="font-medium">{notice.title}</p>
          {notice.body && <p>{notice.body}</p>}
          {'action' in notice && notice.action}
        </div>
      )}
    </div>
  )
}
