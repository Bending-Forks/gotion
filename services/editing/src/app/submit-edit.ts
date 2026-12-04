import type { Operation } from '../domain/document.ts';
import { UUID } from '../domain/page.ts';
import { PageBlockTreeError } from '../domain/page-block-tree.ts';
import type { PageRepository } from './page-repository.ts';

/**
 * The precondition of Submit edit on the pages, which the Page Block Tree cannot see: a page block
 * holds a page that does not exist yet, in any workspace, since its Block Inserted creates that page
 * and its Block Deleted deletes it. A sub-page that is not a UUID is left to the tree, which refuses
 * it.
 *
 * @throws {PageBlockTreeError} if the page block holds a page that exists.
 */
export async function checkNewSubPage(pages: PageRepository, operation: Operation): Promise<void> {
  if (operation.type !== 'insertBlock' || operation.content.type !== 'pageBlock' || !UUID.test(operation.content.subPage)) return;
  if (await pages.get(operation.content.subPage)) throw new PageBlockTreeError('a page block must hold a page that does not exist yet');
}
