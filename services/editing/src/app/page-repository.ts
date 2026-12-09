import type { PageId } from '../domain/document.ts';
import type { Page, RootPage, SubPage, WorkspaceId } from '../domain/page.ts';

/** Stores and loads the pages, whole. */
export interface PageRepository {
  /** The page of `id`, root page or sub-page, if there is one. */
  get(id: PageId): Promise<Page | undefined>;
  /** The root page of `workspace`, if it has one. */
  getRoot(workspace: WorkspaceId): Promise<RootPage | undefined>;
  /** The ids of the sub-pages of `parent`, also when `parent` itself is no longer stored. */
  subPagesOf(parent: PageId): Promise<PageId[]>;
  /** The pages of `workspace`, its root page and its sub-pages, in no order. */
  inWorkspace(workspace: WorkspaceId): Promise<Page[]>;
  /**
   * Stores a new page. Rejects with {@link PageExistsError} if a page has its id or, for a root
   * page, if its workspace already has one, as when Workspace Created is delivered again, and with
   * {@link ParentDeletedError} if it is a sub-page whose parent is no longer stored. A removal of the
   * parent that commits meanwhile waits for it, or makes it store nothing.
   */
  add(page: Page): Promise<void>;
  /** Stores the metadata of a page already stored; resolves with false, storing nothing, when the page is no longer stored. */
  save(page: Page): Promise<boolean>;
  /** Removes a page, if it is still stored. */
  remove(id: PageId): Promise<void>;
}

/** A page with the same id, or the root page of the same workspace, is already stored. */
export class PageExistsError extends Error {
  constructor(page: Page) {
    super(`page ${page.id}, or the root page of workspace ${page.workspace}, is already stored`);
    this.name = 'PageExistsError';
  }
}

/**
 * The parent of a new sub-page is no longer stored: it was deleted, and the cascade of its deletion
 * may already have looked for its sub-pages, so this one is not created.
 */
export class ParentDeletedError extends Error {
  constructor(page: SubPage) {
    super(`sub-page ${page.id} is not stored, since its parent ${page.parent} no longer is`);
    this.name = 'ParentDeletedError';
  }
}
