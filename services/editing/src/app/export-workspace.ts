import type { Operation, PageId } from '../domain/document.ts';
import { PageBlockTree } from '../domain/page-block-tree.ts';
import { RootPage, SubPage, type Page, type WorkspaceId } from '../domain/page.ts';
import type { UserId } from './access.ts';

export interface ExportSource {
  /** True for an Admin, false for another member, undefined for a non-member. Rejects if the check fails. */
  mayExport(user: UserId, workspace: WorkspaceId): Promise<boolean | undefined>;
  inWorkspace(workspace: WorkspaceId): Promise<Page[]>;
  /** Snapshot and committed tail from one read of the page, or undefined if the page no longer matches. */
  operations(page: Page): Promise<Operation[] | undefined>;
}

export class IncompleteWorkspaceError extends Error {
  override name = 'IncompleteWorkspaceError';
}

/** Check the caller before reading even the titles. The local permission to change a page is insufficient. */
export async function exportWorkspace(source: ExportSource, user: UserId, workspace: WorkspaceId) {
  const allowed = await source.mayExport(user, workspace);
  if (allowed !== true) return allowed;
  const tree = await source.inWorkspace(workspace);
  const root = tree.find(page => page instanceof RootPage);
  if (!root || tree.some(page => page.workspace !== workspace)) throw new IncompleteWorkspaceError();
  const pages = new Map(tree.map(page => [page.id, page]));
  return { pages, documents: documents(source, root, pages) };
}

// Follow only links from the root, and require every page to be reached exactly once. A page block
// and its sub-page can appear or disappear in separate commits. Never finish an archive in that gap.
async function* documents(source: ExportSource, root: Page, pages: ReadonlyMap<PageId, Page>) {
  const pending = new Set([root]);
  for (const page of pending) {
    const operations = await source.operations(page);
    if (!operations) throw new IncompleteWorkspaceError();
    const blocks = PageBlockTree.restore(page.id, operations).blocks();
    const remaining = [...blocks];
    while (remaining.length) {
      const { content, children } = remaining.pop()!;
      for (const child of children) remaining.push(child);
      if (content.type !== 'pageBlock') continue;
      const target = pages.get(content.subPage);
      if (!(target instanceof SubPage) || target.parent !== page.id || pending.has(target)) throw new IncompleteWorkspaceError();
      pending.add(target);
    }
    yield { page, blocks };
  }
  if (pending.size !== pages.size) throw new IncompleteWorkspaceError();
}
