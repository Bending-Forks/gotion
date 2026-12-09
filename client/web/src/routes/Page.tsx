import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react'
import { useLocation, useNavigate, useNavigation, useParams } from 'react-router'
import { MessageSquare } from 'lucide-react'
import { ApiError } from '../api/client'
import type { PageMetadata, PageTreeEntry } from '../api/types'
import { Comments } from '../components/Comments'
import { PageHeader } from '../components/PageHeader'
import { PageIcon } from '../components/PageIcon'
import { User } from '../components/User'
import { Editor } from '../editor/Editor'
import { MeasureSender, navigations } from '../measures'
import { Session, sessionUrl, type SessionState } from '../session'
import { leavingFor, usePageTree, useRootPage, useWorkspace } from './Workspace'

const noopSubscribe = () => () => {}

function metadataOf({ title, icon, cover }: PageTreeEntry): PageMetadata {
  return {
    title,
    ...(icon !== undefined && { icon }),
    ...(cover !== undefined && { cover }),
  }
}

// A new view for each page, so that nothing of one page stays in the next; the root page waits for its id from the page tree
export function Page() {
  const root = useRootPage()
  const pageId = useParams().pageId ?? root
  return <PageView key={pageId ?? 'root'} pageId={pageId} />
}

/** Set while the client reloads because it and Editing did not understand each other, so that it reloads only once. */
const RELOADED = 'gotion-session-reloaded'

const NOTICES: Partial<Record<SessionState['status'] | NonNullable<SessionState['end']>, string>> = {
  connecting: 'Opening the page…',
  reconnecting: 'The connection to Gotion was lost: the page is read-only until it is back.',
  replaced: 'This page was opened again elsewhere: reload to edit it here.',
  closed: 'This page was deleted.',
  malformed: 'Gotion is being upgraded: reload the page in a moment.',
  unsupportedVersion: 'Gotion is being upgraded: reload the page in a moment.',
}

// The session of the page with Editing, for as long as the page is open, and its state from its first change on
// A Viewer's page never accepts input, so it is not timed to it
function useSession(pageId: string | undefined, writable: boolean): { session: Session; state: SessionState } | null {
  const [current, setCurrent] = useState<{ session: Session; state: SessionState } | null>(null)
  const accepting = useEffectEvent(() => writable)
  const { key } = useLocation()
  const openedAt = useEffectEvent(() => navigations.get(key))
  useEffect(() => {
    if (pageId === undefined) {
      return
    }
    const measures = new MeasureSender(pageId)
    const opened = new Session(sessionUrl(pageId, location), {
      openedAt: openedAt(),
      measure: (measure, seconds) => (measure !== 'interactive' || accepting()) && measures.record(measure, seconds),
    })
    const stop = opened.subscribe(() => setCurrent({ session: opened, state: opened.state }))
    // A tab that goes to the background may never come back, and the cleanup does not run when it closes
    const hidden = () => document.visibilityState === 'hidden' && measures.flush()
    document.addEventListener('visibilitychange', hidden)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      stop()
      opened.leave()
      measures.stop()
    }
  }, [pageId])
  return current
}

// shortcut: there is no thread yet, since the client does not read the threads from Discussion yet; load them here once it does
function PageView({ pageId }: { pageId: string | undefined }) {
  const { current } = useWorkspace()
  const tree = usePageTree()
  const navigate = useNavigate()
  // Whether the user is going elsewhere, while the loaders of where they go run
  const going = useNavigation().state !== 'idle'
  const writable = current.role !== 'Viewer'
  const stored = useSyncExternalStore(tree?.subscribe ?? noopSubscribe, () => (pageId !== undefined ? tree?.page(pageId) : undefined))
  const [draft, setDraft] = useState<PageMetadata | undefined>(undefined)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const edit = useRef(0)
  useEffect(
    () => () => {
      edit.current++
    },
    [],
  )
  const page = draft ?? (stored ? metadataOf(stored) : { title: '' })
  const saveMetadata = (next: PageMetadata) => {
    if (tree === undefined || pageId === undefined) {
      return
    }
    const version = ++edit.current
    setDraft(next)
    setProblem(undefined)
    void tree.setMetadata(pageId, next).then(
      () => {
        if (edit.current === version) {
          setDraft(undefined)
        }
      },
      (e: unknown) => {
        if (edit.current !== version) {
          return
        }
        setDraft(undefined)
        if (!(e instanceof Response)) {
          setProblem(e instanceof ApiError ? e.message : 'Could not save the page metadata.')
        }
      },
    )
  }
  const [comments, setComments] = useState(false)
  const { session, state } = useSession(pageId, writable) ?? {}
  const status = state?.status
  const end = state?.end
  const understood = state?.understood

  useEffect(() => {
    // Only once Editing answered a ping: an older Editing joins the client and then refuses its ping
    if (understood) {
      sessionStorage.removeItem(RELOADED)
    }
    if ((end === 'malformed' || end === 'unsupportedVersion') && sessionStorage.getItem(RELOADED) === null) {
      // Once: if they still do not understand each other after it, the page says Gotion is being upgraded
      sessionStorage.setItem(RELOADED, end)
      location.reload()
    } else if (end === 'forbidden' && !going) {
      let left = false
      void leavingFor(current.workspaceId).then((path) => left || navigate(path, { replace: true }))
      // The user may go elsewhere meanwhile
      return () => {
        left = true
      }
    }
  }, [understood, end, going, current.workspaceId, navigate])

  const notice = NOTICES[end ?? status ?? 'connecting']
  return (
    <div className="page-view">
      <main className="page">
        <header className="topbar">
          <span className="breadcrumb">
            {current.name} / <PageIcon icon={page.icon} size={16} /> {page.title || 'Untitled'}
          </span>
          {notice && <p role="status">{notice}</p>}
          {problem && <p role="alert">{problem}</p>}
          <ul className="collaborators" aria-label="Connected collaborators">
            {(state?.collaborators ?? []).map((userId) => (
              <li key={userId}>
                <User userId={userId} />
              </li>
            ))}
          </ul>
          <button type="button" aria-pressed={comments} onClick={() => setComments(!comments)}>
            <MessageSquare aria-hidden size={16} /> Comments
          </button>
        </header>
        {/* Read-only while the page waits for its metadata from the page tree */}
        <PageHeader page={page} onChange={writable && stored !== undefined ? saveMetadata : undefined} />
        {session && state?.page && (
          <Editor key={state.page.number} editable={writable && status === 'joined'} session={{ ...state.page, attach: session.attach, opens: session.opens }} pageTree={tree} />
        )}
      </main>
      {comments && <Comments threads={[]} />}
    </div>
  )
}
