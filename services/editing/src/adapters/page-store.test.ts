import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Pool } from 'pg';
import { PageExistsError, ParentDeletedError, type PageRepository } from '../app/page-repository.ts';
import { RootPage, SubPage } from '../domain/page.ts';
import { createPageRepository } from './page-store.ts';
import { createMigratedDatabase } from './database-fixture.ts';

// Integration test against a real PostgreSQL, with the migrations of Editing: TEST_DATABASE_URL names a server where the test may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

describe('the pages on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  // Undefined when before failed halfway, so after still drops what it created.
  let pool: Pool | undefined;
  let pages: PageRepository;
  let close: (() => Promise<void>) | undefined;

  before(async () => {
    ({ pool, close } = await createMigratedDatabase(server!));
    pages = createPageRepository(pool);
  });
  after(() => close?.());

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

  test('the sub-pages of a page are the pages whose parent it is, also once the page is removed', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    const sub = root.createSubPage(crypto.randomUUID());
    await pages.add(root);
    await pages.add(sub);
    await pages.add(sub.createSubPage(crypto.randomUUID()));

    assert.deepEqual(await pages.subPagesOf(root.id), [sub.id]);
    await pages.remove(root.id);
    assert.deepEqual(await pages.subPagesOf(root.id), [sub.id]);
  });

  test('the pages of a workspace are its root page and every page under it, with their parents and metadata, and none of another workspace', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    const sub = root.createSubPage(crypto.randomUUID());
    sub.setMetadata({ title: 'Lab notes', icon: 'FlaskConical' });
    const nested = sub.createSubPage(crypto.randomUUID());
    for (const page of [root, sub, nested, new RootPage(crypto.randomUUID(), crypto.randomUUID())]) await pages.add(page);

    // A Map, since the pages come in no order
    const tree = new Map((await pages.inWorkspace(root.workspace)).map((page) => [page.id, [page instanceof SubPage ? page.parent : null, page.metadata]]));
    assert.deepEqual(
      tree,
      new Map([
        [root.id, [null, { title: '' }]],
        [sub.id, [root.id, sub.metadata]],
        [nested.id, [sub.id, { title: '' }]],
      ]),
    );
    assert.deepEqual(await pages.inWorkspace(crypto.randomUUID()), []);
  });

  test('a sub-page whose parent is no longer stored is refused, and stores nothing', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    const sub = root.createSubPage(crypto.randomUUID());
    await pages.add(root);
    await pages.remove(root.id);

    await assert.rejects(pages.add(sub), ParentDeletedError);
    assert.equal(await pages.get(sub.id), undefined);
  });

  test('a sub-page and the removal of its parent, at the same time: the second waits for the first, so the sub-page is either found among the sub-pages after the removal or not stored', async () => {
    const root = new RootPage(crypto.randomUUID(), crypto.randomUUID());
    const first = root.createSubPage(crypto.randomUUID());
    const second = root.createSubPage(crypto.randomUUID());
    await pages.add(root);
    const tx = await pool!.connect();
    const settled = (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(resolve, 200, false))]);
    try {
      await tx.query('BEGIN');
      await createPageRepository(tx).add(first);
      const removal = pages.remove(root.id);
      assert.equal(await settled(removal), false, 'the removal waits for the sub-page');
      await tx.query('COMMIT');
      await removal;
      assert.deepEqual(await pages.subPagesOf(root.id), [first.id]);

      const other = new RootPage(crypto.randomUUID(), crypto.randomUUID());
      await pages.add(other);
      const late = other.createSubPage(second.id);
      await tx.query('BEGIN');
      await createPageRepository(tx).remove(other.id);
      const adding = pages.add(late);
      assert.equal(await settled(adding.catch(() => {})), false, 'the sub-page waits for the removal');
      await tx.query('COMMIT');
      await assert.rejects(adding, ParentDeletedError);
      assert.deepEqual(await pages.subPagesOf(other.id), []);
    } finally {
      tx.release();
    }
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
