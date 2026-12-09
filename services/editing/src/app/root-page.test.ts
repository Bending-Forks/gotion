import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PageId } from '../domain/document.ts';
import { RootPage, type Page, type PageDeleted } from '../domain/page.ts';
import { PageExistsError, type PageRepository } from './page-repository.ts';
import { createRootPage, deleteRootPage, type PagePublisher } from './root-page.ts';

const workspace = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';

// The pages in memory, refusing a second root page of a workspace as the database does, and the events published.
function fakes() {
  const stored = new Map<PageId, Page>();
  const roots = () => [...stored.values()].filter((p): p is RootPage => p instanceof RootPage);
  const pages: PageRepository = {
    get: async (id) => stored.get(id),
    getRoot: async (w) => roots().find((p) => p.workspace === w),
    add: async (page) => {
      if (stored.has(page.id) || (page instanceof RootPage && roots().some((p) => p.workspace === page.workspace))) throw new PageExistsError(page);
      stored.set(page.id, page);
    },
    save: async () => true,
    remove: async (id) => void stored.delete(id),
    subPagesOf: async () => [],
    inWorkspace: async () => [],
  };
  const published: PageDeleted[] = [];
  const publisher: PagePublisher = { pageDeleted: async (event) => void published.push(event) };
  return { pages, publisher, roots, published };
}

test('a workspace gets exactly one root page, however many times it is created', async () => {
  const { pages, roots } = fakes();
  await createRootPage(pages, workspace);
  await createRootPage(pages, workspace);

  assert.equal(roots().length, 1);
  assert.equal(roots()[0]!.workspace, workspace);
  assert.match(roots()[0]!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('deleting a workspace removes its root page and publishes Page Deleted, once', async () => {
  const { pages, publisher, roots, published } = fakes();
  await createRootPage(pages, workspace);
  const root = roots()[0]!;

  await deleteRootPage(pages, publisher, workspace);
  await deleteRootPage(pages, publisher, workspace);

  assert.deepEqual(roots(), []);
  assert.deepEqual(published, [{ pageId: root.id }]);
});

test('deleting a workspace with no root page changes nothing', async () => {
  const { pages, publisher, published } = fakes();
  await deleteRootPage(pages, publisher, workspace);
  assert.deepEqual(published, []);
});
