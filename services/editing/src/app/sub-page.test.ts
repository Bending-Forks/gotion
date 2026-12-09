import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PageId } from '../domain/document.ts';
import { PageError, RootPage, SubPage, type Page, type PageDeleted } from '../domain/page.ts';
import { PageExistsError, ParentDeletedError, type PageRepository } from './page-repository.ts';
import { createSubPage, deleteSubPage } from './sub-page.ts';

const WORKSPACE = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
const ROOT = '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41';
const SUB = '2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52';
const OTHER = '3d5f7b9c-2e4a-4c6d-8f1b-1a3c5e7d9b63';

// The pages in memory, refusing a page with the id of another, and a sub-page whose parent is gone, as the database does, and the events published.
function fakes() {
  const root = new RootPage(ROOT, WORKSPACE);
  const stored = new Map<PageId, Page>([[ROOT, root]]);
  const pages: PageRepository = {
    get: async (id) => stored.get(id),
    getRoot: async () => root,
    add: async (page) => {
      if (stored.has(page.id)) throw new PageExistsError(page);
      if (page instanceof SubPage && !stored.has(page.parent)) throw new ParentDeletedError(page);
      stored.set(page.id, page);
    },
    subPagesOf: async (id) => [...stored.values()].filter((page) => page instanceof SubPage && page.parent === id).map((page) => page.id),
    inWorkspace: async () => [],
    save: async () => true,
    remove: async (id) => void stored.delete(id),
  };
  const published: PageDeleted[] = [];
  const publisher = { pageDeleted: async (event: PageDeleted) => void published.push(event) };
  return { root, stored, pages, publisher, published };
}

test('inserting a page block creates its sub-page, with the page of the block as parent and in its workspace, once', async () => {
  const { root, stored, pages } = fakes();

  await createSubPage(pages, root, SUB);
  await createSubPage(pages, root, SUB);

  const sub = stored.get(SUB);
  assert.ok(sub instanceof SubPage);
  assert.equal(sub.parent, ROOT);
  assert.equal(sub.workspace, WORKSPACE);
  assert.equal(stored.size, 2);
});

test('a sub-page created meanwhile with the same parent counts as created; one with another parent does not', async () => {
  const { root, stored, pages } = fakes();
  // Another creation commits between the lookup and the insertion.
  const racing = (page: Page): PageRepository => ({ ...pages, get: async (id) => (id === page.id && !stored.has(id) ? (stored.set(id, page), undefined) : stored.get(id)) });

  await createSubPage(racing(root.createSubPage(SUB)), root, SUB);
  assert.equal((stored.get(SUB) as SubPage).parent, ROOT);

  await assert.rejects(createSubPage(racing(new SubPage(OTHER, WORKSPACE, SUB)), root, OTHER), PageExistsError);
});

test('a page block inserted in a page deleted meanwhile creates no sub-page', async () => {
  const { root, stored, pages } = fakes();
  stored.delete(ROOT);

  await createSubPage(pages, root, SUB);

  assert.equal(stored.has(SUB), false);
});

test('deleting a page block publishes Page Deleted of its sub-page, then removes it; a sub-page already gone changes nothing', async () => {
  const { root, stored, pages, published } = fakes();
  await createSubPage(pages, root, SUB);
  const removedAfterPublishing: boolean[] = [];
  const publisher = { pageDeleted: async (event: PageDeleted) => void (published.push(event), removedAfterPublishing.push(!stored.has(SUB))) };

  await deleteSubPage(pages, publisher, SUB);
  await deleteSubPage(pages, publisher, SUB);

  assert.equal(stored.has(SUB), false);
  assert.deepEqual(published, [{ pageId: SUB }]);
  assert.deepEqual(removedAfterPublishing, [false], 'the page is still there when Page Deleted goes out');
});

test('a sub-page whose Page Deleted is not published stays', async () => {
  const { root, stored, pages } = fakes();
  await createSubPage(pages, root, SUB);

  await assert.rejects(deleteSubPage(pages, { pageDeleted: () => Promise.reject(new Error('Kafka is down')) }, SUB));

  assert.ok(stored.has(SUB));
});

test('the root page is never deleted as the sub-page of a page block', async () => {
  const { stored, pages, publisher, published } = fakes();

  await assert.rejects(deleteSubPage(pages, publisher, ROOT), PageError);

  assert.ok(stored.has(ROOT));
  assert.deepEqual(published, []);
});
