import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react'
import { Link, useLocation, useNavigate, useNavigation, useParams } from 'react-router'
import { ChevronRight, MessageSquare, WifiOff } from 'lucide-react'
import type { PageMetadata, PageTreeEntry } from '../api/types'
import type { PageTree } from '../pageTree'
import { Discussion } from '../components/Discussion'
import { PageHeader } from '../components/PageHeader'
import { PageIcon } from '../components/PageIcon'
import { User } from '../components/User'
import { Editor } from '../editor/Editor'
import { MeasureSender, navigations } from '../measures'
import { Session, sessionUrl, type SessionState } from '../session'
import { leavingFor, usePageTree, usePageTreeFresh, useRootPage, useWorkspace } from './Workspace'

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
  const pageId = useParams().pageId?.toLowerCase() ?? root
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
// A Viewer's page never accepts input, so it is not timed to it; the page tree is read again whenever the session says it changed
function useSession(pageId: string | undefined, writable: boolean, tree: PageTree | undefined): { session: Session; state: SessionState } | null {
  const [current, setCurrent] = useState<{ session: Session; state: SessionState } | null>(null)
  const accepting = useEffectEvent(() => writable)
  const { key } = useLocation()
  const openedAt = useEffectEvent(() => navigations.get(key))
  // A read that a save of this window overtook brings nothing, so it goes again until one brings the change
  const treeChanged = useEffectEvent(async () => {
    while ((await tree?.refresh()) === 'stale');
  })
  useEffect(() => {
    if (pageId === undefined) {
      return
    }
    const measures = new MeasureSender(pageId)
    const opened = new Session(sessionUrl(pageId, location), {
      openedAt: openedAt(),
      measure: (measure, seconds) => (measure !== 'interactive' || accepting()) && measures.record(measure, seconds),
      treeChanged: () => void treeChanged(),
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

function PageView({ pageId }: { pageId: string | undefined }) {
  const { current } = useWorkspace()
  const tree = usePageTree()
  const fresh = usePageTreeFresh()
  const navigate = useNavigate()
  // Whether the user is going elsewhere, while the loaders of where they go run
  const going = useNavigation().state !== 'idle'
  const writable = current.role !== 'Viewer'
  const stored = useSyncExternalStore(tree?.subscribe ?? noopSubscribe, () => (pageId !== undefined ? tree?.page(pageId) : undefined))
  const pending = useSyncExternalStore(tree?.subscribe ?? noopSubscribe, () => (pageId !== undefined ? tree?.pending(pageId) : undefined))
  const problem = useSyncExternalStore(tree?.subscribe ?? noopSubscribe, () => (pageId !== undefined ? tree?.error(pageId) : undefined))
  const page = pending ?? (stored ? metadataOf(stored) : { title: '' })
  const saveMetadata = (next: PageMetadata) => {
    if (tree !== undefined && pageId !== undefined) {
      void tree.setMetadata(pageId, next).catch(() => {})
    }
  }
  const location = useLocation()
  const [comments, setComments] = useState(location.state?.comments === true)
  const [opened, setOpened] = useState(location.key)
  if (opened !== location.key) {
    setOpened(location.key)
    if (location.state?.comments) setComments(true)
  }
  const { session, state } = useSession(pageId, writable, tree) ?? {}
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
      window.location.reload()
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
            <Link to={`/workspaces/${current.workspaceId}`}>{current.name}</Link>
            <ChevronRight aria-hidden size={14} />
            <PageIcon icon={page.icon} size={16} />
            <span className="grow">{page.title || 'Untitled'}</span>
          </span>
          <ul className="collaborators" aria-label="Connected collaborators">
            {(state?.collaborators ?? []).map((userId) => (
              <li key={userId}>
                <User userId={userId} />
              </li>
            ))}
          </ul>
          <button type="button" disabled={!pageId} aria-pressed={comments} onClick={() => setComments(!comments)}>
            <MessageSquare aria-hidden size={16} /> <span>Comments</span>
          </button>
        </header>
        {notice && <p className="page-notice" role="status">{status === 'reconnecting' && <WifiOff aria-hidden size={15} />}{notice}</p>}
        {problem && <p className="page-notice" role="alert">{problem}</p>}
        {/* Read-only until the page tree answers for this opening with the page's metadata */}
        <PageHeader page={page} onChange={writable && fresh && stored !== undefined ? saveMetadata : undefined} />
        {session && state?.page && (
          <Editor key={state.page.number} editable={writable && status === 'joined'} session={{ ...state.page, attach: session.attach, opens: session.opens }} pageTree={tree} />
        )}
      </main>
      {comments && pageId && <Discussion workspaceId={current.workspaceId} pageId={pageId} replica={state?.page?.replica} close={() => setComments(false)} />}
    </div>
  )
}
