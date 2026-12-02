import { RootPage, type PageDeleted, type WorkspaceId } from '../domain/page.ts';
import type { PageRepository } from './page-repository.ts';

/** Publishes the events of the pages to the other contexts. */
export interface PagePublisher {
  /** Resolves once the event is published. */
  pageDeleted(event: PageDeleted): Promise<void>;
}

/**
 * The policy *whenever a workspace is created, create its root page*. A workspace that already
 * has one keeps it, as when Workspace Created is delivered again: the database also refuses a
 * second one, should two deliveries run at once.
 */
export async function createRootPage(pages: PageRepository, workspace: WorkspaceId): Promise<void> {
  if (await pages.getRoot(workspace)) return;
  await pages.add(new RootPage(crypto.randomUUID(), workspace));
}

/**
 * The policy *whenever a workspace is deleted, delete its root page*: the page is removed and
 * Page Deleted published, which the deletion of what the page holds follows. A workspace whose
 * root page is already gone changes nothing.
 */
export async function deleteRootPage(pages: PageRepository, publisher: PagePublisher, workspace: WorkspaceId): Promise<void> {
  const root = await pages.getRoot(workspace);
  if (!root) return;
  const deleted = root.delete({ kind: 'workspaceDeleted', workspace });
  await pages.remove(root.id);
  await publisher.pageDeleted(deleted);
}
