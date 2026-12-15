import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Id, Operation, ReplicaId, Seq } from '../domain/document.ts';
import { RootPage, SubPage } from '../domain/page.ts';
import { PageBlockTree } from '../domain/page-block-tree.ts';
import { setPageMetadata } from './page-metadata.ts';
import { deleteRootPage } from './root-page.ts';
import { ALICE, BOB, block, memoryPorts, PAGE, pageBlock, STRANGER, text, VIEWER, WORKSPACE } from './session-fixture.ts';
import { instanceOf, type CloseReason, type Connection, type Participant, type RefusalReason } from './session.ts';

type Message =
  | { type: 'joined'; replica: ReplicaId; seq: Seq; snapshot: readonly Operation[] | undefined }
  | { type: 'ack'; id: Id; seq: Seq }
  | { type: 'relayed'; seq: Seq; operation: Operation }
  | { type: 'refused'; ids: readonly Id[]; reason: RefusalReason }
  | { type: 'closed'; reason: CloseReason };

// A connection that records what the session sends it, the presence and the changes of the page tree apart; it stays open until the test or the session closes it.
function connection() {
  const messages: Message[] = [];
  const presences: (readonly string[])[] = [];
  let trees = 0;
  const recorder: Connection & { open: boolean } = {
    open: true,
    joined: (replica, seq, snapshot, missed) => {
      messages.push({ type: 'joined', replica, seq, snapshot });
      for (const entry of missed) messages.push({ type: 'relayed', seq: entry.seq, operation: entry.operation });
    },
    ack: (id, seq) => void messages.push({ type: 'ack', id, seq }),
    relayed: (seq, operation) => void messages.push({ type: 'relayed', seq, operation }),
    refused: (ids, reason) => void messages.push({ type: 'refused', ids, reason }),
    presence: (collaborators) => void presences.push([...collaborators]),
    treeChanged: () => void trees++,
    close: (reason) => {
      recorder.open = false;
      messages.push({ type: 'closed', reason });
    },
  };
  return { connection: recorder, messages, presences, trees: () => trees, of: <T extends Message['type']>(type: T) => messages.filter((m): m is Extract<Message, { type: T }> => m.type === type) };
}

const SUB = '5f7b9d1e-4a6c-4e8f-ab3d-3c5e7a9f1d85';

// The commands of a page run one after the other on promises that the fakes settle at once: they are all done once the event loop moves on.
const settled = () => setImmediate();

async function joined(sessions: ReturnType<ReturnType<typeof memoryPorts>['sessions']>, user: string, rejoin?: { replica: ReplicaId; seq: Seq }) {
  const client = connection();
  const participant = await sessions.join(client.connection, user, PAGE, rejoin);
  return { ...client, participant: participant as Participant };
}

describe('Join session', () => {
  test('gives each replica the next number of the page and the snapshot of the log up to its seq', async () => {
    const { sessions, entries } = memoryPorts();
    entries.push({ seq: 1, operation: block(9, 1) });
    const session = sessions();

    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);

    assert.deepEqual(alice.messages, [{ type: 'joined', replica: 1, seq: 1, snapshot: [block(9, 1)] }]);
    assert.deepEqual(bob.messages, [{ type: 'joined', replica: 2, seq: 1, snapshot: [block(9, 1)] }]);
  });

  test('a first join gets the operations of the last snapshot, compacted, then those of the log after it, each deletion with the characters it deleted', async () => {
    const { ports, sessions, reads, stored } = memoryPorts();
    ports.snapshotEvery = 3;
    const session = sessions();
    const alice = await joined(session, ALICE);
    const deletion: Operation = { type: 'deleteText', version: 2, id: { replica: 1, counter: 4 }, ranges: [{ replica: 1, counter: 2, length: 1 }] };
    for (const operation of [block(1, 1), text(1, 2, { replica: 1, counter: 1 }, 'a'), text(1, 3, { replica: 1, counter: 2 }, 'b'), deletion]) {
      await alice.participant.submit(operation);
    }
    await settled();
    assert.equal(stored.get(PAGE)?.seq, 3);

    reads.length = 0;
    const bob = await joined(session, BOB);

    assert.deepEqual(bob.messages, [{ type: 'joined', replica: 2, seq: 4, snapshot: [block(1, 1), text(1, 2, { replica: 1, counter: 1 }, 'ab'), deletion] }]);
    assert.deepEqual(reads, [3], 'the join reads the log after the snapshot');
  });

  test('replays the log once, when the first join opens the page, and tells how long it took', async () => {
    const { sessions, entries, replays } = memoryPorts();
    entries.push({ seq: 1, operation: block(9, 1) });
    const session = sessions();

    await joined(session, ALICE);
    await joined(session, BOB);

    assert.equal(replays.length, 1);
    assert.ok(replays[0]! >= 0);
  });

  test('closes the connection as forbidden for a non-member and for a page that does not exist, as unavailable when the role cannot be told', async () => {
    const { sessions, accesses } = memoryPorts();
    accesses.set(BOB, 'unavailable');
    const session = sessions();

    const stranger = connection();
    assert.equal(await session.join(stranger.connection, STRANGER, PAGE, undefined), undefined);
    const nowhere = connection();
    assert.equal(await session.join(nowhere.connection, ALICE, '4e6a8c0d-3f5b-4d7e-9a2c-2b4d6f8e0c74', undefined), undefined);
    const bob = connection();
    assert.equal(await session.join(bob.connection, BOB, PAGE, undefined), undefined);

    assert.deepEqual(stranger.messages, [{ type: 'closed', reason: 'forbidden' }]);
    assert.deepEqual(nowhere.messages, [{ type: 'closed', reason: 'forbidden' }]);
    assert.deepEqual(bob.messages, [{ type: 'closed', reason: 'unavailable' }]);
  });

  test('closes the connection as unavailable without reading the page or the role when the page belongs to another instance, and accepts it on its own', async () => {
    const { ports, sessions } = memoryPorts();
    ports.instances = 2;
    ports.ordinal = 1 - instanceOf(PAGE, 2);
    let lookedUp = 0;
    const getPage = ports.pages.get;
    ports.pages.get = async (id) => {
      lookedUp++;
      return getPage(id);
    };
    const lookupAccess = ports.access.access;
    ports.access.access = async (user, workspace) => {
      lookedUp++;
      return lookupAccess(user, workspace);
    };
    const wrong = sessions();

    const lower = connection();
    assert.equal(await wrong.join(lower.connection, ALICE, PAGE, undefined), undefined);
    const upper = connection();
    assert.equal(await wrong.join(upper.connection, ALICE, PAGE.toUpperCase(), undefined), undefined);
    assert.deepEqual(lower.messages, [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(upper.messages, [{ type: 'closed', reason: 'unavailable' }]);
    assert.equal(lookedUp, 0, 'a foreign page touches neither the pages nor the roles');

    ports.ordinal = instanceOf(PAGE, 2);
    const owner = sessions();
    const alice = await joined(owner, ALICE);
    assert.equal(alice.messages[0]?.type, 'joined');
  });

  test('a rejoin of the same user resumes its number, closes its older connection as replaced and relays every operation after its seq, its own included', async () => {
    const { sessions } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    await alice.participant.submit(block(1, 1));
    await bob.participant.submit(text(2, 2, { replica: 1, counter: 1 }, 'hi'));
    await alice.participant.submit(text(1, 4, { replica: 2, counter: 3 }, '!'));
    await settled();

    const again = await joined(session, ALICE, { replica: 1, seq: 1 });

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'replaced' });
    assert.deepEqual(again.messages, [
      { type: 'joined', replica: 1, seq: 3, snapshot: undefined },
      { type: 'relayed', seq: 2, operation: text(2, 2, { replica: 1, counter: 1 }, 'hi') },
      { type: 'relayed', seq: 3, operation: text(1, 4, { replica: 2, counter: 3 }, '!') },
    ]);

    // The older connection leaving takes nothing from the newer one.
    alice.participant.leave();
    await bob.participant.submit(text(2, 5, { replica: 1, counter: 4 }, '?'));
    await settled();
    assert.deepEqual(again.messages.at(-1), { type: 'relayed', seq: 4, operation: text(2, 5, { replica: 1, counter: 4 }, '?') });
  });

  test('a rejoin with a number given to another user, or with a seq past the log, is answered as a first join', async () => {
    const { sessions, entries } = memoryPorts();
    entries.push({ seq: 1, operation: block(1, 1) });
    const session = sessions();
    await joined(session, ALICE);

    const bob = await joined(session, BOB, { replica: 1, seq: 0 });
    const ahead = await joined(session, ALICE, { replica: 1, seq: 2 });

    assert.deepEqual(bob.messages, [{ type: 'joined', replica: 2, seq: 1, snapshot: [block(1, 1)] }]);
    assert.deepEqual(ahead.messages, [{ type: 'joined', replica: 3, seq: 1, snapshot: [block(1, 1)] }]);
  });

  test('closes every connection of the page as unavailable when the log holds operations past the seq of the session, and the next join replays the log', async () => {
    const { sessions, entries, failures } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    entries.push({ seq: 1, operation: block(9, 1) });

    const late = connection();
    assert.equal(await session.join(late.connection, BOB, PAGE, undefined), undefined);

    assert.deepEqual(late.messages, [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(alice.messages.slice(1), [{ type: 'closed', reason: 'unavailable' }]);
    assert.equal(failures.length, 1);
    const again = await joined(session, ALICE, { replica: 1, seq: 0 });
    assert.deepEqual(again.messages, [
      { type: 'joined', replica: 1, seq: 1, snapshot: undefined },
      { type: 'relayed', seq: 1, operation: block(9, 1) },
    ]);
  });

  test('a rejoin whose connection closed before its turn leaves the open connection of the replica alone', async () => {
    const { sessions } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);

    const gone = connection();
    const joining = session.join(gone.connection, ALICE, PAGE, { replica: 1, seq: 0 });
    gone.connection.open = false;

    assert.equal(await joining, undefined);
    assert.deepEqual(gone.messages, []);
    assert.equal(alice.connection.open, true);
    await alice.participant.submit(block(1, 1));
    await settled();
    assert.deepEqual(alice.messages.at(-1), { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 });
  });
});

describe('Submit edit', () => {
  test('appends an operation, acknowledges it to its author and relays it to the others, in the order of the log', async () => {
    const { sessions, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    const viewer = await joined(session, VIEWER);

    await alice.participant.submit(block(1, 1));
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'ciao'));
    await bob.participant.submit(text(2, 6, { replica: 1, counter: 5 }, '!'));
    await settled();

    const log = [block(1, 1), text(1, 2, { replica: 1, counter: 1 }, 'ciao'), text(2, 6, { replica: 1, counter: 5 }, '!')];
    assert.deepEqual(entries.map((entry) => entry.operation), log);
    assert.deepEqual(alice.messages.slice(1), [
      { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 },
      { type: 'ack', id: { replica: 1, counter: 2 }, seq: 2 },
      { type: 'relayed', seq: 3, operation: log[2] },
    ]);
    assert.deepEqual(bob.messages.slice(1), [
      { type: 'relayed', seq: 1, operation: log[0] },
      { type: 'relayed', seq: 2, operation: log[1] },
      { type: 'ack', id: { replica: 2, counter: 6 }, seq: 3 },
    ]);
    assert.deepEqual(viewer.of('relayed').map((m) => m.seq), [1, 2, 3]);
  });

  test('refuses the operations of a Viewer as forbidden, without appending them', async () => {
    const { sessions, entries } = memoryPorts();
    const session = sessions();
    const viewer = await joined(session, VIEWER);

    await viewer.participant.submit(block(1, 1));
    await settled();

    assert.deepEqual(viewer.messages.slice(1), [{ type: 'refused', ids: [{ replica: 1, counter: 1 }], reason: 'forbidden' }]);
    assert.deepEqual(entries, []);
  });

  test('closes as unavailable the connection of an author whose role cannot be told, and takes the same operation once it joins again', async () => {
    const { sessions, accesses, entries } = memoryPorts();
    const session = sessions();
    const bob = await joined(session, BOB);
    accesses.set(BOB, 'unavailable');

    await bob.participant.submit(block(1, 1));
    await bob.participant.submit(block(1, 2));
    await settled();

    assert.deepEqual(bob.messages.slice(1), [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(entries, [], 'none of its queued operations runs');
    accesses.set(BOB, 'change');
    const again = await joined(session, BOB, { replica: 1, seq: 0 });
    await again.participant.submit(block(1, 1));
    await settled();
    assert.deepEqual(again.messages.at(-1), { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 });
  });

  test('refuses as invalid an operation that breaks a rule of the tree, and the next one of its author that builds on it', async () => {
    const { sessions, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);

    await alice.participant.submit({ ...block(1, 1), place: { parent: { replica: 7, counter: 1 }, key: 'a0' } });
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'x'));
    await settled();

    assert.deepEqual(alice.messages.slice(1), [
      { type: 'refused', ids: [{ replica: 1, counter: 1 }], reason: 'invalid' },
      { type: 'refused', ids: [{ replica: 1, counter: 2 }], reason: 'invalid' },
    ]);
    assert.deepEqual(bob.messages.slice(1), [], 'no other replica sees a refused operation');
    assert.deepEqual(entries, []);
  });

  test('refuses with an operation, in the same refusal, the operations of its author already waiting that build on it, directly or through each other', async () => {
    const { sessions, entries, control } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    control.hold = true;

    await alice.participant.submit(block(1, 1));
    await alice.participant.submit({ ...block(1, 2), place: { parent: { replica: 7, counter: 1 }, key: 'a0' } });
    await alice.participant.submit(text(1, 3, { replica: 1, counter: 2 }, 'ab'));
    await alice.participant.submit(text(1, 5, { replica: 1, counter: 1 }, 'x'));
    await alice.participant.submit(text(1, 6, { replica: 1, counter: 4 }, 'y'));
    control.hold = false;
    control.release();
    await settled();

    assert.deepEqual(alice.messages.slice(1), [
      { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 },
      { type: 'refused', ids: [{ replica: 1, counter: 2 }, { replica: 1, counter: 3 }, { replica: 1, counter: 6 }], reason: 'invalid' },
      { type: 'ack', id: { replica: 1, counter: 5 }, seq: 2 },
    ]);
    assert.equal(entries.length, 2);
  });

  test('refuses a page block whose sub-page exists', async () => {
    const { sessions, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);

    await alice.participant.submit(pageBlock(1, 1, PAGE));
    await settled();

    assert.deepEqual(alice.messages.slice(1), [{ type: 'refused', ids: [{ replica: 1, counter: 1 }], reason: 'invalid' }]);
    assert.deepEqual(entries, []);
  });

  test('refuses as invalid an operation with another number or a counter that does not grow, unless the log has it: then it acknowledges it again with its seq, whatever the role now', async () => {
    const { sessions, entries, accesses } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'abc'));
    await settled();
    accesses.set(ALICE, 'read');

    await alice.participant.submit(text(2, 9, { replica: 1, counter: 1 }, 'x'));
    await alice.participant.submit(text(1, 4, { replica: 1, counter: 1 }, 'x'));
    await alice.participant.submit(block(1, 1));
    await settled();

    assert.deepEqual(alice.messages.slice(3), [
      { type: 'refused', ids: [{ replica: 2, counter: 9 }], reason: 'invalid' },
      { type: 'refused', ids: [{ replica: 1, counter: 4 }], reason: 'invalid' },
      { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 },
    ]);
    assert.equal(entries.length, 2, 'nothing is appended twice');
  });

  test('counts as used the counters of an operation refused with one it builds on', async () => {
    const { sessions, control } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    control.hold = true;

    await alice.participant.submit(block(1, 1));
    await alice.participant.submit({ ...block(1, 2), place: { parent: { replica: 7, counter: 1 }, key: 'a0' } });
    await alice.participant.submit(text(1, 3, { replica: 1, counter: 2 }, 'abc'));
    control.hold = false;
    control.release();
    await settled();
    await alice.participant.submit(text(1, 4, { replica: 1, counter: 1 }, 'z'));
    await settled();

    assert.deepEqual(alice.messages.at(-1), { type: 'refused', ids: [{ replica: 1, counter: 4 }], reason: 'invalid' });
  });

  test('closes as malformed a connection that submits an id of the log with another operation', async () => {
    const { sessions } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await settled();

    await alice.participant.submit({ ...block(1, 1), content: { type: 'heading', level: 2 } });
    await settled();

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'malformed' });
  });

  test('a connection closed as malformed leaves at once: its operations queued after it never reach the log', async () => {
    const { sessions, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    await alice.participant.submit(block(1, 1));
    await settled();

    await alice.participant.submit({ ...block(1, 1), content: { type: 'heading', level: 2 } });
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'x'));
    await settled();

    assert.equal(entries.length, 1);
    assert.deepEqual(bob.messages.slice(1), [{ type: 'relayed', seq: 1, operation: block(1, 1) }]);
  });

  test('creates the sub-page of a page block once the page block is in the log, and only then acknowledges and relays it', async () => {
    const { sessions, control, pageList, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    control.holdPages = true;

    await alice.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    assert.equal(entries.length, 1);
    assert.equal(pageList.length, 1, 'the sub-page is not created yet');
    assert.deepEqual(alice.of('ack'), []);
    assert.deepEqual(bob.of('relayed'), []);

    control.release();
    await settled();
    assert.deepEqual(alice.of('ack'), [{ type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 }]);
    assert.deepEqual(bob.of('relayed'), [{ type: 'relayed', seq: 1, operation: pageBlock(1, 1, SUB) }]);
    const sub = connection();
    await session.join(sub.connection, BOB, SUB, undefined);
    assert.deepEqual(sub.messages, [{ type: 'joined', replica: 3, seq: 0, snapshot: [] }], 'whoever sees the page block can open its sub-page at once');
  });

  test('closes the connections of the page as unavailable when the sub-page of a page block cannot be created; the next join creates it, and the page block is acknowledged again', async () => {
    const { sessions, control, pageList, failures } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    control.pagesDown = true;

    await alice.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    assert.deepEqual(alice.messages.slice(1), [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(bob.messages.slice(1), [{ type: 'closed', reason: 'unavailable' }]);
    assert.equal(failures.length, 1);

    control.pagesDown = false;
    const again = await joined(session, ALICE, { replica: 1, seq: 0 });
    assert.ok(pageList.some((page) => page.id === SUB));
    await again.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    assert.deepEqual(again.messages.at(-1), { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 });
  });

  test('deleting a page block deletes its sub-page once, also when it is nested in the deleted block, and publishes Page Deleted and each Block Deleted', async () => {
    const { sessions, pageList, events, deletedPages } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const parent = { replica: 1, counter: 1 };
    await alice.participant.submit(block(1, 1));
    await alice.participant.submit({ ...pageBlock(1, 2, SUB), at: { parent, side: 'right' }, place: { parent, key: 'a0' } } as Operation);
    await settled();
    assert.ok(pageList.some((page) => page.id === SUB));

    await alice.participant.submit({ type: 'deleteBlock', version: 2, id: { replica: 1, counter: 3 }, block: parent });
    await settled();

    assert.deepEqual(
      events.map((event) => [event.blockId.counter, event.pageBlocks.map((pageBlock) => pageBlock.subPage)]),
      [
        [1, [SUB]],
        [2, [SUB]],
      ],
    );
    assert.deepEqual(deletedPages, [{ pageId: SUB }]);
    assert.equal(pageList.some((page) => page.id === SUB), false);
  });

  test('deletes at the next join the sub-page of a page block that the log deleted, as when the reply of the append was lost', async () => {
    const { sessions, control, pageList, deletedPages } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(pageBlock(1, 1, SUB));
    await settled();

    control.lostReply = true;
    await alice.participant.submit({ type: 'deleteBlock', version: 2, id: { replica: 1, counter: 2 }, block: { replica: 1, counter: 1 } });
    await settled();
    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'unavailable' });
    assert.ok(pageList.some((page) => page.id === SUB));

    control.lostReply = false;
    await joined(session, ALICE, { replica: 1, seq: 0 });
    await settled();
    assert.equal(pageList.some((page) => page.id === SUB), false);
    assert.deepEqual(deletedPages, [{ pageId: SUB }]);
  });

  test('tries the deletion of a sub-page again every second until it is removed, and no more once the sessions close', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { sessions, control, pageList, deletedPages, failures } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const other = '6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97';
    await alice.participant.submit(pageBlock(1, 1, SUB));
    await alice.participant.submit(pageBlock(1, 2, other));
    await settled();
    const deleted = (counter: number, block: number): Operation => ({ type: 'deleteBlock', version: 2, id: { replica: 1, counter }, block: { replica: 1, counter: block } });
    const stored = (id: string) => pageList.some((page) => page.id === id);

    control.pagesDown = true;
    await alice.participant.submit(deleted(3, 1));
    await settled();
    t.mock.timers.tick(1000);
    await settled();
    assert.ok(stored(SUB));
    assert.equal(failures.length, 2);

    control.pagesDown = false;
    t.mock.timers.tick(1000);
    await settled();
    assert.equal(stored(SUB), false);
    assert.ok(deletedPages.length > 0 && deletedPages.every((event) => event.pageId === SUB));

    control.pagesDown = true;
    await alice.participant.submit(deleted(4, 2));
    await settled();
    session.close();
    control.pagesDown = false;
    t.mock.timers.tick(1000);
    await settled();
    assert.ok(stored(other), 'no try after the sessions closed');
  });

  test('closes every connection of the page as unavailable, with no ack nor relay, when another instance has extended the log; a new join replays the log', async () => {
    const { sessions, entries, failures } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    entries.push({ seq: 1, operation: block(9, 1) });

    await alice.participant.submit(block(1, 1));
    await settled();

    assert.deepEqual(alice.messages.slice(1), [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(bob.messages.slice(1), [{ type: 'closed', reason: 'unavailable' }]);
    assert.equal(failures.length, 1);

    const again = await joined(session, ALICE, { replica: 1, seq: 0 });
    assert.deepEqual(again.messages, [
      { type: 'joined', replica: 1, seq: 1, snapshot: undefined },
      { type: 'relayed', seq: 1, operation: block(9, 1) },
    ]);
    await again.participant.submit(text(1, 2, { replica: 9, counter: 1 }, 'x'));
    await settled();
    assert.deepEqual(again.messages.at(-1), { type: 'ack', id: { replica: 1, counter: 2 }, seq: 2 }, 'the tree holds the operation of the other instance');
  });

  test('refuses as invalid a page block whose sub-page another page block took meanwhile, and goes on with the tree of the log', async () => {
    const { sessions, claimed, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    const subPage = '5f7b9d1e-4a6c-4e8f-ab3d-3c5e7a9f1d85';
    await alice.participant.submit(block(1, 1));
    await settled();
    claimed.add(subPage);

    await alice.participant.submit(pageBlock(1, 2, subPage));
    // A tree that still held the refused page block would accept text typed after it.
    await bob.participant.submit(text(2, 3, { replica: 1, counter: 2 }, 'x'));
    await bob.participant.submit(text(2, 4, { replica: 1, counter: 1 }, 'y'));
    await settled();

    assert.deepEqual(alice.messages.slice(2), [
      { type: 'refused', ids: [{ replica: 1, counter: 2 }], reason: 'invalid' },
      { type: 'relayed', seq: 2, operation: text(2, 4, { replica: 1, counter: 1 }, 'y') },
    ]);
    assert.deepEqual(bob.messages.slice(2), [
      { type: 'refused', ids: [{ replica: 2, counter: 3 }], reason: 'invalid' },
      { type: 'ack', id: { replica: 2, counter: 4 }, seq: 2 },
    ]);
    assert.equal(entries.length, 2);
  });

  test('closes as unavailable the connection of an operation that finds the queue of its page full', async () => {
    const { ports, control } = memoryPorts();
    ports.maxWaiting = 1;
    const { EditingSessions } = await import('./session.ts');
    const session = new EditingSessions(ports);
    const alice = await joined(session, ALICE);
    control.hold = true;

    await alice.participant.submit(block(1, 1));
    await settled();
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'a'));
    await alice.participant.submit(text(1, 3, { replica: 1, counter: 2 }, 'b'));

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'unavailable' });
    control.hold = false;
    control.release();
  });
});

describe('Presence', () => {
  test('a replica gets the presence right after joining, and every replica gets it again whenever the users with the page open change', async () => {
    const { sessions } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    assert.deepEqual(alice.presences, [[ALICE]]);

    const bob = await joined(session, BOB);
    assert.deepEqual(bob.presences, [[ALICE, BOB]]);
    assert.deepEqual(alice.presences.at(-1), [ALICE, BOB]);

    // A second tab of Alice changes nobody's presence but its own.
    const tab = await joined(session, ALICE);
    assert.deepEqual(tab.presences, [[ALICE, BOB]]);
    assert.equal(alice.presences.length, 2);
    assert.equal(bob.presences.length, 1);

    await bob.participant.leave();
    assert.deepEqual(alice.presences.at(-1), [ALICE]);
    assert.deepEqual(tab.presences.at(-1), [ALICE]);

    // Alice still has the page open in the other tab.
    await alice.participant.leave();
    assert.deepEqual(tab.presences, [[ALICE, BOB], [ALICE]]);
  });

  test('a replica that the session ends leaves the presence; a rejoin that replaces a connection changes nothing for the others', async () => {
    const { sessions, accesses } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);

    const again = await joined(session, BOB, { replica: 2, seq: 0 });
    assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'replaced' });
    assert.deepEqual(again.presences, [[ALICE, BOB]]);
    assert.equal(alice.presences.length, 2, 'the replica of Bob is still in the session');

    accesses.set(BOB, 'unavailable');
    await again.participant.submit(block(2, 1));
    await settled();
    assert.deepEqual(again.messages.at(-1), { type: 'closed', reason: 'unavailable' });
    assert.deepEqual(alice.presences.at(-1), [ALICE]);
  });

  test('a user who moves to another tab keeps their place, so a replica that joins later gets the list the others have', async () => {
    const { sessions } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    await joined(session, ALICE);
    await alice.participant.leave();

    const again = await joined(session, BOB, { replica: 2, seq: 0 });
    assert.deepEqual(again.presences, [bob.presences.at(-1)]);
    assert.deepEqual(again.presences, [[ALICE, BOB]]);
  });
});

test('a check of the users closes as unavailable a user whose role does not come back in time', async () => {
  const { sessions, ports } = memoryPorts();
  const session = sessions();
  const alice = await joined(session, ALICE);
  const bob = await joined(session, BOB);
  const lookup = ports.access.access;
  ports.access.access = (user, workspace) => (user === BOB ? new Promise(() => {}) : lookup(user, workspace));

  await session.recheck(20);

  assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'unavailable' });
  assert.equal(alice.connection.open, true);
});

test('a check of the users applies what it read only to the connections open when it read it', async () => {
  const { sessions, accesses, ports } = memoryPorts();
  const session = sessions();
  const bob = await joined(session, BOB);
  // The role of Bob is read as it is, then the answer waits until the test lets it go.
  const lookup = ports.access.access;
  let answer: (() => void) | undefined;
  ports.access.access = async (user, workspace) => {
    const read = await lookup(user, workspace);
    if (answer === undefined) await new Promise<void>((resolve) => (answer = resolve));
    return read;
  };

  accesses.delete(BOB);
  const checked = session.recheck(1_000);
  await settled();
  // Bob is added back, and joins again in another tab before the denial read above comes back.
  accesses.set(BOB, 'change');
  const again = await joined(session, BOB);
  answer!();
  await checked;

  assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'forbidden' });
  assert.equal(again.connection.open, true);
});

describe('A change of the page tree', () => {
  test('reaches every connection of the pages of its workspace held here, and every connection when it names no workspace', async () => {
    const { sessions, pageList } = memoryPorts();
    const subPage = pageList[0]!.createSubPage('5f7b9d1e-4a6c-4e8a-9b3d-1c5e7a9b3d63');
    pageList.push(subPage);
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    const below = connection();
    await session.join(below.connection, BOB, subPage.id, undefined);
    const told = () => [alice, bob, below].map((each) => each.trees());

    session.treeChanged('7a0d3c8f-1e5b-4d9f-8c4a-3b6e8f0d2c51');
    assert.deepEqual(told(), [0, 0, 0], 'another workspace is no news for them');
    session.treeChanged(WORKSPACE);
    assert.deepEqual(told(), [1, 1, 1]);
    session.treeChanged();
    assert.deepEqual(told(), [2, 2, 2]);
    assert.deepEqual(alice.messages.slice(1), [], 'it goes through no log');
  });
});

describe('A member who loses the access', () => {
  const OTHER_WORKSPACE = '7a0d3c8f-1e5b-4d9f-8c4a-3b6e8f0d2c51';

  test('leaves the sessions of the pages of the workspace: every connection of theirs closes as forbidden, and gets no more operations', async () => {
    const { sessions, pageList } = memoryPorts();
    const subPage = pageList[0]!.createSubPage('5f7b9d1e-4a6c-4e8a-9b3d-1c5e7a9b3d62');
    pageList.push(subPage);
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    const tab = await joined(session, BOB);
    const below = connection();
    await session.join(below.connection, BOB, subPage.id, undefined);

    session.revoke(OTHER_WORKSPACE, BOB);
    assert.equal(bob.connection.open, true, 'another workspace leaves them alone');

    session.revoke(WORKSPACE, BOB);
    await alice.participant.submit(block(1, 1));
    await settled();

    for (const each of [bob, tab, below]) assert.deepEqual(each.messages.at(-1), { type: 'closed', reason: 'forbidden' });
    assert.deepEqual(alice.presences.at(-1), [ALICE], 'the others see them leave the presence once');
    assert.equal(alice.presences.length, 3);
    assert.deepEqual(alice.of('ack'), [{ type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 }]);
  });

  test('an operation whose check of the sub-page spans the revocation reaches neither the log nor the others', async () => {
    const { sessions, ports, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    const get = ports.pages.get;
    let lookup: (() => void) | undefined;
    ports.pages.get = async (id) => {
      if (id !== PAGE) await new Promise<void>((resolve) => (lookup = resolve));
      return get(id);
    };

    await bob.participant.submit(pageBlock(2, 1, '5f7b9d1e-4a6c-4e8a-9b3d-1c5e7a9b3d62'));
    await settled();
    session.revoke(WORKSPACE, BOB);
    lookup!();
    await settled();

    assert.deepEqual(entries, []);
    assert.deepEqual(alice.of('relayed'), []);
    assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'forbidden' });
  });

  test('an operation dropped because a check of the roles closed its replica during the check of its sub-page is taken once the replica joins again', async () => {
    const { sessions, ports, accesses, entries } = memoryPorts();
    const session = sessions();
    const bob = await joined(session, BOB);
    const get = ports.pages.get;
    let lookup: (() => void) | undefined;
    ports.pages.get = async (id) => {
      if (id !== PAGE && lookup === undefined) await new Promise<void>((resolve) => (lookup = resolve));
      return get(id);
    };
    const operation = pageBlock(1, 1, '5f7b9d1e-4a6c-4e8a-9b3d-1c5e7a9b3d62');

    await bob.participant.submit(operation);
    await settled();
    accesses.set(BOB, 'unavailable');
    await session.recheck(1_000);
    lookup!();
    await settled();
    assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'unavailable' });

    accesses.set(BOB, 'change');
    const again = await joined(session, BOB, { replica: 1, seq: 0 });
    await again.participant.submit(operation);
    await settled();

    assert.deepEqual(again.messages.at(-1), { type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 });
    assert.equal(entries.length, 1);
  });

  test('an operation refused with one it builds on records no counter once its replica has left, so the operations dropped before it can be submitted again', async () => {
    const { sessions, ports, accesses, control, entries } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const get = ports.pages.get;
    let lookup: (() => void) | undefined;
    ports.pages.get = async (id) => {
      if (id !== PAGE && lookup === undefined) await new Promise<void>((resolve) => (lookup = resolve));
      return get(id);
    };
    const independent = pageBlock(1, 3, '5f7b9d1e-4a6c-4e8a-9b3d-1c5e7a9b3d62');

    control.hold = true;
    await alice.participant.submit(block(1, 1));
    await alice.participant.submit({ ...block(1, 2), place: { parent: { replica: 7, counter: 1 }, key: 'a0' } });
    await alice.participant.submit(independent);
    await alice.participant.submit(text(1, 4, { replica: 1, counter: 2 }, 'x'));
    control.hold = false;
    control.release();
    await settled();
    // The page block waits for its sub-page while a check of the roles closes its replica.
    accesses.set(ALICE, 'unavailable');
    await session.recheck(1_000);
    lookup!();
    await settled();
    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'unavailable' });

    accesses.set(ALICE, 'change');
    const again = await joined(session, ALICE, { replica: 1, seq: 1 });
    await again.participant.submit(independent);
    await settled();

    assert.deepEqual(again.messages.at(-1), { type: 'ack', id: { replica: 1, counter: 3 }, seq: 2 });
    assert.equal(entries.length, 2);
  });

  test('every member leaves when the membership of the workspace is deleted', async () => {
    const { sessions } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const viewer = await joined(session, VIEWER);

    session.revoke(WORKSPACE);

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'forbidden' });
    assert.deepEqual(viewer.messages.at(-1), { type: 'closed', reason: 'forbidden' });
  });

  test('a join stopped between the check of the role and its registration takes no replica once it resumes after the revocation, and gets no operation', async () => {
    const { sessions, ports } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    // The replica of each join waits until the test lets it be registered: the role was read before the revocation.
    const add = ports.replicas.add;
    const held: (() => void)[] = [];
    ports.replicas.add = async (page, user) => {
      await new Promise<void>((resolve) => held.push(resolve));
      return add(page, user);
    };

    const bob = connection();
    const bobJoins = session.join(bob.connection, BOB, PAGE, undefined);
    const viewer = connection();
    const viewerJoins = session.join(viewer.connection, VIEWER, PAGE, undefined);
    await settled();
    assert.equal(held.length, 1, 'the first join waits for its replica, the second waits behind it in the queue of the page');

    session.revoke(WORKSPACE, BOB);
    for (let waited = 0; waited < 2; waited++) {
      held.shift()?.();
      await settled();
    }
    assert.equal(await bobJoins, undefined);
    assert.notEqual(await viewerJoins, undefined, 'a revocation of another user does not stop the join');
    await alice.participant.submit(block(1, 1));
    await settled();

    // Closed as unavailable, the client joins again and the role is read anew.
    assert.deepEqual(bob.messages, [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(bob.presences, []);
    assert.deepEqual(alice.presences.at(-1), [ALICE, VIEWER]);
  });

  test('a check of every user with a page open, after revocations may have been missed, closes those who may no longer read it and the joins under way', async () => {
    const { sessions, accesses, ports } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const bob = await joined(session, BOB);
    const viewer = await joined(session, VIEWER);
    const lookup = ports.access.access;
    let reading: (() => void) | undefined;
    ports.access.access = async (user, workspace) => {
      if (user === STRANGER) await new Promise<void>((resolve) => (reading = resolve));
      return lookup(user, workspace);
    };
    accesses.set(STRANGER, 'read');
    const late = connection();
    const lateJoins = session.join(late.connection, STRANGER, PAGE, undefined);
    await settled();

    accesses.delete(BOB);
    accesses.set(VIEWER, 'unavailable');
    await session.recheck(1_000);
    reading!();

    assert.equal(alice.connection.open, true);
    assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'forbidden' });
    assert.deepEqual(viewer.messages.at(-1), { type: 'closed', reason: 'unavailable' });
    assert.equal(await lateJoins, undefined, 'a join under way may have read a role whose revocation was missed');
    assert.deepEqual(late.messages, [{ type: 'closed', reason: 'unavailable' }]);
    assert.deepEqual(alice.presences.at(-1), [ALICE]);
  });
});

describe('Session Closed', () => {
  const deleteBlock = (replica: number, counter: number, block: Id): Operation => ({ type: 'deleteBlock', version: 2, id: { replica, counter }, block });

  test('Close collaboration when a page is deleted: both collaborators learn it from Session Closed, and Gotion accepts no further edits to it', async () => {
    const { sessions, cascade, ports } = memoryPorts();
    const session = sessions();
    const root = await joined(session, ALICE);
    await root.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    const alice = connection();
    const aliceEdits = (await session.join(alice.connection, ALICE, SUB, undefined))!;
    const bob = connection();
    await session.join(bob.connection, BOB, SUB, undefined);

    await root.participant.submit(deleteBlock(1, 2, { replica: 1, counter: 1 }));
    await settled();
    await cascade(session);

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'deleted' });
    assert.deepEqual(bob.messages.at(-1), { type: 'closed', reason: 'deleted' });
    await aliceEdits.submit(block(2, 1));
    await settled();
    assert.deepEqual(await ports.log.after(SUB, 0), []);
    assert.deepEqual(alice.of('ack'), []);
    const late = connection();
    assert.equal(await session.join(late.connection, ALICE, SUB, undefined), undefined);
    assert.deepEqual(late.messages, [{ type: 'closed', reason: 'forbidden' }]);
  });

  test('a join under way when its page is deleted takes no replica: Session Closed once it is in the queue of the page, a join again before', async () => {
    const { sessions, ports, accesses, pageList, replays } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const add = ports.replicas.add;
    const registering: (() => void)[] = [];
    ports.replicas.add = async (page, user) => {
      await new Promise<void>((resolve) => registering.push(resolve));
      return add(page, user);
    };
    const lookup = ports.access.access;
    let reading: (() => void) | undefined;
    ports.access.access = async (user, workspace) => {
      if (user === STRANGER) await new Promise<void>((resolve) => (reading = resolve));
      return lookup(user, workspace);
    };
    accesses.set(STRANGER, 'read');

    const bob = connection();
    const bobJoins = session.join(bob.connection, BOB, PAGE, undefined);
    const late = connection();
    const lateJoins = session.join(late.connection, STRANGER, PAGE, undefined);
    await settled();
    pageList.splice(0);
    session.pageDeleted(PAGE);
    registering.shift()!();
    reading!();
    await settled();
    for (const register of registering.splice(0)) register();
    await settled();

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'deleted' });
    assert.equal(await bobJoins, undefined);
    assert.deepEqual(bob.messages, [{ type: 'closed', reason: 'deleted' }]);
    assert.equal(await lateJoins, undefined, 'a join that read the page before it was deleted');
    assert.deepEqual(late.messages, [{ type: 'closed', reason: 'unavailable' }], 'joining again, the client finds the page gone');
    assert.equal(replays.length, 1, 'the session of the deleted page does not open again');
    assert.deepEqual(alice.presences.at(-1), [ALICE], 'nobody leaves the presence of a closed session');
  });

  test('a join whose read of the page spans its deletion takes no replica, and its client joins again', async () => {
    const { sessions, ports, pageList, replays } = memoryPorts();
    const session = sessions();
    const get = ports.pages.get;
    let reading: (() => void) | undefined;
    ports.pages.get = async (id) => {
      const found = await get(id);
      await new Promise<void>((resolve) => (reading = resolve));
      return found;
    };

    const late = connection();
    const joins = session.join(late.connection, ALICE, PAGE, undefined);
    await settled();
    pageList.splice(0);
    session.pageDeleted(PAGE);
    reading!();

    assert.equal(await joins, undefined);
    assert.deepEqual(late.messages, [{ type: 'closed', reason: 'unavailable' }]);
    assert.equal(replays.length, 0, 'the session of the deleted page does not open again');
  });

  test('a join that reads the log while its page is deleted takes no number of a replica', async () => {
    const { sessions, ports } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const after = ports.log.after;
    let reading: (() => void) | undefined;
    ports.log.after = async (page, seq) => {
      const found = await after(page, seq);
      await new Promise<void>((resolve) => (reading = resolve));
      return found;
    };

    const bob = connection();
    const joins = session.join(bob.connection, BOB, PAGE, undefined);
    await settled();
    session.pageDeleted(PAGE);
    reading!();

    assert.equal(await joins, undefined);
    assert.deepEqual(bob.messages, [{ type: 'closed', reason: 'deleted' }]);
    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'deleted' });
    assert.equal(await ports.replicas.userOf(PAGE, 2), undefined);
  });

  test('an append that commits after its page is deleted writes no snapshot of it', async () => {
    const { sessions, ports, control, stored } = memoryPorts();
    ports.snapshotEvery = 1;
    const session = sessions();
    const alice = await joined(session, ALICE);
    control.hold = true;
    await alice.participant.submit(block(1, 1));
    await settled();

    session.pageDeleted(PAGE);
    control.hold = false;
    control.release();
    await settled();

    assert.equal(stored.get(PAGE), undefined);
  });

  test('a check that cannot read a page held here closes its session as unavailable, and its collaborators join again', async () => {
    const { sessions, ports } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    const get = ports.pages.get;
    ports.pages.get = async () => {
      throw new Error('the database is down');
    };

    await session.recheck(1_000);
    ports.pages.get = get;

    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'unavailable' });
  });

  test('a check after notifications may have been lost closes the sessions of the pages that no longer exist', async () => {
    const { sessions, pageList } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);

    await session.recheck(1_000);
    assert.equal(alice.connection.open, true);

    pageList.splice(0);
    await session.recheck(1_000);
    assert.deepEqual(alice.messages.at(-1), { type: 'closed', reason: 'deleted' });
  });

  test('a page block appended while its page is deleted, whose sub-page the creation holds back until the cascade has looked for the sub-pages, leaves no sub-page', async () => {
    const { sessions, cascade, control, pageList } = memoryPorts();
    const session = sessions();
    const trial = '6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97';
    const root = await joined(session, ALICE);
    await root.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    const inSub = connection();
    const writer = (await session.join(inSub.connection, ALICE, SUB, undefined))!;

    control.holdPages = true;
    await writer.submit(pageBlock(2, 1, trial));
    await settled();
    await root.participant.submit(deleteBlock(1, 2, { replica: 1, counter: 1 }));
    await settled();
    await cascade(session);
    control.holdPages = false;
    control.release();
    await settled();
    await cascade(session);

    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE],
    );
  });
});

test('Leave session: a replica that left gets no more operations, and its own queued ones still reach the log', async () => {
  const { sessions, entries } = memoryPorts();
  const session = sessions();
  const alice = await joined(session, ALICE);
  const bob = await joined(session, BOB);

  await bob.participant.submit(block(2, 1));
  let left = false;
  const leaving = bob.participant.leave().then(() => (left = true));
  assert.equal(left, false);
  await alice.participant.submit(text(1, 2, { replica: 2, counter: 1 }, 'x'));
  await leaving;

  assert.deepEqual(bob.messages.slice(1), [{ type: 'ack', id: { replica: 2, counter: 1 }, seq: 1 }], 'Leave session resolves after the ack of the operation before it');
  await settled();
  assert.equal(entries.length, 2);
  assert.deepEqual(bob.messages.slice(1), [{ type: 'ack', id: { replica: 2, counter: 1 }, seq: 1 }]);
});

describe('Page tree', () => {
  test('Create nested pages: a sub-page inserted in the root page and one inserted in it open from their parents, and belong to the workspace', async () => {
    const { sessions, ports, pageList } = memoryPorts();
    const session = sessions();
    const experiments = SUB;
    const trial = '6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97';
    const root = await joined(session, ALICE);

    await root.participant.submit(pageBlock(1, 1, experiments));
    await settled();
    await setPageMetadata(ports.pages, ports.access, ALICE, experiments, { title: 'Experiments' });
    const inExperiments = connection();
    const writer = (await session.join(inExperiments.connection, ALICE, experiments, undefined))!;
    await writer.submit(pageBlock(2, 1, trial));
    await settled();
    await setPageMetadata(ports.pages, ports.access, ALICE, trial, { title: 'Trial 1' });
    const inTrial = connection();
    await session.join(inTrial.connection, ALICE, trial, undefined);

    assert.deepEqual(root.of('ack'), [{ type: 'ack', id: { replica: 1, counter: 1 }, seq: 1 }]);
    assert.deepEqual(inExperiments.messages, [
      { type: 'joined', replica: 2, seq: 0, snapshot: [] },
      { type: 'ack', id: { replica: 2, counter: 1 }, seq: 1 },
    ]);
    assert.deepEqual(inTrial.messages, [{ type: 'joined', replica: 3, seq: 0, snapshot: [] }]);
    assert.deepEqual(
      pageList.map((page) => [page.metadata.title, page instanceof SubPage ? page.parent : null, page.workspace]),
      [
        ['', null, WORKSPACE],
        ['Experiments', PAGE, WORKSPACE],
        ['Trial 1', experiments, WORKSPACE],
      ],
    );
  });

  test('Delete a page and its descendants permanently: its sub-pages and the content of each go, also a sub-page whose deletion a stop cut off and the replay at start did not complete', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { sessions, cascade, ports, pageList, deletedPages, stored } = memoryPorts();
    const experiments = SUB;
    const trial = '6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97';
    const old = '7b9d1f3a-6c8e-4a0b-9d2f-5e7a9c1e3f08';
    const deleteBlock = (replica: number, counter: number, block: Id): Operation => ({ type: 'deleteBlock', version: 2, id: { replica, counter }, block });
    const session = sessions();
    const root = await joined(session, ALICE);
    await root.participant.submit(pageBlock(1, 1, experiments));
    await settled();
    const inExperiments = connection();
    const writer = (await session.join(inExperiments.connection, ALICE, experiments, undefined))!;
    await writer.submit(block(2, 1));
    await writer.submit(pageBlock(2, 2, trial));
    await writer.submit(pageBlock(2, 3, old));
    await settled();
    const inTrial = connection();
    await (await session.join(inTrial.connection, ALICE, trial, undefined))!.submit(block(3, 1));
    await settled();

    // Editing stops after the append of the deletion of a page block, before Kafka acknowledges the Page Deleted of its sub-page.
    const pageDeleted = ports.publisher.pageDeleted;
    ports.publisher.pageDeleted = async () => {
      throw new Error('Kafka is down');
    };
    await writer.submit(deleteBlock(2, 4, { replica: 2, counter: 3 }));
    await settled();
    session.close();
    ports.publisher.pageDeleted = pageDeleted;
    t.mock.timers.tick(1000);
    await settled();
    assert.ok(pageList.some((page) => page.id === old));

    // Restarted, Editing cannot read Experiments during the replay at start, which leaves it to its next join.
    const restarted = sessions();
    const get = ports.pages.get;
    ports.pages.get = async (id) => {
      if (id === experiments) throw new Error('the database is down');
      return get(id);
    };
    await restarted.replay();
    ports.pages.get = get;
    const again = await joined(restarted, ALICE, { replica: 1, seq: 1 });
    await again.participant.submit(deleteBlock(1, 2, { replica: 1, counter: 1 }));
    await settled();
    assert.ok(!deletedPages.some((event) => event.pageId === old), 'only the deletion of Experiments can find the sub-page');
    await cascade(restarted);

    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE],
    );
    assert.deepEqual(new Set(deletedPages.map((event) => event.pageId)), new Set([experiments, trial, old]));
    for (const page of [experiments, trial]) {
      assert.deepEqual(await ports.log.after(page, 0), [], 'the content of the page is gone with it');
      assert.equal(stored.get(page), undefined);
    }
    const tree = new PageBlockTree(PAGE);
    for (const { operation } of await ports.log.after(PAGE, 0)) tree.apply(operation);
    assert.deepEqual(tree.pageBlocks(), [], 'Experiments no longer appears in its parent page');
    const late = connection();
    await restarted.join(late.connection, ALICE, experiments, undefined);
    assert.deepEqual(late.messages, [{ type: 'closed', reason: 'forbidden' }]);
  });

  test('deleting a workspace deletes its root page, every page under it and their sessions', async () => {
    const { sessions, cascade, ports, pageList, deletedPages } = memoryPorts();
    const session = sessions();
    const trial = '6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97';
    const root = await joined(session, ALICE);
    await root.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    const inSub = connection();
    await (await session.join(inSub.connection, BOB, SUB, undefined))!.submit(pageBlock(2, 1, trial));
    await settled();

    await deleteRootPage(ports.pages, ports.publisher, WORKSPACE);
    await cascade(session);

    assert.deepEqual(pageList, []);
    assert.deepEqual(new Set(deletedPages.map((event) => event.pageId)), new Set([PAGE, SUB, trial]));
    assert.deepEqual(root.messages.at(-1), { type: 'closed', reason: 'deleted' });
    assert.deepEqual(inSub.messages.at(-1), { type: 'closed', reason: 'deleted' });
  });

  test('Protect the root page: no page block can hold it, so deleting a page block never deletes it', async () => {
    const { sessions, pageList, entries, deletedPages } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);

    await alice.participant.submit(pageBlock(1, 1, PAGE));
    await settled();
    await alice.participant.submit({ type: 'deleteBlock', version: 2, id: { replica: 1, counter: 2 }, block: { replica: 1, counter: 1 } });
    await settled();

    assert.deepEqual(alice.of('refused'), [
      { type: 'refused', ids: [{ replica: 1, counter: 1 }], reason: 'invalid' },
      { type: 'refused', ids: [{ replica: 1, counter: 2 }], reason: 'invalid' },
    ]);
    assert.deepEqual(entries, []);
    assert.deepEqual(deletedPages, []);
    assert.deepEqual(pageList.map((page) => page.id), [PAGE]);
  });
});

describe('Snapshots and the replay at start', () => {
  const deleteBlock = (replica: number, counter: number, block: Id): Operation => ({ type: 'deleteBlock', version: 2, id: { replica, counter }, block });

  test('writes a snapshot every so many operations of a page beside its queue, so an operation submitted while it is written gets its ack at once', async () => {
    const { ports, sessions, control, stored } = memoryPorts();
    ports.snapshotEvery = 2;
    const session = sessions();
    const alice = await joined(session, ALICE);
    control.holdSnapshots = true;
    await alice.participant.submit(block(1, 1));
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'a'));
    await settled();

    const submitted = performance.now();
    await alice.participant.submit(text(1, 3, { replica: 1, counter: 2 }, 'b'));
    await settled();
    const ack = performance.now() - submitted;

    assert.deepEqual(alice.of('ack').map((message) => message.seq), [1, 2, 3]);
    assert.equal(stored.get(PAGE), undefined, 'the snapshot is still being written');
    assert.ok(ack < 50, `the ack took ${ack} ms`);
    control.release();
    await settled();
    assert.deepEqual(stored.get(PAGE), { seq: 2, operations: [block(1, 1), text(1, 2, { replica: 1, counter: 1 }, 'a')] });
  });

  test('restarted, Editing replays a page from its last snapshot and the log after it, and finds the tree of the whole log, the counters of its replicas included', async () => {
    const { ports, sessions, entries, reads, stored } = memoryPorts();
    ports.snapshotEvery = 3;
    const session = sessions();
    const alice = await joined(session, ALICE);
    const second = { ...block(1, 5), at: { parent: { replica: 1, counter: 4 }, side: 'right' }, place: { parent: null, key: 'a1' } } as Operation;
    for (const operation of [block(1, 1), text(1, 2, { replica: 1, counter: 1 }, 'ab'), text(1, 4, { replica: 1, counter: 3 }, 'c'), second, deleteBlock(1, 6, second.id)]) {
      await alice.participant.submit(operation);
    }
    await settled();
    assert.deepEqual(stored.get(PAGE), { seq: 3, operations: [block(1, 1), text(1, 2, { replica: 1, counter: 1 }, 'abc')] });
    session.close();

    const restarted = sessions();
    reads.length = 0;
    await restarted.replay();

    assert.deepEqual(reads, [3], 'the replay reads the log after the snapshot');
    const tree = new PageBlockTree(PAGE);
    for (const { operation } of entries) tree.apply(operation);
    assert.equal(stored.get(PAGE)?.seq, 5);
    assert.deepEqual(PageBlockTree.restore(PAGE, stored.get(PAGE)!.operations).blocks(), tree.blocks());
    const bob = await joined(restarted, BOB);
    const again = await joined(restarted, ALICE, { replica: 1, seq: 5 });
    await again.participant.submit(text(1, 4, { replica: 1, counter: 3 }, 'c'));
    await bob.participant.submit(text(2, 7, { replica: 1, counter: 4 }, 'd'));
    await bob.participant.submit({ type: 'updateBlock', version: 2, id: { replica: 2, counter: 8 }, block: second.id, content: { type: 'code' } });
    await settled();
    assert.deepEqual(again.of('ack'), [{ type: 'ack', id: { replica: 1, counter: 4 }, seq: 3 }], 'acknowledged again, not appended twice');
    assert.deepEqual(bob.of('ack'), [{ type: 'ack', id: { replica: 2, counter: 7 }, seq: 6 }]);
    assert.deepEqual(bob.of('refused'), [{ type: 'refused', ids: [{ replica: 2, counter: 8 }], reason: 'invalid' }]);
  });

  test('a snapshot stops before an operation whose sub-pages are still being deleted, so the replay at start deletes them after a stop, with no operation after it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ports, sessions, control, pageList, stored } = memoryPorts();
    ports.snapshotEvery = 2;
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    control.pagesDown = true;
    await alice.participant.submit(deleteBlock(1, 2, { replica: 1, counter: 1 }));
    await alice.participant.leave();
    await settled();
    session.close();
    t.mock.timers.tick(1000);
    await settled();
    assert.equal(stored.get(PAGE)?.seq, 1, 'the snapshot stops before the deletion of the page block');
    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE, SUB],
    );

    control.pagesDown = false;
    await sessions().replay();
    await settled();

    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE],
    );
  });

  test('restarted after the append of a page block whose reply was lost, Editing creates its sub-page at start, from the snapshot and the log after it', async () => {
    const { ports, sessions, control, pageList, reads, stored } = memoryPorts();
    ports.snapshotEvery = 1;
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await settled();
    assert.equal(stored.get(PAGE)?.seq, 1);
    control.lostReply = true;
    await alice.participant.submit(pageBlock(1, 2, SUB));
    await settled();
    session.close();
    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE],
    );

    control.lostReply = false;
    reads.length = 0;
    await sessions().replay();

    assert.deepEqual(reads, [1], 'the replay reads the log after the snapshot');
    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE, SUB],
    );
    assert.equal(stored.get(PAGE)?.seq, 2);
  });

  test('a snapshot that was written but whose reply was lost counts as written, so the next ones go on from it and the page still leaves the memory', async () => {
    const { ports, sessions, control, stored, reads, failures } = memoryPorts();
    ports.snapshotEvery = 1;
    const session = sessions();
    const alice = await joined(session, ALICE);
    control.lostSnapshotReply = true;
    await alice.participant.submit(block(1, 1));
    await settled();
    control.lostSnapshotReply = false;
    await alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'a'));
    await alice.participant.leave();
    await settled();
    assert.equal(failures.length, 1);
    assert.equal(stored.get(PAGE)?.seq, 2);

    reads.length = 0;
    await joined(session, BOB);

    assert.deepEqual(reads, [2, 2], 'the page left the memory: its replay and the join start after the snapshot');
  });

  test('a page nobody has open any more goes into its snapshot and leaves the memory: the next join replays only the log after it', async () => {
    const { sessions, reads, stored, replays } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await alice.participant.leave();
    await settled();
    assert.deepEqual(stored.get(PAGE), { seq: 1, operations: [block(1, 1)] });

    reads.length = 0;
    const bob = await joined(session, BOB);

    assert.equal(replays.length, 2);
    assert.deepEqual(reads, [1, 1], 'the replay and the join read the log after the snapshot');
    assert.deepEqual(bob.messages, [{ type: 'joined', replica: 2, seq: 1, snapshot: [block(1, 1)] }]);
  });

  test('a page leaves the memory also when an operation, whose connection closed while it waited for its role, comes into the queue while the page is leaving', async () => {
    const { ports, sessions, control, reads } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await settled();
    const lookup = ports.access.access;
    let answer: (() => void) | undefined;
    ports.access.access = async (user, workspace) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return lookup(user, workspace);
    };
    const late = alice.participant.submit(text(1, 2, { replica: 1, counter: 1 }, 'a'));
    await settled();
    control.holdSnapshots = true;
    alice.participant.gone();
    await settled();
    answer!();
    await late;
    control.holdSnapshots = false;
    control.release();
    await settled();
    ports.access.access = lookup;

    reads.length = 0;
    await joined(session, BOB);

    assert.deepEqual(reads, [1, 1], 'the page left the memory: its replay and the join start after the snapshot');
  });

  test('the replay at start takes only the pages of this instance, those whose FNV-1a hash modulo the number of instances is its ordinal', async () => {
    const { ports, sessions, entries, stored } = memoryPorts();
    entries.push({ seq: 1, operation: block(9, 1) });
    ports.instances = 2;
    ports.ordinal = 1 - instanceOf(PAGE, 2);

    await sessions().replay();
    assert.equal(stored.get(PAGE), undefined, 'the page of the other instance is left to it');

    ports.ordinal = instanceOf(PAGE, 2);
    await sessions().replay();
    assert.equal(stored.get(PAGE)?.seq, 1);
  });

  test('the instance of a page is the 32-bit FNV-1a hash of its id in lower case modulo the number of instances, as the gateway computes it', () => {
    assert.equal(instanceOf('foobar', 2 ** 32), 0xbf9cf968);
    assert.equal(instanceOf('FooBar', 2 ** 32), 0xbf9cf968);
    assert.equal(instanceOf(PAGE, 1), 0);
    // Same page ids as services/gateway/internal/proxy/websocket_test.go, with their expected ordinals for N = 2 and N = 3.
    const vectors: [string, number, number][] = [
      ['7a9e0000-0000-4000-8000-000000000001', 0, 0],
      ['7a9e0000-0000-4000-8000-000000000002', 1, 0],
      ['7a9e0000-0000-4000-8000-000000000003', 0, 1],
      ['7a9e0000-0000-4000-8000-000000000004', 1, 1],
      ['7a9e0000-0000-4000-8000-000000000005', 0, 2],
      ['7a9e0000-0000-4000-8000-000000000006', 1, 2],
      ['6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97', 0, 2],
    ];
    for (const [id, mod2, mod3] of vectors) {
      assert.equal(instanceOf(id, 2), mod2);
      assert.equal(instanceOf(id.toUpperCase(), 2), mod2);
      assert.equal(instanceOf(id, 3), mod3);
      assert.equal(instanceOf(id.toUpperCase(), 3), mod3);
    }
  });

  test('the replay at start ends once the deletions of sub-pages it started are done, Page Deleted published included, and a join waits for it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ports, sessions, control, pageList } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    control.pagesDown = true;
    await alice.participant.submit(deleteBlock(1, 2, { replica: 1, counter: 1 }));
    await settled();
    session.close();
    t.mock.timers.tick(1000);
    await settled();
    control.pagesDown = false;
    const publish = ports.publisher.pageDeleted;
    let published: (() => void) | undefined;
    ports.publisher.pageDeleted = async (event) => {
      await new Promise<void>((resolve) => (published = resolve));
      return publish(event);
    };

    let replayed = false;
    const restarted = sessions();
    const replaying = restarted.replay().then(() => (replayed = true));
    await settled();
    assert.equal(replayed, false, 'Page Deleted of the sub-page is not published yet');
    let answered = false;
    const bob = joined(restarted, BOB).then(() => (answered = true));
    await settled();
    assert.equal(answered, false, 'a join waits for the replay at start');
    published!();
    await replaying;
    await bob;

    assert.deepEqual(
      pageList.map((page) => page.id),
      [PAGE],
    );
  });

  test('a join is not held up by the snapshot written as the page leaves memory', async () => {
    const { sessions, control, stored, reads } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await settled();
    control.holdSnapshots = true;
    await alice.participant.leave();
    await settled();

    const bob = await joined(session, BOB);

    assert.deepEqual(bob.messages, [{ type: 'joined', replica: 2, seq: 1, snapshot: [block(1, 1)] }]);
    control.holdSnapshots = false;
    control.release();
    await settled();
    assert.equal(stored.get(PAGE)?.seq, 1);
    reads.length = 0;
    await joined(session, VIEWER);
    assert.deepEqual(reads, [1], 'the page stays in memory while Bob has it open: the join reads the log after the snapshot, with no replay');
  });

  test('the operations a deletion of sub-pages held out of the snapshot go into it once the deletion ends, while the page stays open', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ports, sessions, control, stored } = memoryPorts();
    ports.snapshotEvery = 2;
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(pageBlock(1, 1, SUB));
    await settled();
    control.pagesDown = true;
    await alice.participant.submit(deleteBlock(1, 2, { replica: 1, counter: 1 }));
    await alice.participant.submit(block(1, 3));
    await alice.participant.submit(text(1, 4, { replica: 1, counter: 3 }, 'a'));
    await alice.participant.submit(text(1, 5, { replica: 1, counter: 4 }, 'b'));
    await settled();
    assert.equal(stored.get(PAGE)?.seq, 1);

    control.pagesDown = false;
    t.mock.timers.tick(1000);
    await settled();
    await settled();

    assert.equal(stored.get(PAGE)?.seq, 5);
  });

  test('a page whose last connection closes while an operation waits for its append leaves memory once that operation is in the snapshot too', async () => {
    const { sessions, control, stored, reads } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    control.hold = true;
    await alice.participant.submit(block(1, 1));
    await settled();
    alice.participant.gone();
    await settled();
    control.hold = false;
    control.release();
    await settled();
    await settled();
    assert.equal(stored.get(PAGE)?.seq, 1);

    reads.length = 0;
    await joined(session, BOB);

    assert.deepEqual(reads, [1, 1], 'the page left the memory: its replay and the join start after the snapshot');
  });

  test('a page whose snapshot was being written as it left memory leaves it once the operations of a collaborator who came and went meanwhile are in the snapshot too', async () => {
    const { sessions, control, stored, reads } = memoryPorts();
    const session = sessions();
    const alice = await joined(session, ALICE);
    await alice.participant.submit(block(1, 1));
    await settled();
    control.holdSnapshots = true;
    await alice.participant.leave();
    await settled();
    const bob = await joined(session, BOB);
    await bob.participant.submit(text(2, 2, { replica: 1, counter: 1 }, 'a'));
    await bob.participant.leave();
    await settled();
    control.holdSnapshots = false;
    control.release();
    for (let i = 0; i < 5; i++) await settled();
    assert.equal(stored.get(PAGE)?.seq, 2);

    reads.length = 0;
    await joined(session, VIEWER);

    assert.deepEqual(reads, [2, 2], 'the page left the memory: its replay and the join start after the snapshot');
  });

  test('the replay at start goes on when a page cannot be read, and leaves that page to its next join', async () => {
    const OTHER = '7a9c1e3f-5b7d-4f9a-8c2e-4d6f8a0c2e57';
    const { ports, sessions, entries, failures, pageList, stored } = memoryPorts();
    entries.push({ seq: 1, operation: block(9, 1) });
    pageList.push(new RootPage(OTHER, '8b0d2f4a-6c8e-4a0b-9d3f-5e7a9b1d3f68'));
    await ports.log.append(OTHER, 1, block(9, 1));
    const get = ports.pages.get;
    ports.pages.get = async (id) => {
      if (id === PAGE) throw new Error('the database is down');
      return get(id);
    };

    await sessions().replay();

    assert.equal(failures.length, 1);
    assert.equal(stored.get(PAGE), undefined);
    assert.equal(stored.get(OTHER)?.seq, 1);
  });

  test('the replay at start passes over a page that no longer exists, whose log stays', async () => {
    const { sessions, entries, failures, pageList, stored } = memoryPorts();
    entries.push({ seq: 1, operation: block(9, 1) });
    pageList.splice(0);

    await sessions().replay();

    assert.deepEqual(failures, []);
    assert.equal(stored.get(PAGE), undefined);
  });
});
