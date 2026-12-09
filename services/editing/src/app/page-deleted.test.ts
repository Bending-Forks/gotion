import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PageId } from '../domain/document.ts';
import { RootPage, SubPage, type Page, type PageDeleted } from '../domain/page.ts';
import { cascadeDeletion, type CascadePorts } from './page-deleted.ts';
import { PageExistsError, ParentDeletedError } from './page-repository.ts';

const WORKSPACE = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
const ROOT = '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41';
const EXPERIMENTS = '2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52';
const TRIAL = '3d5f7b9c-2e4a-4c6d-8f1b-1a3c5e7d9b63';
const OTHER = '4e6a8c0d-3f5b-4d7e-9a2c-2b4d6f8a0c74';

// The pages in memory as the database keeps them, a root page with Experiments under it and Trial 1 under that, and what the policy does, in order.
function fakes() {
  const root = new RootPage(ROOT, WORKSPACE);
  const experiments = root.createSubPage(EXPERIMENTS);
  const stored = new Map<PageId, Page>([root, experiments, experiments.createSubPage(TRIAL)].map((page) => [page.id, page]));
  const done: string[] = [];
  const ports: CascadePorts = {
    pages: {
      get: async (id) => stored.get(id),
      getRoot: async () => undefined,
      add: async (page) => {
        if (stored.has(page.id)) throw new PageExistsError(page);
        if (page instanceof SubPage && !stored.has(page.parent)) throw new ParentDeletedError(page);
        stored.set(page.id, page);
      },
      save: async () => true,
      remove: async (id) => void (stored.delete(id) && done.push(`remove ${id}`)),
      subPagesOf: async (id) => {
        done.push(`look for the sub-pages of ${id}`);
        return [...stored.values()].filter((page) => page instanceof SubPage && page.parent === id).map((page) => page.id);
      },
      inWorkspace: async () => [],
    },
    publisher: { pageDeleted: async ({ pageId }: PageDeleted) => void done.push(`publish Page Deleted of ${pageId}`) },
    sessions: { close: async (page) => void done.push(`close the session of ${page}`) },
    log: { drop: async (page) => void done.push(`drop the log of ${page}`) },
  };
  return { stored, ports, done };
}

test('a deleted page closes its session, deletes its sub-pages, each with its Page Deleted, and drops its log; delivered again, it repeats only what is left', async () => {
  const { stored, ports, done } = fakes();
  stored.delete(EXPERIMENTS);

  await cascadeDeletion(ports, EXPERIMENTS);

  assert.deepEqual(done, [
    `close the session of ${EXPERIMENTS}`,
    `look for the sub-pages of ${EXPERIMENTS}`,
    `publish Page Deleted of ${TRIAL}`,
    `remove ${TRIAL}`,
    `drop the log of ${EXPERIMENTS}`,
  ]);
  assert.deepEqual([...stored.keys()], [ROOT], 'the Page Deleted of Trial 1 takes the cascade a level down, through this same policy');

  done.splice(0);
  await cascadeDeletion(ports, EXPERIMENTS);
  assert.deepEqual(done, [`close the session of ${EXPERIMENTS}`, `look for the sub-pages of ${EXPERIMENTS}`, `drop the log of ${EXPERIMENTS}`]);
});

test('a page whose Page Deleted came before its removal committed is removed first, so no sub-page of it is created after the cascade looked for them', async () => {
  const { stored, ports, done } = fakes();

  await cascadeDeletion(ports, EXPERIMENTS);
  await assert.rejects(ports.pages.add(new SubPage(OTHER, WORKSPACE, EXPERIMENTS)), ParentDeletedError);

  assert.deepEqual(done.slice(0, 3), [`remove ${EXPERIMENTS}`, `close the session of ${EXPERIMENTS}`, `look for the sub-pages of ${EXPERIMENTS}`]);
  assert.deepEqual([...stored.keys()], [ROOT]);
});

test('a sub-page whose Page Deleted is not published stays, and so does the log of the deleted page, until the event is delivered again', async () => {
  const { stored, ports, done } = fakes();
  stored.delete(EXPERIMENTS);
  ports.publisher.pageDeleted = () => Promise.reject(new Error('Kafka is down'));

  await assert.rejects(cascadeDeletion(ports, EXPERIMENTS));

  assert.ok(stored.has(TRIAL));
  assert.equal(done.includes(`drop the log of ${EXPERIMENTS}`), false);
});
