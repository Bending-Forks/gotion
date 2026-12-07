import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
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
import { createSessionExits, LISTENER_TIMING, listenSessionExits, type ListenerTiming } from './session-exits.ts';

// Integration test against a real PostgreSQL: TEST_DATABASE_URL names a server where it may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

// A TCP proxy in front of PostgreSQL that can stop passing bytes without closing anything, as a silent network partition does: then it does not even close its side of a connection the other side closes.
async function proxy(target: string) {
  const { hostname, port } = new URL(target);
  const sockets = new Set<Socket>();
  let frozen = false;
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({ port: Number(port || 5432), host: hostname, allowHalfOpen: true });
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(from);
      from.on('data', (chunk) => void (frozen || to.write(chunk)));
      from.on('end', () => void (frozen || to.end()));
      from.on('error', () => {});
      from.on('close', () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(target);
  url.host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url: url.href,
    freeze: () => void (frozen = true),
    thaw: () => void (frozen = false),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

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

  // An instance of Editing: its sessions read the copy of the roles in the database, where Membership knows nobody, and its listener, on `listenTo`, has run its first check of the users with a page open.
  async function instance(listenTo = url, timing: ListenerTiming = LISTENER_TIMING) {
    const sessions = new EditingSessions({ ...memoryPorts().ports, access: createAccessLookup(createAccessCopy(pool!), { access: async () => undefined }) });
    let checks = 0;
    listeners.push(listenSessionExits(listenTo, { revoke: (workspace, user) => sessions.revoke(workspace, user), recheck: (deadline) => (checks++, sessions.recheck(deadline)) }, Fastify().log, timing));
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
