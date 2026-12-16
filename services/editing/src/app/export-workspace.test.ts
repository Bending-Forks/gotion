import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation } from '../domain/document.ts';
import { RootPage } from '../domain/page.ts';
import { exportWorkspace, IncompleteWorkspaceError, type ExportSource } from './export-workspace.ts';

const workspace = crypto.randomUUID();
const user = crypto.randomUUID();
const root = new RootPage(crypto.randomUUID(), workspace);
const child = root.createSubPage(crypto.randomUUID());
const link: Operation = {
  type: 'insertBlock', version: 2, id: { replica: 1, counter: 1 },
  at: { parent: null, side: 'right' }, place: { parent: null, key: 'a0' },
  content: { type: 'pageBlock', subPage: child.id },
};

async function read(changes: Partial<ExportSource>) {
  const result = await exportWorkspace({
    mayExport: async () => true,
    inWorkspace: async () => [root, child],
    operations: async page => page === root ? [link] : [],
    ...changes,
  }, user, workspace);
  assert.ok(result);
  for await (const document of result.documents) assert.ok(document.page);
}

test('rejects a page from a different workspace before requesting content', async () => {
  const foreign = new RootPage(crypto.randomUUID(), crypto.randomUUID());
  await assert.rejects(read({ inWorkspace: async () => [root, foreign], operations: async () => assert.fail() }), IncompleteWorkspaceError);
});

test('rejects orphaned pages and links that no longer belong to their parent', async () => {
  await assert.rejects(read({ operations: async () => [] }), IncompleteWorkspaceError);
  const other = new RootPage(crypto.randomUUID(), workspace);
  await assert.rejects(read({ inWorkspace: async () => [root, other.createSubPage(child.id)] }), IncompleteWorkspaceError);
});

test('stopping after the root never reads the content of its sub-page', async () => {
  const result = await exportWorkspace({
    mayExport: async () => true,
    inWorkspace: async () => [child, root],
    operations: async page => {
      assert.equal(page, root);
      return [link];
    },
  }, user, workspace);
  assert.ok(result);
  const first = await result.documents.next();
  assert.ok(!first.done);
  assert.equal(first.value.page, root);
  await result.documents.return();
});
