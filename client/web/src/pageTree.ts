import { ApiError, call } from './api/client'
import type { PageMetadata, PageTree as Answer, PageTreeEntry } from './api/types'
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

type MetadataWrite = {
  metadata: PageMetadata
  waiters: { resolve: () => void; reject: (error: unknown) => void }[]
}

function cleanMetadata({ title, icon, cover }: PageMetadata): PageMetadata {
  return {
    title,
    ...(icon !== undefined && { icon }),
    ...(cover !== undefined && { cover }),
  }
}

/**
 * The page tree of a workspace, as Editing gave it at the latest read that answered and after the user's own answered
 * metadata changes: none before the first read. An answer to a read started before a later read or before an answered
 * metadata change is dropped, so an older tree never replaces a newer one.
 */
export class PageTree {
  readonly #workspace: string
  readonly #listeners = new Set<() => void>()
  readonly #writes = new Map<string, { pending?: MetadataWrite }>()
  #pages: readonly PageTreeEntry[] | undefined
  #byId: ReadonlyMap<string, PageTreeEntry> = new Map()
  #lost = false
  /** Monotonic ticket for reads and answered metadata changes; `#shown` is the latest one applied. */
  #started = 0
  #shown = 0

  constructor(workspace: string) {
    this.#workspace = workspace
  }

  get pages(): readonly PageTreeEntry[] | undefined {
    return this.#pages
  }

  /** The entry of a page in the current copy, or undefined if the copy does not hold it. */
  page(pageId: string): PageTreeEntry | undefined {
    return this.#byId.get(pageId)
  }

  /** Whether the latest read or write that answered found that the user may not read the tree: no member, or no longer signed in. */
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
    if (pages !== undefined) {
      this.#pages = pages
      this.#byId = new Map(pages.map((page) => [page.pageId, page]))
    }
    this.#emit()
  }

  /**
   * Saves the metadata of a page with Set title, icon, cover, and once Editing answers writes it into this copy and
   * drops any read started before that answer. Calls on the same page go one at a time, coalescing intermediate
   * changes while a request is in flight so an older change never overwrites a newer one in Editing.
   */
  setMetadata(pageId: string, metadata: PageMetadata): Promise<void> {
    const clean = cleanMetadata(metadata)
    return new Promise<void>((resolve, reject) => {
      const state = this.#writes.get(pageId)
      if (state !== undefined) {
        if (state.pending !== undefined) {
          state.pending.metadata = clean
          state.pending.waiters.push({ resolve, reject })
        } else {
          state.pending = { metadata: clean, waiters: [{ resolve, reject }] }
        }
        return
      }
      const next: { pending?: MetadataWrite } = {}
      this.#writes.set(pageId, next)
      void this.#drain(pageId, next, { metadata: clean, waiters: [{ resolve, reject }] })
    })
  }

  async #drain(pageId: string, state: { pending?: MetadataWrite }, current: MetadataWrite): Promise<void> {
    let batch: MetadataWrite | undefined = current
    while (batch !== undefined) {
      let failed: unknown
      let ok = false
      try {
        await call('PUT', `/v1/pages/${pageId}/metadata`, batch.metadata)
        ok = true
      } catch (e) {
        failed = e
        if (e instanceof Response) {
          this.#shown = ++this.#started
          this.#lost = true
          this.#emit()
        }
      }
      if (ok) {
        const saved = batch.metadata
        const wasLost = this.#lost
        this.#shown = ++this.#started
        this.#lost = false
        if (this.#pages !== undefined && this.#byId.has(pageId)) {
          const pages = this.#pages.map((entry) =>
            entry.pageId === pageId
              ? { pageId: entry.pageId, ...(entry.parentId !== undefined && { parentId: entry.parentId }), ...saved }
              : entry,
          )
          this.#pages = pages
          this.#byId = new Map(pages.map((page) => [page.pageId, page]))
          this.#emit()
        } else if (wasLost) {
          this.#emit()
        }
        for (const waiter of batch.waiters) {
          waiter.resolve()
        }
      } else {
        for (const waiter of batch.waiters) {
          waiter.reject(failed)
        }
      }
      batch = state.pending
      state.pending = undefined
    }
    this.#writes.delete(pageId)
  }

  #emit() {
    this.#listeners.forEach((listener) => listener())
  }
}
