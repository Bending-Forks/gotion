import { Check, Inbox as InboxIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError, call } from '../api/client'
import type { Directory } from '../api/types'
import { Link, useNavigate } from 'react-router'
import { Button } from './ui/button'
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
              <Button size="sm" disabled={busy} onClick={() => answer(item, 'accept')}>
                Accept
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => answer(item, 'decline')}>
                Decline
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function Notifications({ onUnread }: { onUnread?: (count: number) => void }) {
  const [items, setItems] = useState<Notification[]>()
  const [error, setError] = useState('')
  const navigate = useNavigate()
  // Marked read here: a read started before the mark answered would show them unread again
  const marked = useRef(new Set<string>())
  // Read again every 15 s, since nothing pushes notifications to the client, so new ones show while the inbox is open
  useEffect(() => {
    let active = true
    const read = () =>
      call<{ notifications: Notification[] }>('GET', '/v1/notifications').then(
        ({ notifications }) => {
          if (!active) return
          setError('')
          setItems(notifications.map((n) => (marked.current.has(n.notificationId) ? { ...n, read: true } : n)))
        },
        (e) => {
          if (!active) return
          if (e instanceof Response) void navigate('/sign-in')
          else setError('Could not load your inbox.')
        },
      )
    void read()
    const timer = setInterval(read, 15_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [navigate])
  useEffect(() => {
    if (items) onUnread?.(items.filter((n) => !n.read).length)
  }, [items, onUnread])

  async function read(item: Notification) {
    setError('')
    try {
      await call('POST', `/v1/notifications/${item.notificationId}/read`)
      marked.current.add(item.notificationId)
      setItems((current) => current?.map((n) => (n.notificationId === item.notificationId ? { ...n, read: true } : n)))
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
      <h2>Notifications</h2>
      {notifications.length === 0 && <p className="muted empty-inbox"><InboxIcon size={26} aria-hidden />No notifications</p>}
      <ul>
        {notifications.map((n) => (
          <li key={n.notificationId} className={n.read ? 'read' : 'unread'}>
            <User userId={n.from} />
            {n.subject === 'invitation' ? (
              <p>invited you to a workspace</p>
            ) : (
              <p>
                mentioned you in a{' '}
                <Link to={`/workspaces/${n.workspaceId}/pages/${n.pageId}`}>comment</Link>
              </p>
            )}
            {!n.read && onRead && (
              <Button size="icon-sm" variant="ghost" className="mark-read" title="Mark as read" aria-label="Mark as read" onClick={() => onRead(n)}>
                <Check aria-hidden />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
