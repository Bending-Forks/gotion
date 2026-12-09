import { call } from './api/client'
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
  const children = Map.groupBy(
    pages.filter((page) => page.parentId !== undefined),
    (page) => page.parentId,
  )
  const shown = (page: PageTreeEntry) => page.title || 'Untitled'
  const node = (page: PageTreeEntry): PageNode => ({
    pageId: page.pageId,
    title: page.title,
    ...(isIconName(page.icon) && { icon: page.icon }),
    children: (children.get(page.pageId) ?? [])
      .toSorted((a, b) => shown(a).localeCompare(shown(b)) || a.pageId.localeCompare(b.pageId))
      .map(node),
  })
  const root = pages.find((page) => page.parentId === undefined)
  return root && node(root)
}

/** The page tree of a workspace, as Editing gave it at the last read that succeeded; none before the first. */
export class PageTree {
  readonly #workspace: string
  readonly #listeners = new Set<() => void>()
  #pages: PageTreeEntry[] | undefined
  #reading: Promise<void> | undefined

  constructor(workspace: string) {
    this.#workspace = workspace
  }

  get pages(): readonly PageTreeEntry[] | undefined {
    return this.#pages
  }

  /** Calls `listener` at every new tree; the function it returns stops it. */
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  /**
   * Reads the tree again; a read that comes while another is under way shares it. A failed read leaves the tree as it
   * was, and the next one tries again.
   */
  refresh(): Promise<void> {
    this.#reading ??= call<Answer>('GET', `/v1/workspaces/${this.#workspace}/pages`)
      .then(({ pages }) => {
        this.#pages = pages
        this.#listeners.forEach((listener) => listener())
      })
      .catch(() => {})
      .finally(() => (this.#reading = undefined))
    return this.#reading
  }
}
