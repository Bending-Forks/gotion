import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { decodeOperation, PROTOCOL_VERSION, type Operation } from '@gotion/crdt';
import { Client, Pool } from 'pg';
import { LogExtendedError, SubPageTakenError, type SessionLog } from '../app/session-log.ts';
import type { ReplicaRegistry } from '../app/session.ts';
import { createSessionLog } from './log-store.ts';
import { createReplicaRegistry } from './replica-store.ts';
import { migrate } from './postgres.ts';
import { createTestDatabase } from './database-fixture.ts';

// Integration test against a real PostgreSQL, with the migrations of Editing: TEST_DATABASE_URL names a server where the test may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

const pageBlock = (counter: number, subPage: string): Operation => ({
  type: 'insertBlock',
  version: 2,
  id: { replica: 3, counter },
  at: { parent: null, side: 'right' },
  place: { parent: null, key: 'a0' },
  content: { type: 'pageBlock', subPage },
});
const edit = (counter: number): Operation => ({ type: 'insertText', version: 2, id: { replica: 3, counter }, at: { parent: null, side: 'right' }, text: 'ciao' });

describe('the session log on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  let url: string;
  let pool: Pool;
  let log: SessionLog;
  let replicas: ReplicaRegistry;
  let drop: () => Promise<void>;

  before(async () => {
    ({ url, drop } = await createTestDatabase(server!));
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    await migrate(url, fileURLToPath(new URL('../../migrations', import.meta.url)), silent);
    pool = new Pool({ connectionString: url });
    log = createSessionLog(pool);
    replicas = createReplicaRegistry(pool);
  });
  after(async () => {
    await pool.end();
    await drop();
  });

  test('a second operation with the same seq of a page is refused', async () => {
    const page = crypto.randomUUID();
    await log.append(page, 1, edit(1));

    await assert.rejects(log.append(page, 1, edit(2)), LogExtendedError);

    const { rows } = await pool.query('SELECT seq, operation FROM session_log WHERE page_id = $1', [page]);
    assert.deepEqual(rows.map((r) => [r.seq, decodeOperation(r.operation)]), [['1', edit(1)]]);
    await log.append(crypto.randomUUID(), 1, edit(2));
  });

  test('an append is committed, with the version of the protocol, once it resolves', async () => {
    const page = crypto.randomUUID();
    await log.append(page, 1, edit(1));

    // A connection outside the pool sees only committed rows: the pool could hand back the very connection of the append.
    const reader = new Client(url);
    await reader.connect();
    const { rows } = await reader.query("SELECT operation->'version' AS version FROM session_log WHERE page_id = $1 AND seq = 1", [page]);
    await reader.end();
    assert.deepEqual(rows, [{ version: PROTOCOL_VERSION }]);
  });

  test('the last seq of a page is 0 until its first append', async () => {
    const page = crypto.randomUUID();
    assert.equal(await log.lastSeq(page), 0);
    await log.append(page, 1, edit(1));
    await log.append(page, 2, edit(2));
    assert.equal(await log.lastSeq(page), 2);
  });

  test('reads the operations of a page after a seq, in order, decoded, and finds one by its id', async () => {
    const page = crypto.randomUUID();
    for (const counter of [1, 5, 9]) await log.append(page, (counter + 3) / 4, edit(counter));
    await log.append(crypto.randomUUID(), 1, edit(5));

    assert.deepEqual(await log.after(page, 1), [
      { seq: 2, operation: edit(5) },
      { seq: 3, operation: edit(9) },
    ]);
    assert.deepEqual(await log.find(page, { replica: 3, counter: 5 }), { seq: 2, operation: edit(5) });
    assert.equal(await log.find(page, { replica: 4, counter: 5 }), undefined);
    assert.equal(await log.find(page, { replica: 2 ** 40, counter: 5 }), undefined, 'a number no replica has');
  });

  test('the append of a page block claims its sub-page: a second claim, from any page, is refused with nothing appended', async () => {
    const page = crypto.randomUUID();
    const other = crypto.randomUUID();
    const subPage = crypto.randomUUID();
    await log.append(page, 1, pageBlock(1, subPage));

    await assert.rejects(log.append(other, 1, pageBlock(2, subPage)), SubPageTakenError);
    await assert.rejects(log.append(page, 2, pageBlock(3, subPage)), SubPageTakenError);
    assert.equal(await log.lastSeq(other), 0);
    assert.equal(await log.lastSeq(page), 1);
  });

  test('a seq already taken is refused as the log extended, and claims no sub-page', async () => {
    const page = crypto.randomUUID();
    const subPage = crypto.randomUUID();
    await log.append(page, 1, edit(1));

    await assert.rejects(log.append(page, 1, pageBlock(2, subPage)), LogExtendedError);
    await log.append(page, 2, pageBlock(3, subPage));
  });

  test('gives each replica of a page the next number of the page, and tells the user it gave it to', async () => {
    const page = crypto.randomUUID();
    const alice = crypto.randomUUID();
    const bob = crypto.randomUUID();

    assert.equal(await replicas.add(page, alice), 1);
    assert.equal(await replicas.add(page, bob), 2);
    assert.equal(await replicas.add(crypto.randomUUID(), bob), 1);
    assert.equal(await replicas.userOf(page, 2), bob);
    assert.equal(await replicas.userOf(page, 3), undefined);
    assert.equal(await replicas.userOf(page, 2 ** 40), undefined);
  });
});
