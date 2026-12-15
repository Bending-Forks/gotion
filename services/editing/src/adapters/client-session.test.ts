// The session of the web client against this adapter, over the ports in memory: what the client does when the
// connection drops or goes silent, end to end.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { idKey, type Id, type IdRange, type Operation } from '@gotion/crdt';
import Fastify, { type FastifyInstance } from 'fastify';
import { Session, type SessionState } from '../../../../client/web/src/session.ts';
import { ALICE, BOB, memoryPorts, PAGE, VIEWER, WORKSPACE } from '../app/session-fixture.ts';
import type { EditingSessions } from '../app/session.ts';
import { proxy } from './proxy-fixture.ts';
import { registerSessions } from './websocket.ts';

const TIMING = { ping: 50, deadline: 150, retry: 20, maxRetry: 100 };

let fakes: ReturnType<typeof memoryPorts>;
let editing: EditingSessions;
let app: FastifyInstance;
let port: number;
let base: string;
const sessions: Session[] = [];

async function startEditing(at = 0) {
  app = Fastify();
  editing = fakes.sessions();
  registerSessions(app, editing);
  await app.listen({ host: '127.0.0.1', port: at });
  port = (app.server.address() as { port: number }).port;
  base = `ws://127.0.0.1:${port}`;
}

beforeEach(async () => {
  fakes = memoryPorts();
  await startEditing();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) session.leave();
  await app.close();
});

async function until(what: string, done: () => boolean) {
  for (let waited = 0; !done(); waited += 5) {
    if (waited > 5000) assert.fail(`still waiting until ${what}`);
    await sleep(5);
  }
}

/**
 * A client of `user` on the WebSocket at `at`, as the browser opens it through the gateway, which adds the user. Its view
 * applies what the session gives it to the replica, as the adapter of the editor does, and it types as the editor does.
 */
async function client(user: string, at = base, inFlight?: number) {
  let trees = 0;
  const session = new Session(`${at}/v1/pages/${PAGE}/session`, {
    timing: TIMING,
    treeChanged: () => void trees++,
    ...(inFlight !== undefined && { inFlight }),
    connect: (url) => new WebSocket(url, { headers: { 'x-user-id': user } } as unknown as string[]),
  });
  sessions.push(session);
  await until(`${user} joins`, () => session.state.status === 'joined');
  const replica = () => session.state.page!.replica;
  let handle = attach();
  function attach() {
    return session.attach({
      receive: (operations, shown) => {
        operations.forEach((operation) => replica().apply(operation));
        shown();
      },
      withdraw: (operations) => replica().withdraw(operations),
    });
  }
  const made: Operation[] = [];
  const make = (build: (id: Id) => Operation) => {
    const operation = build({ replica: session.state.page!.number, counter: replica().counter + 1 });
    replica().apply(operation);
    made.push(operation);
    handle.submit([operation]);
    return operation;
  };
  return {
    session,
    made,
    /** How many times the session said to read the page tree again. */
    trees: () => trees,
    /** The text of the page. */
    text: () => replica().blocks().map((block) => block.text.map((span) => span.text).join('')),
    /** Inserts a block at the top of the page. */
    block: () => make((id) => ({ type: 'insertBlock', version: 2, id, at: replica().positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } })),
    /** Types `text` at the end of the first block. */
    type: (text: string) => {
      const [first] = replica().blocks();
      const after = first!.elements.at(-1)?.id ?? first!.block;
      return make((id) => ({ type: 'insertText', version: 2, id, at: replica().positionAfter(after), text }));
    },
    /** Deletes the characters of `ranges`, which may hold characters deleted already. */
    erase: (...ranges: IdRange[]) => make((id) => ({ type: 'deleteText', version: 2, id, ranges })),
    /** Attaches the view again, after the page started again. */
    reattach: () => (handle = attach()),
  };
}

/** Each operation of the log once, and every operation of `made` in it. */
function inTheLog(...made: Operation[][]) {
  const ids = fakes.entries.map((entry) => idKey(entry.operation.id));
  assert.equal(new Set(ids).size, ids.length, 'no operation twice');
  for (const operation of made.flat()) assert.ok(ids.includes(idKey(operation.id)), `${idKey(operation.id)} in the log`);
}

const status = (session: Session): SessionState['status'] => session.state.status;

test('a client whose Editing stops while operations wait for their ack joins again once it is back, and submits them again: the page converges, with no operation lost or twice', async () => {
  const alice = await client(ALICE);
  alice.block();
  alice.type('Hello');
  await until('the first operations are in the log', () => fakes.entries.length === 2);

  fakes.control.hold = true;
  alice.type(' world');
  await sleep(20);
  await app.close();
  await until('Alice waits to join again', () => status(alice.session) === 'reconnecting');

  // The appends held by the stopped instance never commit
  fakes.control.hold = false;
  await startEditing(port);
  await until('Alice joins again', () => status(alice.session) === 'joined');
  await until('the operation without its ack is in the log', () => fakes.entries.length === 3);

  const bob = await client(BOB);
  bob.type('!');
  await until('Alice sees what Bob typed', () => alice.text()[0] === 'Hello world!');
  assert.deepEqual(bob.text(), ['Hello world!']);
  inTheLog(alice.made, bob.made);
});

test('a client that joins a session already under way converges with the others, also once it takes back its refused deletion of text deleted before it joined', async () => {
  fakes.ports.snapshotEvery = 4;
  const alice = await client(ALICE);
  alice.block();
  alice.type('Hello');
  alice.type(' world');
  const author = alice.session.state.page!.number;
  // "o w", typed with the counters 6 to 8
  alice.erase({ replica: author, counter: 6, length: 3 });
  await until('the deletion is in the snapshot', () => fakes.stored.get(PAGE)?.seq === 4);

  const late = await client(VIEWER);
  assert.equal(fakes.reads.at(-1), 4, 'the join reads only the snapshot, deletion included');
  assert.deepEqual(late.text(), ['Hellorld']);
  // "llo wo", over the characters Alice deleted: Editing refuses it, since a Viewer may not change the content
  late.erase({ replica: author, counter: 4, length: 6 });
  assert.deepEqual(late.text(), ['Herld']);
  await until('the late client takes its deletion back', () => late.text()[0] === 'Hellorld');

  alice.type('!');
  await until('the late client sees what Alice typed', () => late.text()[0] === 'Hellorld!');
  assert.deepEqual(alice.text(), late.text());
});

test('a client behind a connection that goes silent notices within its deadline, stays read-only, and joins again once the network is back, converging with what it missed', async () => {
  const partition = await proxy(base);
  try {
    const alice = await client(ALICE, partition.url.replace(/\/$/, ''));
    const bob = await client(BOB);
    alice.block();
    alice.type('Hi');
    await until('Bob sees what Alice typed', () => bob.text()[0] === 'Hi');

    partition.freeze();
    const frozen = Date.now();
    // Sent into the silence: it reaches Editing only once Alice joins again
    alice.type('!');
    await until('Alice notices the silence', () => status(alice.session) === 'reconnecting');
    assert.ok(Date.now() - frozen <= TIMING.ping + TIMING.deadline + 250, `noticed after ${Date.now() - frozen} ms`);
    bob.type('?');
    await sleep(300);
    assert.equal(status(alice.session), 'reconnecting', 'no join through a silent network');

    partition.thaw();
    await until('Alice joins again', () => status(alice.session) === 'joined');
    await until('both show every operation', () => alice.text()[0]?.length === 4 && bob.text()[0]?.length === 4);
    assert.deepEqual(alice.text(), bob.text());
    inTheLog(alice.made, bob.made);
  } finally {
    await partition.close();
  }
});

test('a client whose ack is lost after its operation reached the log joins again and finds it there: the operation is in the log once', async () => {
  const partition = await proxy(base);
  try {
    const alice = await client(ALICE, partition.url.replace(/\/$/, ''));
    alice.block();
    await until('the block is in the log', () => fakes.entries.length === 1);

    fakes.control.hold = true;
    alice.type('Hi');
    await sleep(20);
    partition.freeze();
    fakes.control.hold = false;
    fakes.control.release();
    // Its ack goes into the silence
    await until('the operation is in the log', () => fakes.entries.length === 2);
    await until('Alice notices the silence', () => status(alice.session) === 'reconnecting');

    partition.thaw();
    await until('Alice joins again', () => status(alice.session) === 'joined');
    const bob = await client(BOB);
    bob.type('!');
    await until('Alice sees what Bob typed', () => alice.text()[0] === 'Hi!');
    assert.deepEqual(bob.text(), ['Hi!']);
    inTheLog(alice.made, bob.made);
  } finally {
    await partition.close();
  }
});

test('a backlog longer than the queue of the page in Editing reaches the log after a rejoin, a few operations at a time, with no connection closed for it', async () => {
  fakes.ports.maxWaiting = 5;
  const partition = await proxy(base);
  try {
    const alice = await client(ALICE, partition.url.replace(/\/$/, ''), 3);
    alice.block();
    await until('the block is in the log', () => fakes.entries.length === 1);

    partition.freeze();
    for (let typed = 0; typed < 20; typed++) alice.type(String(typed % 10));
    await until('Alice notices the silence', () => status(alice.session) === 'reconnecting');
    // Editing appends slowly now, so what Alice submits waits in the queue of the page
    fakes.control.hold = true;
    partition.thaw();
    await until('Alice joins again', () => status(alice.session) === 'joined');
    let dropped = 0;
    alice.session.subscribe(() => status(alice.session) === 'reconnecting' && dropped++);

    for (let waited = 0; fakes.entries.length < 21; waited += 5) {
      if (waited > 5000) assert.fail(`${fakes.entries.length} operations in the log`);
      fakes.control.release();
      await sleep(5);
    }
    assert.equal(dropped, 0, 'no connection closed for a full queue');
    inTheLog(alice.made);
  } finally {
    await partition.close();
  }
});

test('a client that leaves with a backlog longer than the queue of the page sends it a few operations at a time before Leave session: every operation reaches the log', async () => {
  fakes.ports.maxWaiting = 5;
  const alice = await client(ALICE, base, 3);
  alice.block();
  await until('the block is in the log', () => fakes.entries.length === 1);

  fakes.control.hold = true;
  for (let typed = 0; typed < 20; typed++) alice.type(String(typed % 10));
  alice.session.leave();
  for (let waited = 0; fakes.entries.length < 21; waited += 5) {
    if (waited > 5000) assert.fail(`${fakes.entries.length} operations in the log`);
    fakes.control.release();
    await sleep(5);
  }
  inTheLog(alice.made);
});

test('a change of the page tree reaches every client with a page of the workspace open, which reads the tree again', async () => {
  const [alice, bob] = [await client(ALICE), await client(BOB)];
  await until('both read the tree once joined', () => alice.trees() === 1 && bob.trees() === 1);

  editing.treeChanged(WORKSPACE);

  await until('both read the tree again', () => alice.trees() === 2 && bob.trees() === 2);
  assert.equal(alice.session.state.status, 'joined');
});
