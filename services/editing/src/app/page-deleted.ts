import type { PageId } from '../domain/document.ts';
import type { PageRepository } from './page-repository.ts';
import type { PagePublisher } from './root-page.ts';
import type { SessionLog } from './session-log.ts';
import { deleteSubPage } from './sub-page.ts';

/** Closes the session of a deleted page on the instance of Editing that holds it, whichever that is. */
export interface SessionClosing {
  /** Resolves once the closing is sent; the instance of the page closes the session once it gets it. */
  close(page: PageId): Promise<void>;
}

export type CascadePorts = { pages: PageRepository; publisher: PagePublisher; sessions: SessionClosing; log: Pick<SessionLog, 'drop'> };

/**
 * The policies on Page Deleted, which Editing reads from its own topic: *when a page is deleted,
 * close its editing session and notify its participants*, then *whenever a page block is deleted,
 * delete the page as well* for each sub-page of the page, and *whenever a page is deleted, delete
 * its block tree*. Each sub-page is deleted on its own, with a Page Deleted of its own, which takes
 * the cascade a level down through this same policy.
 *
 * The policy that deleted the page publishes Page Deleted before its removal commits, so the page
 * may still be there: it is removed first, and once that commits no sub-page of it can be created,
 * so the sub-pages found next are all of them, those whose page blocks are no longer in its tree
 * included. A failure leaves the event to be delivered again, which repeats only what is left.
 */
export async function cascadeDeletion({ pages, publisher, sessions, log }: CascadePorts, page: PageId): Promise<void> {
  await pages.remove(page);
  await sessions.close(page);
  await Promise.all((await pages.subPagesOf(page)).map((subPage) => deleteSubPage(pages, publisher, subPage)));
  await log.drop(page);
}
