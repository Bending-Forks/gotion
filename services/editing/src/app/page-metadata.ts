import type { PageId } from '../domain/document.ts';
import type { PageMetadata, PageMetadataChanged } from '../domain/page.ts';
import type { AccessLookupService, UserId } from './access.ts';
import type { PageRepository } from './page-repository.ts';

/** The page does not exist, or the user is no member of its workspace: the two are told alike, so the refusal reveals no page. */
export class PageNotFoundError extends Error {
  constructor(page: PageId) {
    super(`page ${page} does not exist, or the user is no member of its workspace`);
    this.name = 'PageNotFoundError';
  }
}

/** The user is a member of the workspace of the page with a role that may only read its content. */
export class ReadOnlyError extends Error {
  constructor(user: UserId, page: PageId) {
    super(`user ${user} may only read page ${page}`);
    this.name = 'ReadOnlyError';
  }
}

/**
 * Set title, icon, cover: replaces the metadata of a page for a user whose role may change its
 * content. It rejects with {@link PageNotFoundError}, {@link ReadOnlyError}, the
 * `RolesUnavailableError` of the lookup when the role cannot be told, or the `PageError` of a page
 * whose rules the metadata breaks; in each case the page does not change.
 */
export async function setPageMetadata(pages: PageRepository, access: AccessLookupService, user: UserId, id: PageId, metadata: PageMetadata): Promise<PageMetadataChanged> {
  const page = await pages.get(id);
  if (!page) throw new PageNotFoundError(id);
  if (!(await access.canChange(user, page.workspace))) {
    if (await access.canRead(user, page.workspace)) throw new ReadOnlyError(user, id);
    throw new PageNotFoundError(id);
  }
  const changed = page.setMetadata(metadata);
  await pages.save(page);
  return changed;
}
