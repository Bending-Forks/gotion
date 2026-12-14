import { useEffect, useState } from 'react'
import { ApiError, call } from '../api/client'
import type { Directory } from '../api/types'
import { Link, useNavigate } from 'react-router'
import { User } from './User'

// An in-app notification of an invitation or a mention (US-10), as the client shows it
export type Notification = { notificationId: string; read: boolean; from: string; workspaceId: string } & (
  { subject: 'invitation' } | { subject: 'mention'; pageId: string }
)

type Props = {
  notifications: Notification[]
  onRead?: (n: Notification) => void
}

// A notification survives an answer. Only the directory knows which invitations can still be answered.
export function Invitations() {
  const [pending, setPending] = useState<Directory['invitations']>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const navigate = useNavigate()
  useEffect(() => {
    let active = true
    void call<Directory>('GET', '/v1/directory').then(
      ({ invitations }) => {
        if (active) setPending(invitations ?? [])
      },
      (e) => {
        if (!active) return
        if (e instanceof Response) void navigate('/sign-in')
        else setError('Could not load invitations.')
      },
    )
    return () => {
      active = false
    }
  }, [navigate])

  async function answer({ workspaceId, inviteeId }: NonNullable<Directory['invitations']>[number], decision: 'accept' | 'decline') {
    setBusy(true)
    setError('')
    try {
      await call('POST', `/v1/workspaces/${workspaceId}/invitations/${inviteeId}/${decision}`)
      if (decision === 'accept') {
        await navigate(`/workspaces/${workspaceId}`)
        return
      }
    } catch (e) {
      if (e instanceof Response) return void navigate('/sign-in')
      if (!(e instanceof ApiError && e.problem.status === 404)) {
        setError('Could not answer the invitation. Try again.')
        return
      }
      setError('This invitation is no longer available.')
    } finally {
      setBusy(false)
    }
    setPending((items) => items?.filter((item) => item.workspaceId !== workspaceId))
  }

  if (!error && pending?.length === 0) return null
  return (
    <section className="inbox invitations" aria-label="Pending invitations">
      <h2>Pending invitations</h2>
      {error && <p role="alert">{error}</p>}
      {!pending && !error && <p role="status">Loading invitations…</p>}
      <ul>
        {pending?.map((item) => (
          <li key={item.workspaceId}>
            <div className="actions">
              <strong className="grow">{item.name}</strong>
              <span className="muted">{item.role}</span>
            </div>
            <div className="actions">
              <button type="button" className="primary" disabled={busy} onClick={() => answer(item, 'accept')}>
                Accept
              </button>
              <button type="button" disabled={busy} onClick={() => answer(item, 'decline')}>
                Decline
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function Notifications() {
  const [items, setItems] = useState<Notification[]>()
  const [error, setError] = useState('')
  const navigate = useNavigate()
  useEffect(() => {
    let active = true
    void call<{ notifications: Notification[] }>('GET', '/v1/notifications').then(
      ({ notifications }) => {
        if (active) setItems(notifications)
      },
      (e) => {
        if (!active) return
        if (e instanceof Response) void navigate('/sign-in')
        else setError('Could not load your inbox.')
      },
    )
    return () => {
      active = false
    }
  }, [navigate])

  async function read(item: Notification) {
    setError('')
    try {
      await call('POST', `/v1/notifications/${item.notificationId}/read`)
      setItems((current) => current?.map((n) => (n === item ? { ...n, read: true } : n)))
    } catch (e) {
      if (e instanceof Response) void navigate('/sign-in')
      else setError('Could not mark the notification as read.')
    }
  }
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {items ? <Inbox notifications={items} onRead={read} /> : !error && <p role="status">Loading inbox…</p>}
    </>
  )
}

// Each command shows only once its handler is given
export function Inbox({ notifications, onRead }: Props) {
  return (
    <section className="inbox" aria-label="Inbox">
      <h2>Inbox</h2>
      {notifications.length === 0 && <p className="muted">No notifications</p>}
      <ul>
        {notifications.map((n) => (
          <li key={n.notificationId} className={n.read ? 'read' : 'unread'}>
            <User userId={n.from} />
            {n.subject === 'invitation' ? (
              <p>invited you to a workspace</p>
            ) : (
              <p>
                mentioned you in a{' '}
                <Link
                  state={{ comments: true }}
                  onClick={(e) => e.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover()}
                  to={`/workspaces/${n.workspaceId}/pages/${n.pageId}`}
                >
                  comment
                </Link>
              </p>
            )}
            <div className="actions">
              {!n.read && onRead && (
                <button type="button" onClick={() => onRead(n)}>
                  Mark as read
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
