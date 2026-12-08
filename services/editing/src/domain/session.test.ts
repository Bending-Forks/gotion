import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation } from '@gotion/crdt';
import { RootPage } from './page.ts';
import { sameOperation, SessionClosedError } from './session.ts';

const typed = (replica: number, counter: number, text: string): Operation => ({ type: 'insertText', version: 2, id: { replica, counter }, at: { parent: null, side: 'right' }, text });
const session = () => new RootPage('1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41', '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40').openSession();

test('a page opens its session with its own id and workspace, and no replica in it', () => {
  const opened = session();
  assert.equal(opened.page, '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41');
  assert.equal(opened.workspace, '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40');
  assert.deepEqual(opened.replicas(), []);
});

test('a replica takes part in the session from its join to its leave', () => {
  const opened = session();
  opened.join(1, 'alice');
  opened.join(2, 'alice');
  opened.leave(1);
  assert.deepEqual(opened.replicas(), [2]);
  assert.equal(opened.collaborator(2), 'alice');
  assert.equal(opened.collaborator(1), undefined);
});

test('the presence is the users of the replicas in the session, each once, in the order they came, each keeping their place while one of their replicas stays', () => {
  const opened = session();
  assert.deepEqual(opened.presence(), []);
  opened.join(1, 'alice');
  opened.join(2, 'bob');
  opened.join(3, 'alice');
  assert.deepEqual(opened.presence(), ['alice', 'bob'], 'two tabs of the same user count once');
  opened.join(3, 'alice');
  opened.leave(1);
  assert.deepEqual(opened.presence(), ['alice', 'bob'], 'the user keeps their place while another tab of theirs is in the session');

  opened.leave(3);
  assert.deepEqual(opened.presence(), ['bob']);
  opened.join(1, 'alice');
  assert.deepEqual(opened.presence(), ['bob', 'alice']);
});

test('a closed session lets every replica go and takes no join', () => {
  const opened = session();
  opened.join(1, 'alice');
  assert.equal(opened.closed, false);

  opened.close();
  assert.equal(opened.closed, true);
  assert.deepEqual(opened.replicas(), []);
  assert.deepEqual(opened.presence(), []);
  assert.throws(() => opened.join(2, 'bob'), SessionClosedError);
  assert.throws(() => opened.join(1, 'alice'), SessionClosedError, 'not even a replica that was in it');
});

test('the next operation of a replica carries its number and a counter past every one it used, each character of a text included', () => {
  const opened = session();
  assert.equal(opened.follows(1, typed(1, 1, 'a')), true);
  assert.equal(opened.follows(1, typed(2, 1, 'a')), false, 'another number');

  opened.record(typed(1, 1, '😀ab'));
  assert.equal(opened.follows(1, typed(1, 3, 'x')), false, 'the text took the counters 1 to 3, one per code point');
  assert.equal(opened.follows(1, typed(1, 4, 'x')), true);

  opened.record(typed(1, 9, 'x'));
  opened.record(typed(1, 5, 'x'));
  assert.equal(opened.follows(1, typed(1, 9, 'x')), false, 'an older operation does not take the counter back');
  assert.equal(opened.follows(2, typed(2, 1, 'x')), true, 'each replica has counters of its own');
});

test('two operations are the same when their canonical JSON is, whatever the order of their keys', () => {
  const reordered = { text: 'a', at: { side: 'right', parent: null }, id: { counter: 1, replica: 1 }, version: 2, type: 'insertText' } as Operation;
  assert.equal(sameOperation(typed(1, 1, 'a'), reordered), true);
  assert.equal(sameOperation(typed(1, 1, 'a'), typed(1, 1, 'b')), false);
});
