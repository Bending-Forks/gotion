import type { PageId } from '../domain/document.ts';
import { SubPage, type Page } from '../domain/page.ts';
import { PageExistsError, ParentDeletedError, type PageRepository } from './page-repository.ts';
import type { PagePublisher } from './root-page.ts';

/**
 * The policy *whenever a page block is inserted, create the sub-page*: the page `id` that the page
 * block holds, created by `parent`, the page whose tree holds the block. A sub-page that already
 * exists with the same parent stays as it is, as when the replay of the log finds it, or when it is
 * created meanwhile. A parent deleted meanwhile gets no sub-page: its deletion deletes its sub-pages.
 */
export async function createSubPage(pages: PageRepository, parent: Page, id: PageId): Promise<void> {
  if (isSubPageOf(await pages.get(id), parent)) return;
  try {
    await pages.add(parent.createSubPage(id));
  } catch (err) {
    if (err instanceof ParentDeletedError) return;
    if (!(err instanceof PageExistsError && isSubPageOf(await pages.get(id), parent))) throw err;
  }
}

function isSubPageOf(page: Page | undefined, parent: Page): boolean {
  return page instanceof SubPage && page.parent === parent.id;
}

/**
 * The policy *whenever a page block is deleted, delete the page as well*: the sub-page `id` that
 * the page block held. Page Deleted is published before the page is removed, so a stop in between
 * leaves the page there to be deleted again, rather than losing the event. A page already gone
 * changes nothing.
 *
 * @throws {PageError} if `id` is a root page, which no page block deletes.
 */
export async function deleteSubPage(pages: PageRepository, publisher: PagePublisher, id: PageId): Promise<void> {
  const page = await pages.get(id);
  if (!page) return;
  await publisher.pageDeleted(page.delete({ kind: 'pageBlockDeleted' }));
  await pages.remove(id);
}
