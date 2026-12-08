import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import type { Operation } from '@gotion/crdt';
import type { Pool } from 'pg';
import type { SessionLog, SnapshotStore } from '../app/session-log.ts';
import { createMigratedDatabase } from './database-fixture.ts';
import { createSessionLog } from './log-store.ts';
import { createSnapshotStore } from './snapshot-store.ts';

// Integration test against a real PostgreSQL, with the migrations of Editing: TEST_DATABASE_URL names a server where the test may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

const edit = (counter: number): Operation => ({ type: 'insertText', version: 2, id: { replica: 3, counter }, at: { parent: null, side: 'right' }, text: 'ciao' });

describe('the snapshots on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  let log: SessionLog;
  let snapshots: SnapshotStore;
  let close: () => Promise<void>;

  before(async () => {
    ({ pool, close } = await createMigratedDatabase(server!));
    log = createSessionLog(pool);
    snapshots = createSnapshotStore(pool);
  });
  after(() => close());

  test('a snapshot is extended from the seq it is at, and given back with its operations in their order', async () => {
    const page = crypto.randomUUID();
    assert.equal(await snapshots.last(page), undefined);

    await snapshots.extend(page, 0, 2, [edit(1)]);
    await snapshots.extend(page, 2, 5, [edit(5), edit(9)]);

    assert.deepEqual(await snapshots.last(page), { seq: 5, operations: [edit(1), edit(5), edit(9)] });
  });

  test('an extension from a seq the snapshot is not at is refused and writes nothing', async () => {
    const page = crypto.randomUUID();
    await assert.rejects(snapshots.extend(page, 2, 3, [edit(1)]));
    await snapshots.extend(page, 0, 2, [edit(1)]);

    await assert.rejects(snapshots.extend(page, 0, 4, [edit(5)]));
    await assert.rejects(snapshots.extend(page, 1, 4, [edit(5)]));

    assert.deepEqual(await snapshots.last(page), { seq: 2, operations: [edit(1)] });
  });

  test('a snapshot of long insertions of text is encoded a slice at a time, so an ack of another page never waits long for the thread', async () => {
    const page = crypto.randomUUID();
    const size = 2 ** 19;
    const long = Array.from({ length: 16 }, (_, i): Operation => ({ type: 'insertText', version: 2, id: { replica: 3, counter: 1 + i * size }, at: { parent: null, side: 'right' }, text: 'x'.repeat(size) }));
    const delay = monitorEventLoopDelay({ resolution: 1 });

    delay.enable();
    // The timer of the histogram has to be running before the write starts, or a write that holds the thread from its first line goes unseen.
    await setTimeout(20);
    await snapshots.extend(page, 0, long.length, long);
    delay.disable();

    assert.ok(delay.max / 1e6 < 50, `the thread was held ${delay.max / 1e6} ms`);
    assert.equal((await snapshots.last(page))?.operations.length, long.length);
  });

  test('a snapshot written by version 1 of the protocol is read in the current one', async () => {
    const page = crypto.randomUUID();
    const v1 = { type: 'insertText', version: 1, id: { replica: 3, counter: 1 }, at: { parent: null, side: 'right' }, text: 'ciao' };
    await pool.query('INSERT INTO page_snapshots (page_id, seq, operations) VALUES ($1, 1, $2)', [page, JSON.stringify([v1])]);

    assert.deepEqual(await snapshots.last(page), { seq: 1, operations: [edit(1)] });
  });

  test('the pages behind are those whose log goes past their snapshot, or that have none', async () => {
    const [none, behind, current] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const page of [none, behind, current]) await log.append(page, 1, edit(1));
    await log.append(behind, 2, edit(5));
    await snapshots.extend(behind, 0, 1, [edit(1)]);
    await snapshots.extend(current, 0, 1, [edit(1)]);

    const found = new Set(await snapshots.behind());

    assert.ok(found.has(none));
    assert.ok(found.has(behind));
    assert.equal(found.has(current), false);
  });
});
