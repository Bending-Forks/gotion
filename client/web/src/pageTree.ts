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

type PageWriteState = {
  workspace: string
  inFlight: MetadataWrite
  pending?: MetadataWrite
}

/** Active metadata writes across PageTree instances, keyed by pageId only while a request is in flight. */
const activeWrites = new Map<string, PageWriteState>()

/** Live PageTree instances, held weakly so discarded trees are collected. */
const liveTrees = new Set<WeakRef<PageTree>>()

function treesFor(workspace: string): PageTree[] {
  const result: PageTree[] = []
  for (const ref of liveTrees) {
    const tree = ref.deref()
    if (tree === undefined) {
      liveTrees.delete(ref)
    } else if (tree.workspace === workspace) {
      result.push(tree)
    }
  }
  return result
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
 * metadata change does not replace newer metadata, and access loss is tracked separately from metadata writes so a
 * delayed write acknowledgement never clears a loss of access.
 */
export type RefreshOutcome = 'applied' | 'stale' | 'failed'

export class PageTree {
  readonly workspace: string
  readonly #listeners = new Set<() => void>()
  readonly #errors = new Map<string, string>()
  #pages: readonly PageTreeEntry[] | undefined
  #byId: ReadonlyMap<string, PageTreeEntry> = new Map()
  #lost = false
  /** Monotonic ticket for reads and answered metadata writes; `#readShown` governs reads and `#lost`, `#pagesShown` is the save barrier for `#pages`, `#pagesRead` the last read whose pages it holds. */
  #started = 0
  #readShown = 0
  #pagesShown = 0
  #pagesRead = 0

  constructor(workspace: string) {
    this.workspace = workspace
    liveTrees.add(new WeakRef(this))
  }

  get pages(): readonly PageTreeEntry[] | undefined {
    return this.#pages
  }

  /** The entry of a page in the current copy, or undefined if the copy does not hold it. */
  page(pageId: string): PageTreeEntry | undefined {
    return this.#byId.get(pageId.toLowerCase())
  }

  /** The latest unsaved metadata queued or in flight for a page in this workspace, or undefined when none is pending. */
  pending(pageId: string): PageMetadata | undefined {
    const state = activeWrites.get(pageId.toLowerCase())
    if (state === undefined || state.workspace !== this.workspace) {
      return undefined
    }
    return (state.pending ?? state.inFlight).metadata
  }

  /** The message of the last failed metadata save on a page, or undefined when none failed or after it was cleared. */
  error(pageId: string): string | undefined {
    return this.#errors.get(pageId.toLowerCase())
  }

  /** Clears a stored save error for a page once the user leaves it after seeing the alert. */
  clearError(pageId: string): void {
    if (this.#errors.delete(pageId.toLowerCase())) {
      this.#emit()
    }
  }

  /** Whether the latest read or 401 write that answered found that the user may not read the tree: no member, or no longer signed in. */
  get lost(): boolean {
    return this.#lost
  }

  /** Calls `listener` at every change; the function it returns stops it. */
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  /**
   * Reads the tree again. Returns `'applied'` when the copy holds the pages of this read or of a newer one that answered
   * first, `'stale'` when a save that completed while the read was in flight discarded them, so the caller reads again,
   * and `'failed'` on errors or access loss. A read that fails otherwise leaves the tree as it was.
   */
  async refresh(): Promise<RefreshOutcome> {
    const read = ++this.#started
    let pages: readonly PageTreeEntry[] | undefined
    try {
      pages = (await call<Answer>('GET', `/v1/workspaces/${this.workspace}/pages`)).pages
    } catch (e) {
      // A 404, as for a workspace that does not exist, or the redirect to the sign-in
      if (!(e instanceof Response || (e instanceof ApiError && e.problem.status === 404))) {
        return 'failed'
      }
    }
    if (read < this.#readShown) {
      return this.#lost ? 'failed' : this.#pagesRead > read ? 'applied' : 'stale'
    }
    this.#readShown = read
    const nextLost = pages === undefined
    let changed = this.#lost !== nextLost
    this.#lost = nextLost
    let applied = false
    if (pages !== undefined && read >= this.#pagesShown) {
      this.#pagesShown = read
      this.#pagesRead = read
      this.#pages = pages
      this.#byId = new Map(pages.map((page) => [page.pageId.toLowerCase(), page]))
      changed = true
      applied = true
    }
    if (changed) {
      this.#emit()
    }
    if (pages === undefined) {
      return 'failed'
    }
    return applied ? 'applied' : 'stale'
  }

  /**
   * Reads the tree again until it no longer holds `pageId`, at most `tries` times `every` ms apart: Editing deletes a
   * sub-page only after it applies the deletion of its page block, so the first read may still hold it.
   */
  async refreshUntilGone(pageId: string, { tries = 10, every = 300 } = {}): Promise<void> {
    for (let i = 0; i < tries && this.page(pageId) !== undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, every))
      await this.refresh()
    }
  }

  /**
   * Saves the metadata of a page with Set title, icon, cover, and once Editing answers writes it into every live copy
   * of this workspace and drops any read started before that answer. Calls on the same page go one at a time across
   * workspace navigations, coalescing intermediate changes while a request is in flight so an older change never
   * overwrites a newer one in Editing.
   */
  setMetadata(pageId: string, metadata: PageMetadata): Promise<void> {
    const id = pageId.toLowerCase()
    const clean = cleanMetadata(metadata)
    return new Promise<void>((resolve, reject) => {
      const existing = activeWrites.get(id)
      if (existing !== undefined) {
        if (existing.pending !== undefined) {
          existing.pending.metadata = clean
          existing.pending.waiters.push({ resolve, reject })
        } else {
          existing.pending = { metadata: clean, waiters: [{ resolve, reject }] }
        }
        for (const tree of treesFor(existing.workspace)) {
          tree.#errors.delete(id)
          tree.#emit()
        }
        return
      }
      const state: PageWriteState = {
        workspace: this.workspace,
        inFlight: { metadata: clean, waiters: [{ resolve, reject }] },
      }
      activeWrites.set(id, state)
      for (const tree of treesFor(this.workspace)) {
        tree.#errors.delete(id)
        tree.#emit()
      }
      void PageTree.#drainWrites(id, state)
    })
  }

  #applySaved(pageId: string, saved: PageMetadata) {
    this.#pagesShown = ++this.#started
    this.#errors.delete(pageId)
    if (this.#pages !== undefined && this.#byId.has(pageId)) {
      const pages = this.#pages.map((entry) =>
        entry.pageId.toLowerCase() === pageId
          ? { pageId: entry.pageId, ...(entry.parentId !== undefined && { parentId: entry.parentId }), ...saved }
          : entry,
      )
      this.#pages = pages
      this.#byId = new Map(pages.map((page) => [page.pageId.toLowerCase(), page]))
    }
    this.#emit()
  }

  #setError(pageId: string, message: string) {
    this.#errors.set(pageId, message)
    this.#emit()
  }

  #markLost(pageId: string) {
    this.#errors.delete(pageId)
    this.#readShown = ++this.#started
    this.#lost = true
    this.#emit()
  }

  #emit() {
    this.#listeners.forEach((listener) => listener())
  }

  static async #drainWrites(pageId: string, state: PageWriteState): Promise<void> {
    while (true) {
      const batch = state.inFlight
      let failed: unknown
      let ok = false
      try {
        await call('PUT', `/v1/pages/${pageId}/metadata`, batch.metadata)
        ok = true
      } catch (e) {
        failed = e
      }
      const next = state.pending
      state.pending = undefined
      if (next !== undefined) {
        state.inFlight = next
      } else {
        activeWrites.delete(pageId)
      }
      if (ok) {
        for (const tree of treesFor(state.workspace)) {
          tree.#applySaved(pageId, batch.metadata)
        }
        for (const waiter of batch.waiters) {
          waiter.resolve()
        }
      } else {
        if (failed instanceof Response) {
          for (const tree of treesFor(state.workspace)) {
            tree.#markLost(pageId)
          }
        } else if (next === undefined) {
          const message = failed instanceof ApiError ? failed.message : 'Could not save the page metadata.'
          for (const tree of treesFor(state.workspace)) {
            tree.#setError(pageId, message)
          }
        }
        for (const waiter of batch.waiters) {
          waiter.reject(failed)
        }
      }
      if (next === undefined) {
        return
      }
    }
  }
}
