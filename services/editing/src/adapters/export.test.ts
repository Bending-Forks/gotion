import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Operation } from '@gotion/crdt';
import Fastify from 'fastify';
import { unzipSync } from 'fflate';
import { RolesUnavailableError } from '../app/access.ts';
import { RootPage } from '../domain/page.ts';
import { createMigratedDatabase } from './database-fixture.ts';
import { registerExport } from './export.ts';
import { createExportReader } from './export-store.ts';
import { createSessionLog } from './log-store.ts';
import { createPageRepository } from './page-store.ts';
import { createSnapshotStore } from './snapshot-store.ts';

const user = crypto.randomUUID();
const workspace = crypto.randomUUID();
const root = new RootPage(crypto.randomUUID(), workspace, { title: 'Notebook' });
const child = root.createSubPage(crypto.randomUUID());
const url = `/v1/workspaces/${workspace.toUpperCase()}/export`;
const headers = { 'x-user-id': user.toUpperCase() };
const block: Operation = {
  type: 'insertBlock', version: 2, id: { replica: 1, counter: 1 },
  at: { parent: null, side: 'right' }, place: { parent: null, key: 'a0' },
  content: { type: 'text' },
};
const link: Operation = { ...block, content: { type: 'pageBlock', subPage: child.id } };

test('refuses before reading even the tree when the caller cannot export', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let permission: boolean | undefined | Error;
  let reads = 0;
  registerExport(app, {
    async mayExport(u, w) {
      assert.deepEqual([u, w], [user, workspace]);
      if (permission instanceof Error) throw permission;
      return permission;
    },
    async inWorkspace() { reads++; return [root]; },
    async operations() { reads++; return []; },
  });
  assert.equal((await app.inject({ url })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/workspaces/invalid/export', headers })).statusCode, 400);
  for (const [grant, status] of [[false, 403], [undefined, 404], [new RolesUnavailableError(user, workspace), 503]] as const) {
    permission = grant;
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, status);
    assert.equal(response.json().status, status);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.equal(response.headers['content-disposition'], undefined);
  }
  assert.equal(reads, 0);
});

test('a tree still being created or a page link outside the workspace never yields an attachment', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let empty = true;
  registerExport(app, {
    mayExport: async () => true,
    inWorkspace: async () => empty ? [] : [root],
    operations: async () => [link],
  });
  for (const missing of [true, false]) {
    empty = missing;
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers['content-disposition'], undefined);
    assert.equal(response.json().status, 503);
  }
});

test('a deletion during download breaks the response before the ZIP directory', { timeout: 5000 }, async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const deleted = Promise.withResolvers<undefined>();
  registerExport(app, {
    mayExport: async () => true,
    inWorkspace: async () => [child, root],
    operations: async page => page === root ? [link] : deleted.promise,
  });
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const response = await fetch(base + url, { headers });
  assert.equal(response.status, 200);
  deleted.resolve(undefined);
  await assert.rejects(response.arrayBuffer(), TypeError);
});

test('cancelling the download stops the traversal after the current read', { timeout: 5000 }, async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const closed = Promise.withResolvers<void>();
  app.addHook('onRequest', async (_, reply) => {
    reply.raw.once('close', () => closed.resolve());
  });
  const grandchild = child.createSubPage(crypto.randomUUID());
  const pending = Promise.withResolvers<Operation[]>();
  const started = Promise.withResolvers<void>();
  const read: string[] = [];
  registerExport(app, {
    mayExport: async () => true,
    inWorkspace: async () => [root, child, grandchild],
    async operations(page) {
      read.push(page.id);
      if (page === root) return [link];
      started.resolve();
      return pending.promise;
    },
  });
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const response = await fetch(base + url, { headers });
  await started.promise;
  await response.body!.cancel();
  await closed.promise;
  pending.resolve([{ ...link, content: { type: 'pageBlock', subPage: grandchild.id } }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(read, [root.id, child.id]);
});

const server = process.env.TEST_DATABASE_URL;
test('downloads the snapshot and committed tail, a page without a snapshot and an empty page without writing', { skip: !server }, async (t) => {
  const { pool, close } = await createMigratedDatabase(server!);
  t.after(close);
  const pages = createPageRepository(pool);
  const log = createSessionLog(pool);
  const snapshots = createSnapshotStore(pool);
  const empty = child.createSubPage(crypto.randomUUID());
  for (const page of [root, child, empty, new RootPage(crypto.randomUUID(), crypto.randomUUID())]) await pages.add(page);
  await log.append(root.id, 1, link);
  await log.append(child.id, 1, block);
  await snapshots.extend(child.id, 0, 1, [block]);
  const edit: Operation = { type: 'insertText', version: 2, id: { replica: 1, counter: 2 }, at: { parent: block.id, side: 'right' }, text: 'After' };
  await log.append(child.id, 2, edit);
  await log.append(child.id, 3, { ...link, id: { replica: 1, counter: 7 }, at: { parent: { replica: 1, counter: 6 }, side: 'right' }, place: { parent: null, key: 'a1' }, content: { type: 'pageBlock', subPage: empty.id } });

  const state = () => Promise.all(['pages', 'session_log', 'page_snapshots', 'page_snapshot_parts', 'replicas'].map(async table => (await pool.query(`SELECT * FROM ${table} ORDER BY 1, 2`)).rows));
  const before = await state();
  const app = Fastify();
  t.after(() => app.close());
  const reader = createExportReader(pool);
  registerExport(app, { ...reader, mayExport: async () => true });
  const response = await app.inject({ url, headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/zip');
  assert.equal(response.headers['content-disposition'], `attachment; filename="workspace-${workspace}.zip"`);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  const files = unzipSync(response.rawPayload);
  assert.deepEqual(Object.keys(files), [root, child, empty].map(page => page.id + '.md'));
  const read = (id: string) => new TextDecoder().decode(files[id + '.md']);
  assert.ok(read(root.id).includes(`[Untitled](${child.id}.md)`));
  assert.ok(read(child.id).includes('After'));
  assert.ok(read(child.id).includes(`[Untitled](${empty.id}.md)`));
  assert.equal(read(empty.id).trim(), '# Untitled');
  assert.deepEqual(await state(), before);
  assert.equal(pool.idleCount, pool.totalCount);
  const renamed = root.createSubPage(child.id);
  renamed.setMetadata({ title: 'Renamed' });
  assert.equal(await reader.operations(renamed), undefined);
  assert.equal(await reader.operations(new RootPage(root.id, crypto.randomUUID(), root.metadata)), undefined);
  await pages.remove(root.id);
  assert.equal(await reader.operations(root), undefined);
});
