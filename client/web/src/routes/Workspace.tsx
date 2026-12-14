import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Outlet, useLoaderData, useLocation, useNavigate, useNavigation, useOutletContext, useParams, useRouteLoaderData, type Params } from 'react-router'
import { call } from '../api/client'
import type { Directory } from '../api/types'
import { Sidebar } from '../components/Sidebar'
import { outline, PageTree } from '../pageTree'

// Opening a workspace saves it as the user's main one, and Account refuses a workspace the user is not a member of (US-02)
export async function workspace({ params }: { params: Params }) {
  await call('POST', `/v1/workspaces/${params.workspaceId}/open`)
  const { workspaces } = await call<Directory>('GET', '/v1/directory')
  const current = workspaces.find((w) => w.workspaceId === params.workspaceId)
  if (!current) throw new Error('This workspace is no longer available.')
  return { workspaces, current }
}

// The workspace open in the layout, with the role of the user in it, for the routes inside
export const useWorkspace = () => useRouteLoaderData<typeof workspace>('workspace')!

/**
 * Where a user goes when Editing finds they may not read a page or the page tree of a workspace: the root page of its workspace if they
 * are still a member, otherwise the first workspace of the directory, which becomes the main one once open, or the
 * directory when there is none.
 */
export async function leavingFor(workspaceId: string): Promise<string> {
  try {
    const { workspaces } = await call<Directory>('GET', '/v1/directory')
    const open = workspaces.find((w) => w.workspaceId === workspaceId) ?? workspaces[0]
    return open ? `/workspaces/${open.workspaceId}` : '/'
  } catch (e) {
    // The sign-in, when the token expired
    return e instanceof Response ? (e.headers.get('Location') ?? '/') : '/'
  }
}


type WorkspaceOutlet = { root: string | undefined; tree: PageTree; fresh: boolean }

// The id of the root page of the workspace, for the routes inside; none until the page tree gives it
export const useRootPage = () => useOutletContext<WorkspaceOutlet | undefined>()?.root

// The page tree of the workspace, for the routes inside
export const usePageTree = () => useOutletContext<WorkspaceOutlet | undefined>()?.tree

// Whether the page tree has answered for the current navigation, so metadata edits start from a fresh base
export const usePageTreeFresh = () => useOutletContext<WorkspaceOutlet | undefined>()?.fresh ?? false

/** How often the page tree is read again while it has no root page. */
const ROOT_PAGE_RETRY = 1000

export function Workspace() {
  const { workspaces, current } = useLoaderData<typeof workspace>()
  const tree = useMemo(() => new PageTree(current.workspaceId), [current.workspaceId])
  const pages = useSyncExternalStore(tree.subscribe, () => tree.pages)
  const lost = useSyncExternalStore(tree.subscribe, () => tree.lost)
  const root = useMemo(() => pages && outline(pages), [pages])
  // Read again at every page the user opens, the open one included, while the page joins its session, so the sidebar
  // shows the sub-pages of the others and metadata edits wait for a fresh base. Track freshness per navigation
  // occurrence so returning via browser Back to a reused history key starts read-only until its new read applies.
  const { key } = useLocation()
  const [nav, setNav] = useState<{ tree: PageTree; key: string; fresh: boolean }>({ tree, key, fresh: false })
  if (nav.tree !== tree || nav.key !== key) {
    setNav({ tree, key, fresh: false })
  }
  const fresh = nav.tree === tree && nav.key === key && nav.fresh
  useEffect(() => {
    let active = true
    const run = async () => {
      while (active) {
        const outcome = await tree.refresh()
        if (!active) {
          return
        }
        if (outcome === 'applied') {
          setNav((currentNav) => (currentNav.tree === tree && currentNav.key === key ? { ...currentNav, fresh: true } : currentNav))
          return
        }
        if (outcome !== 'stale') {
          return
        }
      }
    }
    void run()
    return () => {
      active = false
    }
  }, [tree, key])
  // Clear a page's save error once the user leaves that page after seeing it, while keeping unseen errors across reads
  const openPage = useParams().pageId?.toLowerCase() ?? root?.pageId
  const previousPage = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (previousPage.current !== undefined && previousPage.current !== openPage) {
      tree.clearError(previousPage.current)
    }
    previousPage.current = openPage
  }, [tree, openPage])
  // Right after Workspace Created, Editing may not have created the root page yet; Editing may also not answer
  const rootless = root === undefined
  useEffect(() => {
    if (!rootless) {
      return
    }
    let active = true
    const retry = setInterval(
      () =>
        void tree.refresh().then((outcome) => {
          if (active && outcome === 'applied') {
            setNav((currentNav) => (currentNav.tree === tree && currentNav.key === key ? { ...currentNav, fresh: true } : currentNav))
          }
        }),
      ROOT_PAGE_RETRY,
    )
    return () => {
      active = false
      clearInterval(retry)
    }
  }, [tree, rootless, key])
  // A user who is no longer a member, or no longer signed in, leaves; right after Workspace Created, Editing may not
  // know the user as a member yet, and the directory then keeps them here
  const navigate = useNavigate()
  // Whether the user is going elsewhere, while the loaders of where they go run
  const going = useNavigation().state !== 'idle'
  useEffect(() => {
    if (!lost || going) {
      return
    }
    let left = false
    const here = `/workspaces/${current.workspaceId}`
    void leavingFor(current.workspaceId).then((path) => left || path === here || navigate(path, { replace: true }))
    // The user may go elsewhere meanwhile, also to another page of the workspace
    return () => {
      left = true
    }
  }, [lost, going, key, current.workspaceId, navigate])
  const outlet = useMemo(() => ({ root: root?.pageId, tree, fresh }), [root?.pageId, tree, fresh])
  return (
    <div className="workspace">
      <Sidebar key={current.workspaceId} workspaces={workspaces} current={current} root={root} />
      <Outlet context={outlet} />
    </div>
  )
}
