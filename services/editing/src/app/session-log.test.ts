import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Id, Operation, PageId, Seq } from '../domain/document.ts';
import { LogExtendedError, PageLog, type Collaborators, type SessionLog } from './session-log.ts';

const page = 'a3bb189e-8bf9-3888-9912-ace4e6543002';
const edit = (counter: number): Operation => ({ type: 'insertText', version: 2, id: { replica: 2, counter }, at: { parent: null, side: 'right' }, text: 'a' });

// A session log whose appends commit only when the test says so, and collaborators that record the acks.
function fakes(lastSeq: Seq) {
  const commits: { seq: Seq; commit: () => void; refuse: () => void }[] = [];
  const log: SessionLog = {
    lastSeq: async () => lastSeq,
    append: (_page, seq) =>
      new Promise((resolve, reject) => commits.push({ seq, commit: resolve, refuse: () => reject(new LogExtendedError(page, seq)) })),
    after: async () => [],
    find: async () => undefined,
    drop: async () => {},
  };
  const acks: { page: PageId; id: Id; seq: Seq }[] = [];
  const collaborators: Collaborators = { ack: (page, id, seq) => void acks.push({ page, id, seq }) };
  return { log, collaborators, commits, acks };
}

test('an operation is appended at the next seq of the page and acknowledged only once the append commits', async () => {
  const { log, collaborators, commits, acks } = fakes(41);
  const pageLog = await PageLog.open(page, log, collaborators);

  const appended = pageLog.append(edit(5));
  await setImmediate();
  assert.deepEqual(commits.map((c) => c.seq), [42]);
  assert.deepEqual(acks, [], 'no ack before the commit');

  commits[0]!.commit();
  assert.equal(await appended, 42);
  assert.deepEqual(acks, [{ page, id: { replica: 2, counter: 5 }, seq: 42 }]);
  assert.equal(pageLog.seq, 42);
});

test('an append refused because another instance extended the log acknowledges nothing, now or later', async () => {
  const { log, collaborators, commits, acks } = fakes(0);
  const pageLog = await PageLog.open(page, log, collaborators);

  const first = pageLog.append(edit(1));
  await setImmediate();
  commits[0]!.refuse();
  await assert.rejects(first, LogExtendedError);

  const second = pageLog.append(edit(2));
  await setImmediate();
  commits[1]!.refuse();
  await assert.rejects(second, LogExtendedError);

  assert.deepEqual(commits.map((c) => c.seq), [1, 1], 'the stale instance never skips past the seq it found taken');
  assert.deepEqual(acks, []);
  assert.equal(pageLog.seq, 0);
});

test('the ack also waits for what has to follow the commit, and none leaves when that fails, while the operation keeps its seq', async () => {
  const { log, collaborators, commits, acks } = fakes(0);
  const pageLog = await PageLog.open(page, log, collaborators);
  const { promise: created, reject: fail } = Promise.withResolvers<void>();

  const appended = pageLog.append(edit(1), () => created);
  await setImmediate();
  commits[0]!.commit();
  await setImmediate();
  assert.deepEqual(acks, [], 'no ack before what follows the commit');

  fail(new Error('the database is down'));
  await assert.rejects(appended, /the database is down/);
  assert.deepEqual(acks, []);
  assert.equal(pageLog.seq, 1);
});
