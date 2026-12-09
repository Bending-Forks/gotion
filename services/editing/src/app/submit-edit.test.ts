import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation, PageId } from '../domain/document.ts';
import { RootPage, SubPage, type Page } from '../domain/page.ts';
import { PageBlockTreeError } from '../domain/page-block-tree.ts';
import type { PageRepository } from './page-repository.ts';
import { checkNewSubPage } from './submit-edit.ts';

const workspace = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
const otherWorkspace = '0b8e4d2a-7c1f-4e3b-a9d6-5f2c8e1a7b30';
const root = new RootPage('1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41', workspace);
const otherRoot = new RootPage('2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52', otherWorkspace);
const sub = new SubPage('3d5f7b9c-2e4a-4c6d-8f1b-1a3c5e7d9b63', workspace, root.id);
const newPage = '4e6a8c0d-3f5b-4d7e-9a2c-2b4d6f8e0c74';

// The pages in memory, with the ids they were asked for.
function pages(...stored: Page[]) {
  const asked: PageId[] = [];
  const repository: PageRepository = {
    get: async (id) => {
      asked.push(id);
      return stored.find((page) => page.id === id);
    },
    getRoot: async () => undefined,
    add: async () => {},
    save: async () => true,
    remove: async () => {},
    subPagesOf: async () => [],
    inWorkspace: async () => [],
  };
  return { repository, asked };
}

const insertPageBlock = (subPage: string): Operation => ({
  type: 'insertBlock',
  version: 2,
  id: { replica: 1, counter: 9 },
  at: { parent: null, side: 'right' },
  place: { parent: null, key: 'a0' },
  content: { type: 'pageBlock', subPage },
});

test('a page block whose sub-page is a page that exists, in its workspace or in another, is refused', async () => {
  const { repository } = pages(root, otherRoot, sub);
  for (const page of [root, otherRoot, sub]) {
    await assert.rejects(checkNewSubPage(repository, insertPageBlock(page.id)), PageBlockTreeError);
  }
});

test('a page block with a new sub-page passes, and any other operation without asking the pages', async () => {
  const { repository, asked } = pages(root);
  await checkNewSubPage(repository, insertPageBlock(newPage));
  await checkNewSubPage(repository, { type: 'insertText', version: 2, id: { replica: 1, counter: 9 }, at: { parent: null, side: 'right' }, text: 'a' });
  await checkNewSubPage(repository, insertPageBlock('workspace-1/page-2'));

  assert.deepEqual(asked, [newPage], 'a sub-page that is not a UUID is left to the tree, which refuses it');
});
