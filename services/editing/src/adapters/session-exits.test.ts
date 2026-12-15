import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { KeepAccesses } from '../app/access.ts';
import { ALICE, BOB, memoryPorts, PAGE, WORKSPACE } from '../app/session-fixture.ts';
import { EditingSessions, type CloseReason, type Connection } from '../app/session.ts';
import { RootPage, SubPage } from '../domain/page.ts';
import { createMigratedDatabase } from './database-fixture.ts';
import { eventually } from './kafka-fixture.ts';
import { proxy } from './proxy-fixture.ts';
import { createPageRepository } from './page-store.ts';
import { createAccessCopy, createAccessLookup } from './roles.ts';
import { createSessionExits, LISTENER_TIMING, listenSessionExits, type ListenerTiming } from './session-exits.ts';

// Integration test against a real PostgreSQL: TEST_DATABASE_URL names a server where it may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

// A connection that remembers why it was closed, and counts the changes of the page tree it was told of.
function connection(): Connection & { closed?: CloseReason; trees: number } {
  const recorder: Connection & { closed?: CloseReason; trees: number } = {
    trees: 0,
    get open() {
      return recorder.closed === undefined;
    },
    joined() {},
    ack() {},
    relayed() {},
    refused() {},
    presence() {},
    treeChanged: () => void recorder.trees++,
    close: (reason) => void (recorder.closed ??= reason),
  };
  return recorder;
}

describe('the session exits on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  let url: string;
  let pool: Pool | undefined;
  let close: (() => Promise<void>) | undefined;
  const listeners: ReturnType<typeof listenSessionExits>[] = [];

  before(async () => {
    ({ url, pool, close } = await createMigratedDatabase(server!));
  });
  after(async () => {
    try {
      await Promise.all(listeners.map((listener) => listener.close()));
    } finally {
      await close?.();
    }
  });

  // An instance of Editing: its sessions read the copy of the roles in the database, where Membership knows nobody, and its listener, on `listenTo`, has run its first check of the users with a page open.
  async function instance(listenTo = url, timing: ListenerTiming = LISTENER_TIMING) {
    const sessions = new EditingSessions({ ...memoryPorts().ports, access: createAccessLookup(createAccessCopy(pool!), { access: async () => undefined }) });
    let checks = 0;
    listeners.push(
      listenSessionExits(
        listenTo,
        {
          revoke: (workspace, user) => sessions.revoke(workspace, user),
          pageDeleted: (page) => sessions.pageDeleted(page),
          recheck: (deadline) => (checks++, sessions.recheck(deadline)),
          treeChanged: (workspace) => sessions.treeChanged(workspace),
        },
        Fastify().log,
        timing,
      ),
    );
    await eventually('the listener listens', async () => checks > 0);
    const join = async (user: string) => {
      const opened = connection();
      await sessions.join(opened, user, PAGE, undefined);
      return opened;
    };
    return { join, checks: () => checks };
  }

  // Runs the policy for `user`, or for the whole membership, in a transaction that `meanwhile` sees still open, then commits it, or rolls it back if `meanwhile` throws or asks to.
  const revokeInTransaction = async (user: string | undefined, meanwhile: () => Promise<'rollback' | void> = async () => {}) => {
    const tx = await pool!.connect();
    let end = 'ROLLBACK';
    try {
      await tx.query('BEGIN');
      const policy = new KeepAccesses(createAccessCopy(tx), createSessionExits(tx));
      await (user === undefined ? policy.revokedAll(WORKSPACE) : policy.revoked(user, WORKSPACE));
      if ((await meanwhile()) !== 'rollback') end = 'COMMIT';
    } finally {
      await tx.query(end);
      tx.release();
    }
  };

  test('a removed member leaves the sessions of every instance, only once the transaction that removes their row commits', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    await createAccessCopy(pool!).grant(BOB, WORKSPACE, 'change');
    const [one, two] = [await instance(), await instance()];
    const [alice, bob, bobElsewhere] = [await one.join(ALICE), await one.join(BOB), await two.join(BOB)];

    let meanwhile: ReturnType<typeof connection> | undefined;
    await revokeInTransaction(BOB, async () => {
      await sleep(200);
      assert.equal(bob.closed, undefined, 'the policy has run, but its transaction has not committed');
      // Leaving now would let them join again with the row the copy still holds, and nothing would make them leave again.
      meanwhile = await one.join(BOB);
      assert.equal(meanwhile.closed, undefined);
    });
    await eventually('Bob leaves both instances', async () => bob.closed !== undefined && bobElsewhere.closed !== undefined && meanwhile!.closed !== undefined);
    assert.deepEqual([bob.closed, bobElsewhere.closed, meanwhile!.closed], ['forbidden', 'forbidden', 'forbidden']);
    assert.equal(alice.closed, undefined);
    assert.equal((await one.join(BOB)).closed, 'forbidden', 'a later join finds no row');
  });

  test('a revocation rolled back makes nobody leave; one of the whole membership makes everyone leave', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    const one = await instance();
    const alice = await one.join(ALICE);

    await revokeInTransaction(undefined, async () => 'rollback');
    await sleep(200);
    assert.equal(alice.closed, undefined);

    await revokeInTransaction(undefined);
    await eventually('Alice leaves', async () => alice.closed !== undefined);
    assert.equal(alice.closed, 'forbidden');
  });

  test('the session of a deleted page closes on every instance that holds it, only once the transaction that deletes the page commits', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    await createAccessCopy(pool!).grant(BOB, WORKSPACE, 'change');
    const [one, two] = [await instance(), await instance()];
    const [alice, bob] = [await one.join(ALICE), await two.join(BOB)];

    const tx = await pool!.connect();
    try {
      await tx.query('BEGIN');
      await createSessionExits(tx).close(PAGE);
      await sleep(200);
      assert.equal(alice.closed, undefined);
      await tx.query('COMMIT');
    } finally {
      tx.release();
    }

    await eventually('both sessions close', async () => alice.closed !== undefined && bob.closed !== undefined);
    assert.deepEqual([alice.closed, bob.closed], ['deleted', 'deleted']);
  });

  test('a page created, renamed or deleted in a workspace reaches the sessions of its pages on every instance, only once its transaction commits', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    await createAccessCopy(pool!).grant(BOB, WORKSPACE, 'change');
    const [one, two] = [await instance(), await instance()];
    const [alice, bob] = [await one.join(ALICE), await two.join(BOB)];
    const told = () => [alice.trees, bob.trees];
    const root = new RootPage(randomUUID(), WORKSPACE, { title: 'Research' });
    await createPageRepository(pool!).add(root);
    await eventually('a created page reaches both', async () => alice.trees === 1 && bob.trees === 1);

    const tx = await pool!.connect();
    try {
      await tx.query('BEGIN');
      root.setMetadata({ title: 'Lab notes' });
      assert.ok(await createPageRepository(tx).save(root));
      await sleep(200);
      assert.deepEqual(told(), [1, 1], 'the page is renamed, but its transaction has not committed');
      await tx.query('COMMIT');
    } finally {
      tx.release();
    }
    await eventually('a renamed page reaches both', async () => alice.trees === 2 && bob.trees === 2);

    const sub = new SubPage(randomUUID(), WORKSPACE, root.id);
    await createPageRepository(pool!).add(sub);
    await createPageRepository(pool!).remove(sub.id);
    await eventually('a created and a deleted page reach both', async () => alice.trees === 4 && bob.trees === 4);

    // A page of another workspace is no news for these sessions.
    await createPageRepository(pool!).add(new RootPage(randomUUID(), randomUUID()));
    await sleep(200);
    assert.deepEqual(told(), [4, 4]);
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
    // A change of the page tree notified meanwhile is lost as well: Alice reads the tree again.
    assert.ok(alice.trees >= 1);
  });

  test('a listener whose connection stops answering without closing connects again, and checks every user with a page open', async () => {
    await createAccessCopy(pool!).grant(ALICE, WORKSPACE, 'change');
    await createAccessCopy(pool!).grant(BOB, WORKSPACE, 'change');
    const partition = await proxy(url);
    try {
      const one = await instance(partition.url, { heartbeat: 200, timeout: 300, retry: 100 });
      const [alice, bob] = [await one.join(ALICE), await one.join(BOB)];

      partition.freeze();
      // The notification of this revocation never reaches the listener behind the partition.
      await revokeInTransaction(BOB);
      await sleep(1000);
      assert.equal(bob.closed, undefined);
      partition.thaw();

      await eventually('Bob leaves', async () => bob.closed !== undefined);
      assert.equal(bob.closed, 'forbidden');
      assert.equal(alice.closed, undefined);
      assert.ok(one.checks() >= 2);
    } finally {
      await partition.close();
    }
  });

  test('a listener closes within its timeout and lets its socket go, even when the other side never answers the close', async () => {
    const partition = await proxy(url);
    const sockets = () => process.getActiveResourcesInfo().filter((resource) => resource === 'TCPSocketWrap').length;
    try {
      const one = await instance(partition.url, { heartbeat: 60_000, timeout: 300, retry: 100 });
      partition.freeze();
      const open = sockets();

      const started = Date.now();
      await listeners.pop()!.close();
      assert.ok(Date.now() - started < 2_000, 'the close waits no longer than the timeout');
      await sleep(100);
      assert.equal(sockets(), open - 1, 'the socket of the listener is gone');
      assert.equal(one.checks(), 1);
    } finally {
      await partition.close();
    }
  });
});
