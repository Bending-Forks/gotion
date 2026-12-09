// The open of a long page by the session of the web client, against the WebSocket adapter with the log, the snapshots
// and the numbers of the replicas in PostgreSQL: each time the page is not in memory, so Editing reads its snapshot,
// and the replica of the client loads it.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { keyBetween, Replica, type Id, type Operation } from '@gotion/crdt';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { Session } from '../../../../client/web/src/session.ts';
import { ALICE, memoryPorts, PAGE } from '../app/session-fixture.ts';
import { EditingSessions } from '../app/session.ts';
import { compact } from '../domain/page-block-tree.ts';
import { createMigratedDatabase } from './database-fixture.ts';
import { createSessionLog } from './log-store.ts';
import { createReplicaRegistry } from './replica-store.ts';
import { createSnapshotStore } from './snapshot-store.ts';
import { registerSessions } from './websocket.ts';

const server = process.env.TEST_DATABASE_URL;
const BLOCKS = 500;
const RUNS = 20;
// From opening the page to the page accepting input, at the 95th percentile; the rendering of the editor comes on top.
const BOUND_MS = 1500;
// How long one open may take before the test gives it up
const DEADLINE_MS = 10_000;

/** A page of `BLOCKS` blocks of text, each with a line of about a hundred characters, made as a client makes it. */
function longPage(): Operation[] {
  const replica = new Replica();
  const operations: Operation[] = [];
  let last: Id | null = null;
  let key: string | null = null;
  for (let i = 0; i < BLOCKS; i++) {
    const block: Id = { replica: 1, counter: replica.counter + 1 };
    key = keyBetween(key, null);
    const inserted: Operation = { type: 'insertBlock', version: 2, id: block, at: replica.positionAfter(last), place: { parent: null, key }, content: { type: 'text' } };
    replica.apply(inserted);
    const typed: Operation = { type: 'insertText', version: 2, id: { replica: 1, counter: replica.counter + 1 }, at: replica.positionAfter(block), text: `Line ${i} of a long page, which every collaborator who opens it loads whole.`.padEnd(100, '.') };
    replica.apply(typed);
    last = { replica: 1, counter: replica.counter };
    operations.push(inserted, typed);
  }
  return operations;
}

describe('the open of a page of 500 blocks', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  let close: () => Promise<void>;

  before(async () => {
    ({ pool, close } = await createMigratedDatabase(server!));
  });
  after(() => close());

  test(`a client holds the page within ${BOUND_MS} ms at the 95th percentile, read each time from its snapshot`, async (t) => {
    const log = createSessionLog(pool);
    const snapshots = createSnapshotStore(pool);
    const operations = longPage();
    for (const [i, operation] of operations.entries()) await log.append(PAGE, i + 1, operation);
    await snapshots.extend(PAGE, 0, operations.length, compact(operations));

    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      // A new instance, so the page is not in memory
      const app = Fastify();
      registerSessions(app, new EditingSessions({ ...memoryPorts().ports, log, snapshots, replicas: createReplicaRegistry(pool) }));
      await app.listen({ host: '127.0.0.1', port: 0 });
      const start = performance.now();
      const session = new Session(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/v1/pages/${PAGE}/session`, {
        connect: (url) => new WebSocket(url, { headers: { 'x-user-id': ALICE } } as unknown as string[]),
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const late = setTimeout(() => reject(new Error(`the page did not open within ${DEADLINE_MS} ms`)), DEADLINE_MS);
          session.subscribe(() => session.state.status === 'joined' && (clearTimeout(late), resolve()));
        });
        times.push(performance.now() - start);
        assert.equal(session.state.page!.replica.blocks().length, BLOCKS);
      } finally {
        session.leave();
        await app.close();
      }
    }

    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(RUNS * 0.95) - 1]!;
    t.diagnostic(`p95 ${p95.toFixed(0)} ms, slowest ${times.at(-1)!.toFixed(0)} ms, fastest ${times[0]!.toFixed(0)} ms`);
    assert.ok(p95 <= BOUND_MS, `the page took ${p95.toFixed(0)} ms at the 95th percentile`);
  });
});
