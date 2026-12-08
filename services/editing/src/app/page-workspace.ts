import type { PageId } from '../domain/document.ts';
import type { WorkspaceId } from '../domain/page.ts';
import type { PageRepository } from './page-repository.ts';

/** The query of the workspace of a page, for Discussion: undefined when the page does not exist. A page never changes workspace. */
export async function workspaceOfPage(pages: PageRepository, page: PageId): Promise<WorkspaceId | undefined> {
  return (await pages.get(page))?.workspace;
}
