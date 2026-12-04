import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { Pool } from 'pg';
import { PageExistsError, type PageRepository } from '../app/page-repository.ts';
import { RootPage, SubPage } from '../domain/page.ts';
import { createPageRepository } from './page-store.ts';
import { migrate } from './postgres.ts';
import { createTestDatabase } from './database-fixture.ts';

// Integration test against a real PostgreSQL, with the migrations of Editing: TEST_DATABASE_URL names a server where the test may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

describe('the pages on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  // Undefined when before failed halfway, so after still drops what it created.
  let pool: Pool | undefined;
  let pages: PageRepository;
  let drop: (() => Promise<void>) | undefined;

  before(async () => {
    let url: string;
    ({ url, drop } = await createTestDatabase(server!));
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    await migrate(url, fileURLToPath(new URL('../../migrations', import.meta.url)), silent);
    pool = new Pool({ connectionString: url });
    pages = createPageRepository(pool);
  });
  after(async () => {
    try {
      await pool?.end();
    } finally {
      await drop?.();
    }
  });

  test('a root page and its sub-page load in the form they were stored in, with their metadata', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    const sub = root.createSubPage(crypto.randomUUID());
    sub.setMetadata({ title: 'Lab notes', icon: 'FlaskConical', cover: 'https://example.com/cover.png' });
    await pages.add(root);
    await pages.add(sub);

    const loadedRoot = await pages.get(root.id);
    const loadedSub = await pages.get(sub.id);
    assert.ok(loadedRoot instanceof RootPage);
    assert.deepEqual([loadedRoot.workspace, loadedRoot.metadata], [root.workspace, { title: '' }]);
    assert.ok(loadedSub instanceof SubPage);
    assert.deepEqual([loadedSub.workspace, loadedSub.parent, loadedSub.metadata], [root.workspace, root.id, sub.metadata]);
    assert.equal((await pages.getRoot(root.workspace))?.id, root.id);
  });

  test('a second root page of the same workspace is refused', async () => {
    const workspace = crypto.randomUUID();
    const first = new RootPage(crypto.randomUUID(), workspace);
    await pages.add(first);

    await assert.rejects(pages.add(new RootPage(crypto.randomUUID(), workspace)), PageExistsError);
    assert.equal((await pages.getRoot(workspace))?.id, first.id);
    await pages.add(first.createSubPage(crypto.randomUUID()));
  });

  test('a page with the id of a stored page is refused', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    const sub = root.createSubPage(crypto.randomUUID());
    await pages.add(root);
    await pages.add(sub);

    await assert.rejects(pages.add(root.createSubPage(sub.id)), PageExistsError);
  });

  test('saving a page stores its new metadata, and the icon and cover it left out are removed', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    root.setMetadata({ title: 'Lab notes', icon: 'FlaskConical', cover: 'https://example.com/cover.png' });
    await pages.add(root);

    root.setMetadata({ title: 'Notes' });
    assert.equal(await pages.save(root), true);
    assert.deepEqual((await pages.get(root.id))?.metadata, { title: 'Notes' });
  });

  test('saving a page that is no longer stored stores nothing and says so', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    await pages.add(root);
    await pages.remove(root.id);

    assert.equal(await pages.save(root), false);
    assert.equal(await pages.get(root.id), undefined);
  });

  test('a removed page is gone, and removing it again does nothing', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    await pages.add(root);

    await pages.remove(root.id);
    await pages.remove(root.id);
    assert.equal(await pages.get(root.id), undefined);
    assert.equal(await pages.getRoot(root.workspace), undefined);
  });
});
