import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CLOSE_CODES, decodeServerMessage, encodeClientMessage, type ClientMessage, type Operation, type ServerMessage } from '@gotion/crdt';
import Fastify, { type FastifyInstance } from 'fastify';
import { ALICE, BOB, block, memoryPorts, PAGE, STRANGER, text, VIEWER } from '../app/session-fixture.ts';
import { instanceOf } from '../app/session.ts';
import { proxy } from './proxy-fixture.ts';
import { connectionOf, registerSessions, SESSION_LIMITS } from './websocket.ts';

let app: FastifyInstance;
let base: string;
let fakes: ReturnType<typeof memoryPorts>;
let sessions: ReturnType<ReturnType<typeof memoryPorts>['sessions']>;
// The times from reading a Submit edit to sending its ack, in seconds.
let acked: number[];

// The WebSocket of the session over the ports in memory, reached over TCP as the gateway reaches it, with the user in X-User-Id.
beforeEach(async () => {
  fakes = memoryPorts();
  acked = [];
  app = Fastify();
  sessions = fakes.sessions();
  registerSessions(app, sessions, SESSION_LIMITS, (seconds) => void acked.push(seconds));
  base = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
});
afterEach(() => app.close());

// A client that records the messages it receives, the presence apart, and the code its connection is closed with. The WebSocket of Node.js takes the header that a browser leaves to the gateway.
async function client(user: string, page = PAGE, at = base) {
  const socket = new WebSocket(`${at}/v1/pages/${page}/session`, { headers: { 'x-user-id': user } } as unknown as string[]);
  const messages: ServerMessage[] = [];
  const presences: (readonly string[])[] = [];
  let closed: number | undefined;
  socket.addEventListener('message', (event) => {
    const message = decodeServerMessage(String(event.data));
    if (message.type === 'presence') presences.push(message.collaborators);
    else messages.push(message);
  });
  socket.addEventListener('close', (event) => (closed = event.code));
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  return {
    messages,
    presences,
    closed: () => closed,
    send: (message: ClientMessage) => socket.send(encodeClientMessage(message)),
    submit: (operation: Operation) => socket.send(encodeClientMessage({ type: 'submitEdit', operation })),
    raw: (data: string) => socket.send(data),
    close: () => socket.close(),
    async until(done: () => boolean) {
      for (let waited = 0; !done(); waited += 5) {
        if (waited > 2000) assert.fail(`still waiting, with ${JSON.stringify(messages)} and close code ${closed}`);
        await sleep(5);
      }
    },
  };
}

async function joined(user: string, rejoin?: { replica: number; seq: number }, at = base) {
  const c = await client(user, PAGE, at);
  c.send({ type: 'joinSession', version: 2, ...(rejoin && { rejoin }) });
  await c.until(() => c.messages.length > 0 || c.closed() !== undefined);
  return c;
}

test('two clients: each operation is acknowledged to its author and relayed to the other in the order of the log', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);
  assert.deepEqual(alice.messages, [{ type: 'sessionJoined', replica: 1, seq: 0, snapshot: { operations: [] } }]);
  assert.deepEqual(bob.messages, [{ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } }]);

  alice.submit(block(1, 1));
  alice.submit(text(1, 2, { replica: 1, counter: 1 }, 'ciao'));
  await bob.until(() => bob.messages.length === 3);
  bob.submit(text(2, 6, { replica: 1, counter: 5 }, '!'));
  await alice.until(() => alice.messages.length === 4);
  await bob.until(() => bob.messages.length === 4);

  assert.deepEqual(alice.messages.slice(1), [
    { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 },
    { type: 'ack', id: { replica: 1, counter: 2 }, seq: 2 },
    { type: 'relayed', seq: 3, operation: text(2, 6, { replica: 1, counter: 5 }, '!') },
  ]);
  assert.deepEqual(bob.messages.slice(1), [
    { type: 'relayed', seq: 1, operation: block(1, 1) },
    { type: 'relayed', seq: 2, operation: text(1, 2, { replica: 1, counter: 1 }, 'ciao') },
    { type: 'ack', id: { replica: 2, counter: 6 }, seq: 3 },
  ]);
});

test('See who has the page open: each client sees the other among the collaborators, until the other leaves', async () => {
  const alice = await joined(ALICE);
  await alice.until(() => alice.presences.length === 1);
  const bob = await joined(BOB);
  await bob.until(() => bob.presences.length === 1);
  await alice.until(() => alice.presences.length === 2);
  assert.deepEqual(alice.presences, [[ALICE], [ALICE, BOB]]);
  assert.deepEqual(bob.presences, [[ALICE, BOB]]);

  bob.send({ type: 'leaveSession' });
  await alice.until(() => alice.presences.length === 3);
  assert.deepEqual(alice.presences.at(-1), [ALICE]);
});

test('a client whose socket closes without Leave session leaves the presence too', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);
  await alice.until(() => alice.presences.length === 2);

  bob.close();
  await alice.until(() => alice.presences.length === 3);
  assert.deepEqual(alice.presences.at(-1), [ALICE]);
});

test('a client whose socket closes while an operation of the page waits for its append leaves the presence at once', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);
  await alice.until(() => alice.presences.length === 2);
  fakes.control.hold = true;
  bob.submit(block(2, 1));
  await sleep(20);

  bob.close();
  await alice.until(() => alice.presences.length === 3);
  assert.deepEqual(alice.presences.at(-1), [ALICE]);
  fakes.control.release();
});

test('a Viewer joins and follows the edits, but its operations are refused', async () => {
  const alice = await joined(ALICE);
  const viewer = await joined(VIEWER);

  viewer.submit(block(2, 1));
  alice.submit(block(1, 1));
  await viewer.until(() => viewer.messages.length === 3);

  assert.deepEqual(viewer.messages.slice(1), [
    { type: 'refused', ids: [{ replica: 2, counter: 1 }], reason: 'forbidden' },
    { type: 'relayed', seq: 1, operation: block(1, 1) },
  ]);
  assert.equal(fakes.entries.length, 1);
});

test('the time from reading a Submit edit to sending its ack is measured once for each acknowledged operation, and for no refused one', async () => {
  const alice = await joined(ALICE);
  const viewer = await joined(VIEWER);
  viewer.submit(block(2, 1));
  alice.submit(block(1, 1));
  alice.submit(text(1, 2, { replica: 1, counter: 1 }, 'ciao'));
  await alice.until(() => alice.messages.length === 3);
  await viewer.until(() => viewer.messages.length === 4);

  assert.equal(acked.length, 2);
  assert.ok(acked.every((seconds) => seconds >= 0 && seconds < 2), `${acked}`);
});

test('a client that submits before Join session, or joins twice, is closed as malformed', async () => {
  const early = await client(ALICE);
  early.submit(block(1, 1));
  await early.until(() => early.closed() !== undefined);

  const twice = await joined(BOB);
  twice.send({ type: 'joinSession', version: 2 });
  await twice.until(() => twice.closed() !== undefined);

  assert.equal(early.closed(), CLOSE_CODES.malformed);
  assert.deepEqual(early.messages, []);
  assert.equal(twice.closed(), CLOSE_CODES.malformed);
  assert.deepEqual(fakes.entries, []);
});

test('a message that is not of the protocol closes as malformed, and one of another version as unsupported', async () => {
  const garbage = await client(ALICE);
  garbage.raw('{"type":"hello"}');
  const newer = await client(BOB);
  newer.raw('{"type":"joinSession","version":3}');
  await garbage.until(() => garbage.closed() !== undefined);
  await newer.until(() => newer.closed() !== undefined);

  assert.equal(garbage.closed(), CLOSE_CODES.malformed);
  assert.equal(newer.closed(), CLOSE_CODES.unsupportedVersion);
});

test('a user who may not read the page is closed as forbidden; one whose role cannot be told as unavailable', async () => {
  fakes.accesses.set(BOB, 'unavailable');
  const stranger = await joined(STRANGER);
  const bob = await joined(BOB);
  await stranger.until(() => stranger.closed() !== undefined);
  await bob.until(() => bob.closed() !== undefined);

  assert.equal(stranger.closed(), CLOSE_CODES.forbidden);
  assert.equal(bob.closed(), CLOSE_CODES.unavailable);
});

test('a rejoin takes the number back, closes the older connection as replaced, relays what came after its seq and acknowledges again an operation already in the log', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);
  alice.submit(block(1, 1));
  await bob.until(() => bob.messages.length === 2);
  bob.submit(text(2, 2, { replica: 1, counter: 1 }, 'hi'));
  await alice.until(() => alice.messages.length === 3);

  // The ack of the first operation was lost: the client holds no seq yet, and submits it again.
  const again = await joined(ALICE, { replica: 1, seq: 0 });
  again.submit(block(1, 1));
  await again.until(() => again.messages.length === 4);
  await alice.until(() => alice.closed() !== undefined);

  assert.equal(alice.closed(), CLOSE_CODES.replaced);
  assert.deepEqual(again.messages, [
    { type: 'sessionJoined', replica: 1, seq: 2 },
    { type: 'relayed', seq: 1, operation: block(1, 1) },
    { type: 'relayed', seq: 2, operation: text(2, 2, { replica: 1, counter: 1 }, 'hi') },
    { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 },
  ]);
  assert.equal(fakes.entries.length, 2, 'the operation submitted again is not appended twice');
});

test('every connection of the page is closed as unavailable when another instance has extended the log', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);
  fakes.entries.push({ seq: 1, operation: block(9, 1) });

  alice.submit(block(1, 1));
  await alice.until(() => alice.closed() !== undefined);
  await bob.until(() => bob.closed() !== undefined);

  assert.equal(alice.closed(), CLOSE_CODES.unavailable);
  assert.equal(bob.closed(), CLOSE_CODES.unavailable);
  assert.equal(alice.messages.length, 1, 'no ack');
  assert.equal(bob.messages.length, 1, 'no relay');
});

test('Close collaboration when a page is deleted: each client gets Session Closed, then the end of its connection', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);

  sessions.pageDeleted(PAGE);
  await alice.until(() => alice.closed() !== undefined);
  await bob.until(() => bob.closed() !== undefined);

  for (const each of [alice, bob]) {
    assert.deepEqual(each.messages.at(-1), { type: 'sessionClosed' });
    assert.equal(each.closed(), 1000);
  }
});

test('Leave session ends the connection, and the replica gets no more operations', async () => {
  const alice = await joined(ALICE);
  const bob = await joined(BOB);
  bob.send({ type: 'leaveSession' });
  await bob.until(() => bob.closed() !== undefined);
  alice.submit(block(1, 1));
  await alice.until(() => alice.messages.length === 2);

  assert.equal(bob.closed(), 1000);
  assert.equal(bob.messages.length, 1);
});

test('Leave session closes the connection only after the ack of the operations submitted before it', async () => {
  const alice = await joined(ALICE);
  fakes.control.hold = true;
  alice.submit(block(1, 1));
  alice.send({ type: 'leaveSession' });
  await sleep(20);
  assert.equal(alice.closed(), undefined);

  fakes.control.release();
  await alice.until(() => alice.closed() !== undefined);

  assert.deepEqual(alice.messages.slice(1), [{ type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 }]);
  assert.equal(alice.closed(), 1000);
});

test('Session Closed goes even to a client that does not read, before the end of its connection', () => {
  const sent: string[] = [];
  const socket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    code: undefined as number | undefined,
    send(text: string) {
      sent.push(text);
      this.bufferedAmount += Buffer.byteLength(text);
    },
    close(code: number) {
      this.code = code;
      this.readyState = 3;
    },
  };
  const connection = connectionOf(socket as unknown as Parameters<typeof connectionOf>[0], 100);
  connection.relayed(1, block(9, 1));
  assert.ok(socket.bufferedAmount > 100);

  connection.close('deleted');
  assert.deepEqual(decodeServerMessage(sent.at(-1)!), { type: 'sessionClosed' });
  assert.equal(socket.code, 1000);
});

test('the answer to a join goes whatever its size; besides it, a client that does not read is closed once 1 000 bytes more wait', () => {
  // A socket that writes only when the test says so: what it is given waits until then.
  const socket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    code: undefined as number | undefined,
    unwritten: [] as { bytes: number; written?: () => void }[],
    send(text: string, written?: () => void) {
      const bytes = Buffer.byteLength(text);
      this.bufferedAmount += bytes;
      this.unwritten.push({ bytes, written });
    },
    write(count: number) {
      for (const { bytes, written } of this.unwritten.splice(0, count)) {
        this.bufferedAmount -= bytes;
        written?.();
      }
    },
    close(code: number) {
      this.code = code;
      this.readyState = 3;
    },
  };
  const connection = connectionOf(socket as unknown as Parameters<typeof connectionOf>[0], 1000);
  const relayUntilClosed = (from: number) => {
    for (let seq = from; socket.code === undefined; seq++) connection.relayed(seq, block(9, seq));
  };

  connection.joined(1, 20, undefined, Array.from({ length: 20 }, (_, index) => ({ seq: index + 1, operation: block(9, index + 1) })));
  const answer = socket.bufferedAmount;
  assert.ok(answer > 2000);
  connection.relayed(21, block(9, 21));
  assert.equal(socket.code, undefined, 'the answer leaves room for 1 000 bytes more');
  relayUntilClosed(22);
  assert.equal(socket.code, CLOSE_CODES.unavailable);
  assert.ok(socket.bufferedAmount - answer <= 1000);

  // The answer is written while a relay still waits: from then on it no longer counts.
  const again = connectionOf(Object.assign(socket, { readyState: 1, code: undefined, bufferedAmount: 0, unwritten: [] }) as unknown as Parameters<typeof connectionOf>[0], 1000);
  again.joined(1, 20, undefined, Array.from({ length: 20 }, (_, index) => ({ seq: index + 1, operation: block(9, index + 1) })));
  again.relayed(21, block(9, 21));
  socket.write(21);
  for (let seq = 22; socket.code === undefined; seq++) again.relayed(seq, block(9, seq));
  assert.ok(socket.bufferedAmount <= 1000);
});

test('a client whose messages pile up past the bound while the role of an operation is asked is closed as unavailable', async () => {
  await app.close();
  app = Fastify();
  registerSessions(app, fakes.sessions(), { ...SESSION_LIMITS, maxWaiting: 2 });
  base = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
  const alice = await joined(ALICE);
  fakes.ports.access.access = () => new Promise(() => {});

  for (let counter = 1; counter <= 4; counter++) alice.submit(block(1, counter));
  await alice.until(() => alice.closed() !== undefined);

  assert.equal(alice.closed(), CLOSE_CODES.unavailable);
});

test('a ping gets its pong at once, even while an operation before it waits for the role; as the first message it closes as malformed', async () => {
  const alice = await joined(ALICE);
  fakes.ports.access.access = () => new Promise(() => {});
  alice.submit(block(1, 1));
  alice.send({ type: 'ping' });
  await alice.until(() => alice.messages.length > 1);
  assert.deepEqual(alice.messages.slice(1), [{ type: 'pong' }]);

  const early = await client(BOB);
  early.send({ type: 'ping' });
  await early.until(() => early.closed() !== undefined);
  assert.equal(early.closed(), CLOSE_CODES.malformed);
});

test('Editing pings every connection, and closes one that does not answer before the next ping, whose collaborator leaves the presence at once, even while an operation of theirs waits for the role', async () => {
  await app.close();
  app = Fastify();
  registerSessions(app, fakes.sessions(), { ...SESSION_LIMITS, ping: 50 });
  base = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
  const partition = await proxy(base);
  try {
    const alice = await joined(ALICE);
    const bob = await joined(BOB, undefined, partition.url.replace(/\/$/, ''));
    await alice.until(() => alice.presences.length === 2);
    fakes.ports.access.access = () => new Promise(() => {});
    bob.submit(block(2, 1));
    await sleep(20);

    // Node.js answers the pings by itself, as a browser does: through a frozen proxy they get no answer.
    partition.freeze();
    await alice.until(() => alice.presences.length === 3);
    assert.deepEqual(alice.presences.at(-1), [ALICE]);
    await sleep(200);
    assert.equal(alice.closed(), undefined, 'a client that answers stays');
    assert.deepEqual(alice.presences.at(-1), [ALICE]);
    bob.close();
  } finally {
    await partition.close();
  }
});

test('the upgrade of a request without a user or with a page that is no UUID is refused with a Problem', async () => {
  const upgrade = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
  const anonymous = await app.inject({ url: `/v1/pages/${PAGE}/session`, headers: upgrade });
  const nowhere = await app.inject({ url: '/v1/pages/not-a-page/session', headers: { ...upgrade, 'x-user-id': ALICE } });

  assert.equal(anonymous.statusCode, 400);
  assert.equal(anonymous.headers['content-type'], 'application/problem+json; charset=utf-8');
  assert.equal(nowhere.statusCode, 400);
  await assert.rejects(client('not-a-user'), 'no WebSocket opens');
});

test('Join session for a page that belongs to another instance closes with 4503', async () => {
  await app.close();
  fakes.ports.instances = 2;
  fakes.ports.ordinal = 1 - instanceOf(PAGE, 2);
  app = Fastify();
  registerSessions(app, fakes.sessions());
  base = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');

  const alice = await joined(ALICE);
  assert.equal(alice.closed(), CLOSE_CODES.unavailable);
  assert.deepEqual(alice.messages, []);
});
