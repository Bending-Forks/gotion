import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Operation } from '@gotion/crdt';
import { RootPage } from './page.ts';
import { buildsOn, sameOperation } from './session.ts';

const typed = (replica: number, counter: number, text: string): Operation => ({ type: 'insertText', version: 2, id: { replica, counter }, at: { parent: null, side: 'right' }, text });
const session = () => new RootPage('1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41', '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40').openSession();

test('an operation builds on another when it refers to its id or to an id it inserted, and on the ones built on it only when given them', () => {
  const block: Operation = { type: 'insertBlock', version: 2, id: { replica: 1, counter: 1 }, at: { parent: null, side: 'right' }, place: { parent: null, key: 'a0' }, content: { type: 'text' } };
  const word: Operation = { type: 'insertText', version: 2, id: { replica: 1, counter: 2 }, at: { parent: { replica: 1, counter: 1 }, side: 'right' }, text: 'ciao' };
  const after = (counter: number): Operation => ({ type: 'insertText', version: 2, id: { replica: 1, counter: 9 }, at: { parent: { replica: 1, counter }, side: 'right' }, text: '!' });

  assert.equal(buildsOn(word, [block]), true, 'its parent');
  assert.equal(buildsOn(after(5), [word]), true, 'the last character of a text');
  assert.equal(buildsOn(after(6), [word]), false, 'past the text');
  assert.equal(buildsOn({ type: 'deleteText', version: 2, id: { replica: 1, counter: 9 }, ranges: [{ replica: 1, counter: 4, length: 5 }] }, [word]), true, 'a range over it');
  assert.equal(buildsOn({ type: 'deleteText', version: 2, id: { replica: 1, counter: 9 }, ranges: [{ replica: 2, counter: 2, length: 4 }] }, [word]), false, 'the same counters of another replica');
  assert.equal(buildsOn({ type: 'setMark', version: 2, id: { replica: 1, counter: 9 }, mark: 'bold', applied: true, start: { element: { replica: 1, counter: 3 }, side: 'before' }, end: null }, [word]), true, 'the start of a mark');
  assert.equal(buildsOn({ type: 'moveBlock', version: 2, id: { replica: 1, counter: 9 }, block: { replica: 3, counter: 1 }, place: { parent: { replica: 1, counter: 1 }, key: 'a0' } }, [block]), true, 'the place of a move');
  assert.equal(buildsOn({ type: 'updateBlock', version: 2, id: { replica: 1, counter: 9 }, block: { replica: 3, counter: 1 }, content: { type: 'text' } }, [block]), false, 'another block');
  assert.equal(buildsOn(after(5), [block]), false, 'only through a text it is not given');
});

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
