import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { KeepAccesses } from '../app/access.ts';
import { ALICE, BOB, memoryPorts, PAGE, WORKSPACE } from '../app/session-fixture.ts';
import { EditingSessions, type CloseReason, type Connection } from '../app/session.ts';
import { createTestDatabase } from './database-fixture.ts';
import { eventually } from './kafka-fixture.ts';
import { migrate } from './postgres.ts';
import { createAccessCopy, createAccessLookup } from './roles.ts';
import { createSessionExits, listenSessionExits } from './session-exits.ts';

// Integration test against a real PostgreSQL: TEST_DATABASE_URL names a server where it may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

// A connection that remembers why it was closed.
function connection(): Connection & { closed?: CloseReason } {
  const recorder: Connection & { closed?: CloseReason } = {
    get open() {
      return recorder.closed === undefined;
    },
    joined() {},
    ack() {},
    relayed() {},
    refused() {},
    presence() {},
    close: (reason) => void (recorder.closed ??= reason),
  };
  return recorder;
}

describe('the session exits on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  let url: string;
  let pool: Pool | undefined;
  let drop: (() => Promise<void>) | undefined;
  const listeners: ReturnType<typeof listenSessionExits>[] = [];

  before(async () => {
    ({ url, drop } = await createTestDatabase(server!));
    await migrate(url, fileURLToPath(new URL('../../migrations', import.meta.url)), { debug() {}, info() {}, warn() {}, error() {} });
    pool = new Pool({ connectionString: url });
  });
  after(async () => {
    try {
      await Promise.all(listeners.map((listener) => listener.close()));
      await pool?.end();
    } finally {
      await drop?.();
    }
  });

  // An instance of Editing: its sessions read the copy of the roles in the database, where Membership knows nobody, and its listener has run its first check of the users with a page open.
  async function instance() {
    const sessions = new EditingSessions({ ...memoryPorts().ports, access: createAccessLookup(createAccessCopy(pool!), { access: async () => undefined }) });
    let checks = 0;
    listeners.push(listenSessionExits(url, { revoke: (workspace, user) => sessions.revoke(workspace, user), recheck: () => (checks++, sessions.recheck()) }, Fastify().log));
    await eventually('the listener listens', async () => checks > 0);
    const join = async (user: string) => {
      const opened = connection();
      await sessions.join(opened, user, PAGE, undefined);
      return opened;
    };
    return { join, checks: () => checks };
  }

  const revokeInTransaction = async (user?: string) => {
    const tx = await pool!.connect();
    await tx.query('BEGIN');
    const policy = new KeepAccesses(createAccessCopy(tx), createSessionExits(tx));
    await (user === undefined ? policy.revokedAll(WORKSPACE) : policy.revoked(user, WORKSPACE));
    return tx;
  };

  test('a removed member leaves the sessions of every instance, only once the transaction that removes their row commits', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    await createAccessCopy(pool!).grant(BOB, WORKSPACE, 'change');
    const [one, two] = [await instance(), await instance()];
    const [alice, bob, bobElsewhere] = [await one.join(ALICE), await one.join(BOB), await two.join(BOB)];

    const tx = await revokeInTransaction(BOB);
    await sleep(200);
    assert.equal(bob.closed, undefined, 'the policy has run, but its transaction has not committed');
    // Leaving now would let them join again with the row the copy still holds, and nothing would make them leave again.
    const meanwhile = await one.join(BOB);
    assert.equal(meanwhile.closed, undefined);

    await tx.query('COMMIT');
    tx.release();
    await eventually('Bob leaves both instances', async () => bob.closed !== undefined && bobElsewhere.closed !== undefined && meanwhile.closed !== undefined);
    assert.deepEqual([bob.closed, bobElsewhere.closed, meanwhile.closed], ['forbidden', 'forbidden', 'forbidden']);
    assert.equal(alice.closed, undefined);
    assert.equal((await one.join(BOB)).closed, 'forbidden', 'a later join finds no row');
  });

  test('a revocation rolled back makes nobody leave; one of the whole membership makes everyone leave', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    const one = await instance();
    const alice = await one.join(ALICE);

    const rolledBack = await revokeInTransaction();
    await rolledBack.query('ROLLBACK');
    rolledBack.release();
    await sleep(200);
    assert.equal(alice.closed, undefined);

    const tx = await revokeInTransaction();
    await tx.query('COMMIT');
    tx.release();
    await eventually('Alice leaves', async () => alice.closed !== undefined);
    assert.equal(alice.closed, 'forbidden');
  });

  test('after its connection drops, the listener connects again and checks every user with a page open, since what was notified meanwhile is lost', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    await createAccessCopy(pool!).grant(BOB, WORKSPACE, 'change');
    const one = await instance();
    const [alice, bob] = [await one.join(ALICE), await one.join(BOB)];

    // The row goes with no notification, as when the notification came while the listener was disconnected.
    await createAccessCopy(pool!).revoke(BOB, WORKSPACE);
    const { rowCount } = await pool!.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'LISTEN %' AND pid <> pg_backend_pid()");
    assert.ok(rowCount! >= 1);

    await eventually('Bob leaves', async () => bob.closed !== undefined);
    assert.equal(bob.closed, 'forbidden');
    assert.equal(alice.closed, undefined);
    assert.ok(one.checks() >= 2);
  });
});
