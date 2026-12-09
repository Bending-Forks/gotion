import { ApiError, call } from './api/client'
import type { PageTree as Answer, PageTreeEntry } from './api/types'
import { isIconName, type IconName } from './components/PageIcon'

/** A page of the sidebar, with the pages under it. */
export type PageNode = { pageId: string; title: string; icon?: IconName; children: PageNode[] }

/**
 * The outline of the page tree from its root page, the page with no parent, down: each level in the order of the titles
 * the sidebar shows, an untitled page as Untitled, and without the pages whose parents do not lead to the root page,
 * such as the sub-pages of a page Editing has deleted while the deletion has not reached them yet. Without a root page,
 * none.
 */
export function outline(pages: readonly PageTreeEntry[]): PageNode | undefined {
  const root = pages.find((page) => page.parentId === undefined)
  if (root === undefined) {
    return undefined
  }
  const children = Map.groupBy(
    pages.filter((page) => page.parentId !== undefined),
    (page) => page.parentId,
  )
  const shown = (page: PageTreeEntry) => page.title || 'Untitled'
  const node = (page: PageTreeEntry): PageNode => ({ pageId: page.pageId, title: page.title, ...(isIconName(page.icon) && { icon: page.icon }), children: [] })
  const top = node(root)
  // Level by level rather than recursively, so that a long chain of sub-pages does not overflow the stack
  const queue: [PageTreeEntry, PageNode][] = [[root, top]]
  for (const [page, parent] of queue) {
    for (const child of (children.get(page.pageId) ?? []).toSorted((a, b) => shown(a).localeCompare(shown(b)) || a.pageId.localeCompare(b.pageId))) {
      const added = node(child)
      parent.children.push(added)
      queue.push([child, added])
    }
  }
  return top
}

/**
 * The page tree of a workspace, as Editing gave it at the latest read that answered: none before the first. An answer
 * that comes after the answer of a later read is dropped, so an older tree never replaces a newer one.
 */
export class PageTree {
  readonly #workspace: string
  readonly #listeners = new Set<() => void>()
  #pages: readonly PageTreeEntry[] | undefined
  #lost = false
  /** How many reads started, and which of them the tree comes from. */
  #started = 0
  #shown = 0

  constructor(workspace: string) {
    this.#workspace = workspace
  }

  get pages(): readonly PageTreeEntry[] | undefined {
    return this.#pages
  }

  /** Whether the latest read that answered found that the user may not read the tree: no member, or no longer signed in. */
  get lost(): boolean {
    return this.#lost
  }

  /** Calls `listener` at every change; the function it returns stops it. */
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  /** Reads the tree again. A read that fails otherwise leaves the tree as it was, and the next one tries again. */
  async refresh(): Promise<void> {
    const read = ++this.#started
    let pages: readonly PageTreeEntry[] | undefined
    try {
      pages = (await call<Answer>('GET', `/v1/workspaces/${this.#workspace}/pages`)).pages
    } catch (e) {
      // A 404, as for a workspace that does not exist, or the redirect to the sign-in
      if (!(e instanceof Response || (e instanceof ApiError && e.problem.status === 404))) {
        return
      }
    }
    if (read < this.#shown) {
      return
    }
    this.#shown = read
    this.#lost = pages === undefined
    this.#pages = pages ?? this.#pages
    this.#listeners.forEach((listener) => listener())
  }
}
