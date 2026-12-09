import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { Outlet, useLoaderData, useLocation, useOutletContext, useRouteLoaderData, type Params } from 'react-router'
import { call } from '../api/client'
import type { Directory } from '../api/types'
import { Sidebar } from '../components/Sidebar'
import { outline, PageTree } from '../pageTree'

// Opening a workspace saves it as the user's main one, and Account refuses a workspace the user is not a member of (US-02)
export async function workspace({ params }: { params: Params }) {
  await call('POST', `/v1/workspaces/${params.workspaceId}/open`)
  const { workspaces } = await call<Directory>('GET', '/v1/directory')
  // Open succeeded, so the user is a member and the directory lists the workspace
  return { workspaces, current: workspaces.find((w) => w.workspaceId === params.workspaceId)! }
}

// The workspace open in the layout, with the role of the user in it, for the routes inside
export const useWorkspace = () => useRouteLoaderData<typeof workspace>('workspace')!

// The id of the root page of the workspace, for the routes inside; none until the page tree gives it
export const useRootPage = () => useOutletContext<string | undefined>()

/** How often the page tree is read again while it has no root page. */
const ROOT_PAGE_RETRY = 1000

export function Workspace() {
  const { workspaces, current } = useLoaderData<typeof workspace>()
  const tree = useMemo(() => new PageTree(current.workspaceId), [current.workspaceId])
  const pages = useSyncExternalStore(tree.subscribe, () => tree.pages)
  const root = useMemo(() => pages && outline(pages), [pages])
  // Read again at every page the user opens, while the page joins its session, so the sidebar shows the sub-pages of the others
  const { pathname } = useLocation()
  useEffect(() => void tree.refresh(), [tree, pathname])
  // Right after Workspace Created, Editing may not have created the root page yet; Editing may also not answer
  const rootless = root === undefined
  useEffect(() => {
    if (!rootless) {
      return
    }
    const retry = setInterval(() => void tree.refresh(), ROOT_PAGE_RETRY)
    return () => clearInterval(retry)
  }, [tree, rootless])
  return (
    <div className="workspace">
      <Sidebar key={current.workspaceId} workspaces={workspaces} current={current} root={root} />
      <Outlet context={root?.pageId} />
    </div>
  )
}
