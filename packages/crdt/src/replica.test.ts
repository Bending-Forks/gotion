import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildsOn,
  decodeOperation,
  keyBetween,
  PROTOCOL_VERSION,
  Replica,
  type BlockContent,
  type DeleteBlock,
  type DeleteText,
  type Id,
  type InsertBlock,
  type InsertText,
  type JoinBlock,
  type Mark,
  type MoveBlock,
  type Operation,
  type SetMark,
  type ShownBlock,
  type Span,
  type TreePlace,
  type UpdateBlock,
} from './index.ts';

const TEXT: BlockContent = { type: 'text' };
const version = PROTOCOL_VERSION;

/** The greatest counter an operation takes: an insertion of text takes one per character. */
function lastCounter(operation: Operation): number {
  return operation.type === 'insertText' ? operation.id.counter + [...operation.text].length - 1 : operation.id.counter;
}

// A client that makes operations on its own replica, with a Lamport clock, and receives those of
// the others.
class Client {
  readonly replica = new Replica();
  readonly #number: number;
  #counter = 0;

  constructor(number: number) {
    this.#number = number;
  }

  receive(...operations: Operation[]): void {
    for (const operation of operations) {
      this.replica.apply(operation);
      this.#counter = Math.max(this.#counter, lastCounter(operation));
    }
  }

  /** Inserts a block with its marker right after `after`, at `place` in the tree. */
  insertBlock(after: Id | null, place: TreePlace, content: BlockContent = TEXT): InsertBlock {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'insertBlock', version, id, at, place, content }));
  }

  /** Types `text` right after `after`. */
  type(after: Id, text: string): InsertText {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'insertText', version, id, at, text }));
  }

  update(block: Id, content: BlockContent): UpdateBlock {
    return this.#make((id) => ({ type: 'updateBlock', version, id, block, content }));
  }

  move(block: Id, place: TreePlace): MoveBlock {
    return this.#make((id) => ({ type: 'moveBlock', version, id, block, place }));
  }

  deleteBlock(block: Id): DeleteBlock {
    return this.#make((id) => ({ type: 'deleteBlock', version, id, block }));
  }

  erase(...ids: Id[]): DeleteText {
    const ranges = ids.map((id) => ({ ...id, length: 1 }));
    return this.#make((id) => ({ type: 'deleteText', version, id, ranges }));
  }

  /** Applies `mark` to the characters from `first` to `last`, or removes it; a link carries `url`. */
  mark(mark: Mark, first: Id, last: Id, applied = true, url?: string): SetMark {
    const { start, end } = this.replica.anchors(mark, first, last);
    return this.#make((id) => ({ type: 'setMark', version, id, mark, applied, ...(url === undefined ? {} : { url }), start, end }));
  }

  /** Joins `block` to the block before, with its join point right after `after`, the end of that block. */
  join(block: Id, after: Id): JoinBlock {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'joinBlock', version, id, block, at }));
  }

  #make<T extends Operation>(build: (id: Id) => T): T {
    const operation = build({ replica: this.#number, counter: this.#counter + 1 });
    this.receive(operation);
    return operation;
  }
}

/** Every order of the operations of `lists` that keeps the order of each list. */
function* interleavings(lists: readonly (readonly Operation[])[]): Generator<Operation[]> {
  if (lists.every((list) => list.length === 0)) {
    yield [];
    return;
  }
  for (const [index, list] of lists.entries()) {
    const [first, ...rest] = list;
    if (first === undefined) {
      continue;
    }
    for (const tail of interleavings(lists.with(index, rest))) {
      yield [first, ...tail];
    }
  }
}

/**
 * Applies `base`, then the operations each client made concurrently, one list per client, in every
 * order a replica can receive them, and checks that every order shows the same blocks. Returns them.
 */
function merge(base: readonly Operation[], ...concurrent: (readonly Operation[])[]): ShownBlock[] {
  let first: ShownBlock[] | undefined;
  for (const order of interleavings(concurrent)) {
    const client = new Client(99);
    client.receive(...base, ...order);
    const blocks = client.replica.blocks();
    if (first === undefined) {
      first = blocks;
    } else {
      assert.deepEqual(blocks, first, `order ${order.map((operation) => JSON.stringify(operation.id)).join(' ')}`);
    }
  }
  assert.ok(first);
  return first;
}

type Shown = readonly (string | Shown)[];

/** The text of each block, followed by the blocks nested in it, if any, in an array. */
function texts(blocks: readonly ShownBlock[]): Shown {
  return blocks.flatMap((block) => {
    const text = block.text.map((span) => span.text).join('');
    return block.children.length === 0 ? [text] : [text, texts(block.children)];
  });
}

/**
 * Alice with a page of one block per text, typed one after the other at the top of the page, and
 * Bob and Carol who received it. Each block is named by its text.
 */
function page(...names: string[]) {
  const alice = new Client(1);
  const base: Operation[] = [];
  const blocks = new Map<string, InsertBlock>();
  const typed = new Map<string, InsertText>();
  let after: Id | null = null;
  let key: string | null = null;
  for (const name of names) {
    key = keyBetween(key, null);
    const block = alice.insertBlock(after, { parent: null, key });
    const text = alice.type(block.id, name);
    base.push(block, text);
    blocks.set(name, block);
    typed.set(name, text);
    after = { replica: text.id.replica, counter: lastCounter(text) };
  }
  const bob = new Client(2);
  const carol = new Client(3);
  bob.receive(...base);
  carol.receive(...base);
  const find = <T>(map: ReadonlyMap<string, T>, name: string): T => {
    const found = map.get(name);
    assert.ok(found, name);
    return found;
  };
  return {
    alice,
    bob,
    carol,
    base,
    /** The id of the block named `name`. */
    block: (name: string): Id => find(blocks, name).id,
    /** The place in the tree where the block named `name` was inserted. */
    place: (name: string): TreePlace => find(blocks, name).place,
    /** The id of the character at `index` of the text of the block named `name`. */
    char: (name: string, index: number): Id => {
      const text = find(typed, name);
      return { replica: text.id.replica, counter: text.id.counter + index };
    },
    /** The id of the last character of the text of the block named `name`. */
    end: (name: string): Id => {
      const text = find(typed, name);
      return { replica: text.id.replica, counter: lastCounter(text) };
    },
  };
}

describe('Replica, dividing and joining neighbouring blocks', () => {
  test('a character typed right where a block is divided ends up in one of the two blocks', () => {
    const p = page('Hello world');
    const a = p.alice.insertBlock(p.char('Hello world', 5), p.place('Hello world'));
    const b = p.bob.type(p.char('Hello world', 5), 'X');

    const shown = texts(merge(p.base, [a], [b]));
    assert.ok(
      JSON.stringify(shown) === JSON.stringify(['Hello X', 'world']) || JSON.stringify(shown) === JSON.stringify(['Hello ', 'Xworld']),
      JSON.stringify(shown),
    );
  });

  test('a block divided twice at the same place at once gives an empty block between the parts', () => {
    const p = page('Hello world');
    const a = p.alice.insertBlock(p.char('Hello world', 5), p.place('Hello world'));
    const b = p.bob.insertBlock(p.char('Hello world', 5), p.place('Hello world'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Hello ', '', 'world']);
  });

  test('a block divided at two places at once gives three blocks in the order of its text', () => {
    const p = page('one two three');
    const a = p.alice.insertBlock(p.char('one two three', 3), p.place('one two three'));
    const b = p.bob.insertBlock(p.char('one two three', 7), p.place('one two three'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['one ', 'two ', 'three']);
  });

  test('a block joined while it is divided gives its first part to the block before', () => {
    const p = page('Hello', 'big world');
    const a = p.alice.join(p.block('big world'), p.end('Hello'));
    const b = p.bob.insertBlock(p.char('big world', 3), p.place('big world'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Hellobig ', 'world']);
  });

  test('two blocks joined one after the other at once give one block', () => {
    const p = page('a', 'b', 'c');
    const a = p.alice.join(p.block('b'), p.end('a'));
    const b = p.bob.join(p.block('c'), p.end('b'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['abc']);
  });

  test('a block joined and deleted at once is deleted with its text', () => {
    const p = page('Hello', 'world');
    const a = p.alice.join(p.block('world'), p.end('Hello'));
    const b = p.bob.deleteBlock(p.block('world'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Hello']);
  });

  test('a character typed in a block deleted at the same time is not shown', () => {
    const p = page('Hello', 'world');
    const a = p.alice.deleteBlock(p.block('world'));
    const b = p.bob.type(p.end('world'), '!');

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Hello']);
  });

  test('characters deleted across the place where a block is divided at the same time are deleted from both parts', () => {
    const p = page('Hello world');
    const a = p.alice.insertBlock(p.char('Hello world', 4), p.place('Hello world'));
    const b = p.bob.erase(...[3, 4, 5, 6].map((index) => p.char('Hello world', index)));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Hel', 'orld']);
  });

  test('characters deleted from a block joined at the same time are not shown at its join point', () => {
    const p = page('red', 'green');
    const a = p.alice.join(p.block('green'), p.end('red'));
    const b = p.bob.erase(p.char('green', 2), p.char('green', 3));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['redgrn']);
  });
});

describe('Replica, typing where blocks are divided and joined', () => {
  test('a character typed at the end of a block divided at the same time goes to its second part', () => {
    const p = page('Hello world');
    const a = p.alice.insertBlock(p.char('Hello world', 5), p.place('Hello world'));
    const b = p.bob.type(p.end('Hello world'), '!');

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Hello ', 'world!']);
  });

  test('a character typed at the end of a block joined at the same time follows its text', () => {
    const p = page('Hello', 'world');
    const a = p.alice.join(p.block('world'), p.end('Hello'));
    const b = p.bob.type(p.end('world'), '!');

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Helloworld!']);
  });

  test('a block joined to one moved before it shows its text at the end of that one', () => {
    const p = page('red', 'green', 'blue');
    const moved = p.alice.move(p.block('blue'), { parent: null, key: keyBetween(p.place('red').key, p.place('green').key) });
    p.bob.receive(moved);
    const a = p.alice.join(p.block('green'), p.end('blue'));
    const b = p.bob.type(p.end('green'), '!');

    assert.deepEqual(texts(merge([...p.base, moved], [a], [b])), ['red', 'bluegreen!']);
  });
});

describe('Replica, the other cases', () => {
  test('a block placed at the end of the text a page block is in takes none of the characters of a deleted block there', () => {
    const alice = new Client(1);
    const red = alice.insertBlock(null, { parent: null, key: 'a0' });
    alice.type(red.id, 'red');
    const subPage = alice.insertBlock({ replica: 1, counter: red.id.counter + 3 }, { parent: null, key: 'a1' }, { type: 'pageBlock', subPage: 'workspace-1/page-2' });
    const bang = alice.type(subPage.id, '!');
    alice.deleteBlock(red.id);
    assert.deepEqual(alice.replica.textEnd(subPage.id), bang.id);
    alice.insertBlock(alice.replica.textEnd(subPage.id), { parent: null, key: 'a2' });

    assert.deepEqual(texts(alice.replica.blocks()), ['', '']);
  });

  test('an operation that refers to what the page does not hold is refused and leaves the page as it was', () => {
    const p = page('red');
    const replica = p.alice.replica;
    const shown = replica.blocks();
    const missing: Id = { replica: 9, counter: 1 };
    const insertion = (id: Id, at: InsertBlock['at'], place: TreePlace): InsertBlock => ({ type: 'insertBlock', version, id, at, place, content: TEXT });
    const block: Id = { replica: 1, counter: 50 };

    assert.throws(() => replica.apply(insertion(block, { parent: missing, side: 'right' }, { parent: null, key: 'a5' })));
    assert.throws(() => replica.apply(insertion(block, replica.positionAfter(p.end('red')), { parent: missing, key: 'a5' })));
    assert.throws(() => replica.apply({ type: 'updateBlock', version, id: { replica: 1, counter: 51 }, block: missing, content: { type: 'heading', level: 1 } }));
    assert.deepEqual(replica.blocks(), shown);

    replica.apply(insertion(block, replica.positionAfter(p.end('red')), { parent: null, key: 'a5' }));
    replica.apply(insertion(missing, replica.positionAfter(block), { parent: null, key: 'a6' }));
    assert.deepEqual(
      replica.blocks().map((shown) => shown.content),
      [TEXT, TEXT, TEXT],
    );
  });

  test('a block divided in the text joined to it keeps in its first part what was typed after the join point at the same time as the join', () => {
    const p = page('ab', 'cd');
    const a = p.alice.join(p.block('cd'), p.end('ab'));
    const b = p.bob.type(p.end('ab'), '!');
    assert.deepEqual(texts(merge(p.base, [a], [b])), ['abcd!']);

    p.carol.receive(a, b);
    p.carol.insertBlock(p.char('cd', 0), p.place('ab'));
    assert.deepEqual(texts(p.carol.replica.blocks()), ['abc!', 'd']);
  });

  test('a join right after a page block at the top of the page has no effect, since no text comes before it', () => {
    const alice = new Client(1);
    const page = alice.insertBlock(null, { parent: null, key: 'a0' }, { type: 'pageBlock', subPage: 'workspace-1/page-2' });
    const block = alice.insertBlock(page.id, { parent: null, key: 'a1' });
    alice.type(block.id, 'red');
    alice.join(block.id, page.id);

    assert.deepEqual(texts(alice.replica.blocks()), ['', 'red']);
  });

  test('a block divided in a joined text followed by another join point takes a new block for that join point', () => {
    const p = page('ab', 'cd', 'ef');
    const firstJoin = p.alice.join(p.block('cd'), p.end('ab'));
    const move = p.bob.move(p.block('ef'), { parent: null, key: keyBetween(p.place('ab').key, p.place('cd').key) });
    const secondJoin = p.bob.join(p.block('ef'), p.end('ab'));
    p.alice.receive(move, secondJoin);
    assert.deepEqual(texts(p.alice.replica.blocks()), ['abcdef']);

    // Enter before "d": the new block takes "d", a second one the join point of "ef" after the join
    // point of "cd", joined at the end of the first.
    const place: TreePlace = { parent: null, key: keyBetween(p.place('ab').key, p.place('cd').key) };
    p.alice.insertBlock(p.char('cd', 0), place);
    const after = p.alice.insertBlock(firstJoin.id, place);
    p.alice.join(after.id, p.end('cd'));

    assert.deepEqual(texts(p.alice.replica.blocks()), ['abc', 'def']);
  });

  test('a mark of a style that does not grow is refused when its end is after an element that is not a character', () => {
    const p = page('hello', 'world');
    const replica = p.alice.replica;
    const shown = replica.blocks();
    const link = decodeOperation({
      type: 'setMark',
      version,
      id: { replica: 1, counter: 50 },
      mark: 'link',
      applied: true,
      url: 'https://example.com',
      start: { element: p.char('hello', 0), side: 'before' },
      end: { element: p.block('world'), side: 'after' },
    });

    assert.throws(() => replica.apply(link));
    assert.deepEqual(replica.blocks(), shown);
  });

  test('a block divided in nested joined texts where the cursor is takes a new block for the characters after each join point', () => {
    const p = page('ab', 'cd', 'ef');
    const firstJoin = p.alice.join(p.block('ef'), p.end('cd'));
    const bang = p.bob.type(p.end('cd'), '!');
    p.alice.receive(bang);
    p.bob.receive(firstJoin);
    const secondJoin = p.alice.join(p.block('cd'), p.end('ab'));
    const question = p.bob.type(p.end('ab'), '?');
    p.alice.receive(question);
    assert.deepEqual(texts(p.alice.replica.blocks()), ['abcdef!?']);

    // Enter before "f": the new block takes "f", a second one the "!" after the inner join point,
    // a third one the "?" after the outer one, each joined at the end of the one before.
    const place: TreePlace = { parent: null, key: keyBetween(p.place('ab').key, p.place('cd').key) };
    const divided = p.alice.insertBlock(p.char('ef', 0), place);
    const inner = p.alice.insertBlock(firstJoin.id, place);
    p.alice.join(inner.id, p.char('ef', 1));
    const outer = p.alice.insertBlock(secondJoin.id, place);
    p.alice.join(outer.id, bang.id);
    void divided;

    assert.deepEqual(texts(p.alice.replica.blocks()), ['abcde', 'f!?']);
  });

  test('a block divided in a text joined to it from earlier in the sequence goes after it only with a key of its own', () => {
    const p = page('cd', 'ab');
    const place: TreePlace = { parent: null, key: keyBetween(null, p.place('cd').key) };
    p.bob.receive(p.alice.move(p.block('ab'), place), p.alice.join(p.block('cd'), p.end('ab')));
    assert.deepEqual(texts(p.bob.replica.blocks()), ['abcd']);

    p.alice.insertBlock(p.char('cd', 0), place);
    assert.deepEqual(texts(p.alice.replica.blocks()), ['d', 'abc']);
    p.bob.insertBlock(p.char('cd', 0), { parent: null, key: keyBetween(place.key, null) });
    assert.deepEqual(texts(p.bob.replica.blocks()), ['abc', 'd']);
  });

  test('a move that would close a cycle is reported by the replica that applies it or does it again', () => {
    const p = page('a', 'b');
    const x = p.alice.move(p.block('a'), { parent: p.block('b'), key: 'a0' });
    const y = p.bob.move(p.block('b'), { parent: p.block('a'), key: 'a0' });
    assert.deepEqual([x.id.counter, x.id.replica < y.id.replica], [y.id.counter, true]);

    const first = new Replica();
    const second = new Replica();
    for (const operation of p.base) {
      first.apply(operation);
      second.apply(operation);
    }
    assert.deepEqual([first.apply(x), first.apply(y)], [[], [y.id]]);
    assert.deepEqual([second.apply(y), second.apply(x)], [[], [y.id]]);
  });

  test('the anchors of a mark are refused when its last character comes before its first one in the sequence', () => {
    const p = page('red', 'green', 'blue');
    p.alice.move(p.block('blue'), { parent: null, key: keyBetween(p.place('red').key, p.place('green').key) });
    p.alice.join(p.block('green'), p.end('blue'));
    assert.deepEqual(texts(p.alice.replica.blocks()), ['red', 'bluegreen']);

    assert.throws(() => p.alice.replica.anchors('bold', p.char('blue', 0), p.end('green')));
    assert.throws(() => p.alice.replica.anchors('code', p.char('blue', 0), p.end('green')));
  });

  test('a block divided, then its second part divided, while another replica divides it further, keeps the order of its text', () => {
    const p = page('one two three four');
    const two = p.alice.insertBlock(p.char('one two three four', 3), p.place('one two three four'));
    const three = p.alice.insertBlock(p.char('one two three four', 7), two.place);
    const four = p.bob.insertBlock(p.char('one two three four', 13), p.place('one two three four'));

    assert.deepEqual(texts(merge(p.base, [two, three], [four])), ['one ', 'two ', 'three ', 'four']);
  });

  test('of two concurrent updates of the same block, the one with the greater id wins in both orders', () => {
    const p = page('Hello');
    const a = p.alice.update(p.block('Hello'), { type: 'heading', level: 1 });
    const b = p.bob.update(p.block('Hello'), { type: 'toDo', checked: true });
    assert.ok(b.id.counter === a.id.counter && b.id.replica > a.id.replica);

    assert.deepEqual(
      merge(p.base, [a], [b]).map((block) => block.content),
      [{ type: 'toDo', checked: true }],
    );
  });

  test('the characters of a block nested in a deleted one are not shown, those typed meanwhile included', () => {
    const p = page('red', 'green');
    const nested = p.alice.move(p.block('green'), { parent: p.block('red'), key: 'a0' });
    p.bob.receive(nested);
    const a = p.alice.deleteBlock(p.block('red'));
    const b = p.bob.type(p.end('green'), '!');

    assert.deepEqual(texts(merge([...p.base, nested], [a], [b])), []);
  });

  test('a block joined twice at once shows its text once', () => {
    const p = page('Hello', 'world');
    const a = p.alice.join(p.block('world'), p.end('Hello'));
    const b = p.bob.join(p.block('world'), p.end('Hello'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['Helloworld']);
  });

  test('of two joins of the same block at once, the one with the greater id has no effect', () => {
    const p = page('a', 'b', 'c');
    const a = p.alice.join(p.block('c'), p.end('b'));
    const deleted = p.bob.deleteBlock(p.block('b'));
    const b = p.bob.join(p.block('c'), p.end('a'));
    assert.ok(a.id.counter < b.id.counter);

    assert.deepEqual(texts(merge(p.base, [a], [deleted, b])), ['a']);
  });

  test('of two joins that would show the text of a block inside itself, the one with the greater id has no effect', () => {
    const p = page('red', 'green', 'blue');
    const moved = p.alice.move(p.block('blue'), { parent: null, key: keyBetween(p.place('red').key, p.place('green').key) });
    const a = p.alice.join(p.block('green'), p.end('blue'));
    const b = p.bob.join(p.block('blue'), p.end('green'));
    assert.ok(b.id.counter < a.id.counter);

    assert.deepEqual(texts(merge(p.base, [moved, a], [b])), ['red', 'greenblue']);
  });
});

// The blocks were typed one after the other before the moves, nestings, joins and deletions listed
// after them, which every client received before acting.
describe('Replica, joining blocks that are not neighbours', () => {
  /** `page`, then the operations `prepare` makes on Alice, which Bob receives. */
  function prepared(names: readonly string[], prepare: (p: ReturnType<typeof page>) => Operation[]) {
    const p = page(...names);
    const operations = prepare(p);
    p.bob.receive(...operations);
    return { ...p, base: [...p.base, ...operations] };
  }
  const beforeGreen = (p: ReturnType<typeof page>): TreePlace => ({ parent: null, key: keyBetween(p.place('red').key, p.place('green').key) });
  const blueBeforeGreen = (p: ReturnType<typeof page>): MoveBlock => p.alice.move(p.block('blue'), beforeGreen(p));

  test('a block joined to one nested elsewhere shows its text there', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [p.alice.move(p.block('blue'), { parent: p.block('red'), key: 'a0' })]);
    const a = p.alice.join(p.block('green'), p.end('blue'));
    const b = p.bob.type(p.end('green'), '!');

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['red', ['bluegreen!']]);
  });

  test('a block joined to the one before a deleted block skips the deleted one', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [p.alice.deleteBlock(p.block('green'))]);
    const a = p.alice.join(p.block('blue'), p.end('red'));
    const b = p.bob.type(p.end('blue'), '!');

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['redblue!']);
  });

  test('a block joined to one divided at the same time follows the end of its text', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [blueBeforeGreen(p)]);
    const a = p.alice.join(p.block('green'), p.end('blue'));
    const b = p.bob.insertBlock(p.char('blue', 1), beforeGreen(p));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['red', 'bl', 'uegreen']);
  });

  test('a block divided where a text was joined to it gives that text to its second part', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [blueBeforeGreen(p), p.alice.join(p.block('green'), p.end('blue'))]);
    const a = p.alice.insertBlock(p.end('blue'), beforeGreen(p));
    const b = p.bob.type(p.end('green'), '!');

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['red', 'blue', 'green!']);
  });

  test('the blocks nested in a joined block take its place, one inserted at the same time included', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [p.alice.move(p.block('blue'), { parent: p.block('green'), key: 'a0' })]);
    const a = p.alice.join(p.block('green'), p.end('red'));
    const pink = p.bob.insertBlock(p.end('blue'), { parent: p.block('green'), key: 'a1' });
    const b = p.bob.type(pink.id, 'pink');

    assert.deepEqual(texts(merge(p.base, [a], [pink, b])), ['redgreen', 'blue', 'pink']);
  });

  test('a block nested in a joined one shows in its place but keeps it as its parent, among the children with their keys', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [p.alice.move(p.block('blue'), { parent: p.block('green'), key: 'a0' })]);
    p.alice.join(p.block('green'), p.end('red'));
    const [red, blue] = p.alice.replica.blocks();

    assert.deepEqual(blue?.place, { parent: p.block('green'), key: 'a0' });
    assert.deepEqual(p.alice.replica.children(null), [
      { block: p.block('red'), key: p.place('red').key },
      { block: p.block('green'), key: p.place('green').key },
    ]);
    const characters = (name: string) => [...name].map((character, index) => ({ id: p.char(name, index), character }));
    const [, , , joinPoint] = red?.elements ?? [];
    assert.deepEqual(red?.elements, [...characters('red'), { id: joinPoint?.id, joins: p.block('green'), elements: characters('green') }]);
  });

  test('the blocks nested in a joined block follow a concurrent move of it', () => {
    const p = prepared(['red', 'green', 'pink', 'blue'], (p) => [p.alice.move(p.block('blue'), { parent: p.block('green'), key: 'a0' })]);
    const a = p.alice.join(p.block('green'), p.end('red'));
    const b = p.bob.move(p.block('green'), { parent: null, key: keyBetween(p.place('pink').key, null) });

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['redgreen', 'pink', 'blue']);
  });

  test('a block joined and deleted at once is deleted with the blocks nested in it', () => {
    const p = prepared(['red', 'green', 'blue'], (p) => [p.alice.move(p.block('blue'), { parent: p.block('green'), key: 'a0' })]);
    const a = p.alice.join(p.block('green'), p.end('red'));
    const b = p.bob.deleteBlock(p.block('green'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['red']);
  });

  test('a block joined to one deleted at the same time is deleted with it', () => {
    const p = page('pink', 'red', 'green');
    const a = p.alice.join(p.block('green'), p.end('red'));
    const b = p.bob.deleteBlock(p.block('red'));

    assert.deepEqual(texts(merge(p.base, [a], [b])), ['pink']);
  });
});

/** The text of each block shown, as runs with the same styles; the blocks nested in them are left out. */
function styled(blocks: readonly ShownBlock[]): (readonly Span[])[] {
  return blocks.map((block) => block.text);
}

describe('Replica, styles as marks over the characters', () => {
  const plain = (text: string): Span => ({ text, styles: {} });
  const bold = (text: string): Span => ({ text, styles: { bold: true } });
  const URL = 'https://example.com';

  test('a character typed right after a bold text at the same time is bold', () => {
    const p = page('hello world');
    const a = p.alice.mark('bold', p.char('hello world', 0), p.char('hello world', 4));
    const b = p.bob.type(p.char('hello world', 4), '!');

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[bold('hello!'), plain(' world')]]);
  });

  test('a character typed right after a bold text at the end of the page is bold', () => {
    const p = page('hello');
    const a = p.alice.mark('bold', p.char('hello', 0), p.end('hello'));
    assert.equal(a.end, null);
    const b = p.bob.type(p.end('hello'), '!');

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[bold('hello!')]]);
  });

  test('a character typed right after a link at the same time stays out of it', () => {
    const p = page('hello world');
    const a = p.alice.mark('link', p.char('hello world', 0), p.char('hello world', 4), true, URL);
    const b = p.bob.type(p.char('hello world', 4), '!');

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[{ text: 'hello', styles: { link: URL } }, plain('! world')]]);
  });

  test('a page read again after each edit shows a mark across two blocks, then over a block that divides it, then nowhere once it is withdrawn', () => {
    const p = page('hello', 'world');
    p.alice.replica.blocks();
    const a = p.alice.mark('bold', p.char('hello', 3), p.char('world', 1));
    assert.deepEqual(styled(p.alice.replica.blocks()), [[plain('hel'), bold('lo')], [bold('wo'), plain('rld')]]);

    p.alice.insertBlock(p.char('hello', 3), p.place('hello'));
    assert.deepEqual(styled(p.alice.replica.blocks()), [[plain('hel'), bold('l')], [bold('o')], [bold('wo'), plain('rld')]]);

    p.alice.replica.withdraw([a]);
    assert.deepEqual(styled(p.alice.replica.blocks()), [[plain('hell')], [plain('o')], [plain('world')]]);
  });

  test('a character typed right before a bold text at the same time is not bold', () => {
    const p = page('hello world');
    const a = p.alice.mark('bold', p.char('hello world', 0), p.char('hello world', 4));
    const b = p.bob.type(p.block('hello world'), '¡');

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[plain('¡'), bold('hello'), plain(' world')]]);
  });

  test('a character typed in the middle of a bold text at the same time is bold', () => {
    const p = page('hello world');
    const a = p.alice.mark('bold', p.char('hello world', 0), p.char('hello world', 4));
    const b = p.bob.type(p.char('hello world', 1), 'X');

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[bold('heXllo'), plain(' world')]]);
  });

  test('of a style applied and removed at once on the same characters, the one with the greater id wins', () => {
    const removed = page('hello');
    const a = removed.alice.mark('bold', removed.char('hello', 0), removed.end('hello'));
    const b = removed.bob.mark('bold', removed.char('hello', 0), removed.end('hello'), false);
    assert.ok(b.id.counter === a.id.counter && b.id.replica > a.id.replica);
    assert.deepEqual(styled(merge(removed.base, [a], [b])), [[plain('hello')]]);

    const applied = page('hello');
    const c = applied.alice.mark('bold', applied.char('hello', 0), applied.end('hello'), false);
    const d = applied.bob.mark('bold', applied.char('hello', 0), applied.end('hello'));
    assert.deepEqual(styled(merge(applied.base, [c], [d])), [[bold('hello')]]);
  });

  test('of two links with different URLs at once on the same characters, the one with the greater id wins', () => {
    const p = page('hello');
    const a = p.alice.mark('link', p.char('hello', 0), p.end('hello'), true, 'https://alice.example');
    const b = p.bob.mark('link', p.char('hello', 0), p.end('hello'), true, 'https://bob.example');

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[{ text: 'hello', styles: { link: 'https://bob.example' } }]]);
  });

  test('a link removed from part of a link leaves the rest with its URL', () => {
    const p = page('hello');
    const linked = p.alice.mark('link', p.char('hello', 0), p.end('hello'), true, URL);
    p.bob.receive(linked);
    const a = p.bob.mark('link', p.char('hello', 3), p.end('hello'), false);

    assert.deepEqual(styled(merge([...p.base, linked], [a])), [[{ text: 'hel', styles: { link: URL } }, plain('lo')]]);
  });

  test('a style keeps its effect on the characters left after a concurrent deletion, its anchor included', () => {
    const p = page('hello world');
    const a = p.alice.mark('bold', p.char('hello world', 0), p.char('hello world', 4));
    const b = p.bob.erase(p.char('hello world', 2), p.char('hello world', 5));

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[bold('helo'), plain('world')]]);
  });

  test('a style applied while its block is divided covers its characters in both parts', () => {
    const p = page('hello world');
    const a = p.alice.mark('italic', p.char('hello world', 3), p.char('hello world', 7));
    const b = p.bob.insertBlock(p.char('hello world', 5), p.place('hello world'));

    const italic = (text: string): Span => ({ text, styles: { italic: true } });
    assert.deepEqual(styled(merge(p.base, [a], [b])), [
      [plain('hel'), italic('lo ')],
      [italic('wo'), plain('rld')],
    ]);
  });

  test('a style applied while its block is joined follows its characters', () => {
    const p = page('Hello', 'world');
    const a = p.alice.mark('strikethrough', p.char('world', 0), p.end('world'));
    const b = p.bob.join(p.block('world'), p.end('Hello'));

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[plain('Hello'), { text: 'world', styles: { strikethrough: true } }]]);
  });

  test('a code block shows its text without the styles a concurrent mark left on it', () => {
    const p = page('x = 1');
    const a = p.alice.mark('bold', p.char('x = 1', 0), p.end('x = 1'));
    const b = p.bob.update(p.block('x = 1'), { type: 'code' });

    assert.deepEqual(styled(merge(p.base, [a], [b])), [[plain('x = 1')]]);
  });

  test('a bold over part of an inline code, from two concurrent marks, keeps both styles', () => {
    const p = page('hello');
    const a = p.alice.mark('code', p.char('hello', 0), p.end('hello'));
    const b = p.bob.mark('bold', p.char('hello', 1), p.char('hello', 2));

    assert.deepEqual(styled(merge(p.base, [a], [b])), [
      [
        { text: 'h', styles: { code: true } },
        { text: 'el', styles: { bold: true, code: true } },
        { text: 'lo', styles: { code: true } },
      ],
    ]);
  });
});

/** A replica that received `operations`, in their order. */
function replicaOf(...operations: Operation[]): Replica {
  const replica = new Replica();
  for (const operation of operations) {
    replica.apply(operation);
  }
  return replica;
}

/** Orders two ids as the replicas do: by counter, then by replica. */
function compare(a: Id, b: Id): number {
  return a.counter - b.counter || a.replica - b.replica;
}

describe('Replica, joins with no effect', () => {
  test('of two joins of the same block, the one with the greater id is reported in both orders', () => {
    const p = page('Hello', 'world');
    const a = p.alice.join(p.block('world'), p.end('Hello'));
    const b = p.bob.join(p.block('world'), p.end('Hello'));
    assert.ok(compare(a.id, b.id) < 0);

    const first = replicaOf(...p.base);
    const second = replicaOf(...p.base);
    assert.deepEqual([first.apply(a), first.apply(b)], [[], [b.id]]);
    assert.deepEqual([second.apply(b), second.apply(a)], [[], [b.id]]);
    assert.deepEqual(second.apply(a), [], 'an operation received twice takes effect once');
  });

  test('of two joins that would show the text of a block inside itself, the one with the greater id is reported in both orders', () => {
    const p = page('red', 'green', 'blue');
    const moved = p.alice.move(p.block('blue'), { parent: null, key: keyBetween(p.place('red').key, p.place('green').key) });
    const a = p.alice.join(p.block('green'), p.end('blue'));
    const b = p.bob.join(p.block('blue'), p.end('green'));
    assert.ok(compare(b.id, a.id) < 0);

    const first = replicaOf(...p.base, moved);
    const second = replicaOf(...p.base, moved);
    assert.deepEqual([first.apply(a), first.apply(b)], [[], [a.id]]);
    assert.deepEqual([second.apply(b), second.apply(a)], [[], [a.id]]);
  });

  test('a join right after a page block at the top of the page is reported, since no text comes before it', () => {
    const alice = new Client(1);
    const page = alice.insertBlock(null, { parent: null, key: 'a0' }, { type: 'pageBlock', subPage: 'workspace-1/page-2' });
    const block = alice.insertBlock(page.id, { parent: null, key: 'a1' });
    alice.type(block.id, 'red');
    const join: JoinBlock = { type: 'joinBlock', version, id: { replica: 1, counter: 9 }, block: block.id, at: alice.replica.positionAfter(page.id) };

    assert.deepEqual(alice.replica.apply(join), [join.id]);
  });

  test('a join reports only the joins it deprives of their effect, not one that had none already', () => {
    const p = page('red', 'green', 'blue', 'pink');
    const typed = p.bob.type(p.end('blue'), '!');
    const a = p.alice.join(p.block('green'), p.end('red'));
    const b = p.bob.join(p.block('green'), p.end('red'));
    const c = p.carol.join(p.block('pink'), p.end('blue'));
    assert.ok(compare(a.id, c.id) < 0 && compare(c.id, b.id) < 0);

    const replica = replicaOf(...p.base, typed, a);
    assert.deepEqual(replica.apply(b), [b.id]);
    assert.deepEqual(replica.apply(c), []);
  });

  test('a join reports every join it deprives of their effect: one of the same block, and one that then closes a loop', () => {
    const p = page('red', 'green', 'blue', 'pink');
    const moved = p.bob.move(p.block('blue'), { parent: null, key: keyBetween(p.place('red').key, p.place('green').key) });
    const a = p.bob.join(p.block('green'), p.end('blue'));
    const typed = p.carol.type(p.end('pink'), '!');
    const b = p.carol.join(p.block('green'), p.end('red'));
    p.alice.receive(typed, b);
    const c = p.alice.join(p.block('blue'), p.end('green'));
    assert.ok(compare(a.id, b.id) < 0 && compare(b.id, c.id) < 0);

    const replica = replicaOf(...p.base, moved, typed, b, c);
    assert.deepEqual(texts(replica.blocks()), ['redgreenblue', 'pink!']);
    assert.deepEqual(replica.apply(a), [b.id, c.id]);
    assert.deepEqual(texts(replica.blocks()), ['red', 'bluegreen', 'pink!']);
  });
});

describe('Replica, withdrawing operations', () => {
  test('withdrawing an update gives the block the content of the operation with the greatest id among the others', () => {
    const p = page('Review');
    const todo = p.alice.update(p.block('Review'), { type: 'toDo', checked: false });
    p.bob.receive(todo);
    const checked = p.bob.update(p.block('Review'), { type: 'toDo', checked: true });
    p.alice.receive(checked);
    const pageBlock = p.alice.update(p.block('Review'), { type: 'pageBlock', subPage: 'workspace-1/page-2' });
    assert.deepEqual(p.alice.replica.blocks()[0]?.content, pageBlock.content);

    p.alice.replica.withdraw([pageBlock]);

    assert.deepEqual(p.alice.replica.blocks()[0]?.content, { type: 'toDo', checked: true });
  });

  test('withdrawing insertions of text, of a block and of a join point, a move and a mark gives back the page as it was', () => {
    const p = page('Hello', 'world');
    const shown = p.alice.replica.blocks();
    const typed = p.alice.type(p.end('Hello'), '!');
    const divided = p.alice.insertBlock(p.char('world', 2), p.place('world'));
    const joined = p.alice.join(p.block('world'), typed.id);
    const moved = p.alice.move(divided.id, { parent: null, key: keyBetween(null, p.place('Hello').key) });
    const bold = p.alice.mark('bold', p.char('Hello', 0), typed.id);
    assert.deepEqual(texts(p.alice.replica.blocks()), ['ld', 'Hello!wor']);

    p.alice.replica.withdraw([bold, moved, joined, divided, typed]);

    assert.deepEqual(p.alice.replica.blocks(), shown);
    assert.equal(p.alice.replica.place(divided.id), undefined);
  });

  test('withdrawing a deletion keeps deleted what another deletion deleted too', () => {
    const p = page('Hello', 'world');
    p.alice.receive(p.bob.erase(p.char('Hello', 0)), p.bob.deleteBlock(p.block('world')));
    const erased = p.alice.erase(p.char('Hello', 0), p.char('Hello', 1));
    const deleted = p.alice.deleteBlock(p.block('world'));

    p.alice.replica.withdraw([erased, deleted]);

    assert.deepEqual(texts(p.alice.replica.blocks()), ['ello']);
    assert.ok(p.alice.replica.isDeleted(p.block('world')));
  });

  test('withdrawing an element without what was inserted next to it, or a mark anchored to it, throws and leaves the page as it was', () => {
    const p = page('Hello');
    const typed = p.alice.type(p.end('Hello'), '!');
    const next = p.alice.type(typed.id, '?');
    const shown = p.alice.replica.blocks();

    assert.throws(() => p.alice.replica.withdraw([typed]));
    assert.deepEqual(p.alice.replica.blocks(), shown);

    p.alice.replica.withdraw([next]);
    p.alice.mark('code', p.char('Hello', 0), typed.id);
    assert.throws(() => p.alice.replica.withdraw([typed]));
  });

  test('withdrawing a block without an operation that names it throws and leaves the page as it was', () => {
    const named: ((p: ReturnType<typeof page>, block: Id) => Operation)[] = [
      (p, block) => p.alice.insertBlock(null, { parent: block, key: 'a0' }),
      (p, block) => p.alice.move(p.block('Hello'), { parent: block, key: 'a0' }),
      (p, block) => p.alice.update(block, { type: 'heading', level: 1 }),
      (p, block) => p.alice.deleteBlock(block),
      (p, block) => p.alice.join(block, p.end('Hello')),
    ];
    for (const make of named) {
      const p = page('Hello', 'world');
      const block = p.alice.insertBlock(p.end('world'), { parent: null, key: keyBetween(p.place('world').key, null) });
      const operation = make(p, block.id);
      const shown = p.alice.replica.blocks();

      assert.throws(() => p.alice.replica.withdraw([block]), operation.type);
      assert.deepEqual(p.alice.replica.blocks(), shown, operation.type);
      p.alice.replica.withdraw([operation, block]);
      assert.equal(p.alice.replica.place(block.id), undefined, operation.type);
    }
  });

  test('withdrawing a deletion of a long text gives back all of it', () => {
    const p = page('Hello');
    const shown = texts(p.alice.replica.blocks());
    const length = 150_000;
    const typed = p.alice.type(p.end('Hello'), 'x'.repeat(length));
    const erased: Operation = { type: 'deleteText', version, id: { replica: 1, counter: lastCounter(typed) + 1 }, ranges: [{ ...typed.id, length }] };
    p.alice.receive(erased);
    assert.deepEqual(texts(p.alice.replica.blocks()), shown);

    p.alice.replica.withdraw([erased]);

    assert.equal(texts(p.alice.replica.blocks())[0], `Hello${'x'.repeat(length)}`);
  });

  test('withdrawing an operation the page does not hold changes nothing', () => {
    const p = page('Hello');
    const shown = p.alice.replica.blocks();
    const typed = p.alice.type(p.end('Hello'), '!');
    p.alice.replica.withdraw([typed]);

    p.alice.replica.withdraw([typed]);

    assert.deepEqual(p.alice.replica.blocks(), shown);
  });
});

describe('Replica, what Editing asks of it', () => {
  test('the blocks in the page are those shown and those whose text shows in one of them', () => {
    const p = page('red', 'green', 'blue', 'pink');
    const all = ['red', 'green', 'blue', 'pink'];
    const names = (blocks: readonly Id[]): string[] => blocks.map((block) => all.find((name) => compare(p.block(name), block) === 0) ?? '?');
    p.alice.join(p.block('green'), p.end('red'));
    p.alice.move(p.block('pink'), { parent: p.block('green'), key: 'a0' });
    assert.deepEqual(names(p.alice.replica.present()), ['red', 'pink', 'blue', 'green']);

    p.alice.deleteBlock(p.block('red'));

    assert.deepEqual(names(p.alice.replica.present()), ['pink', 'blue']);
    assert.deepEqual(
      all.map((name) => p.alice.replica.isDeleted(p.block(name))),
      [true, false, false, false],
    );
  });

  test('a block inserted in the text of another divides it only when characters, deleted or not, or join points follow its marker there', () => {
    const p = page('Hello', 'world');
    const divided = p.alice.insertBlock(p.char('Hello', 1), p.place('Hello'));
    const before = p.alice.insertBlock(p.end('Hello'), p.place('world'));
    const pageBlock = p.alice.insertBlock(p.char('world', 0), p.place('world'), { type: 'pageBlock', subPage: 'workspace-1/page-2' });
    p.alice.erase(p.char('world', 3), p.end('world'));
    const afterDeleted = p.alice.insertBlock(p.char('world', 2), p.place('world'));

    assert.deepEqual(p.alice.replica.divides(divided.id), p.block('Hello'));
    assert.equal(p.alice.replica.divides(before.id), null);
    assert.equal(p.alice.replica.divides(pageBlock.id), null);
    assert.deepEqual(p.alice.replica.divides(afterDeleted.id), p.block('world'));
  });
});

describe('the operations a refusal takes with it', () => {
  test('an operation builds on another when it refers to its id or to an id it inserted, and on the ones built on it only when given them', () => {
    const block: Operation = { type: 'insertBlock', version, id: { replica: 1, counter: 1 }, at: { parent: null, side: 'right' }, place: { parent: null, key: 'a0' }, content: TEXT };
    const word: Operation = { type: 'insertText', version, id: { replica: 1, counter: 2 }, at: { parent: { replica: 1, counter: 1 }, side: 'right' }, text: 'ciao' };
    const after = (counter: number): Operation => ({ type: 'insertText', version, id: { replica: 1, counter: 9 }, at: { parent: { replica: 1, counter }, side: 'right' }, text: '!' });

    assert.equal(buildsOn(word, [block]), true, 'its parent');
    assert.equal(buildsOn(after(5), [word]), true, 'the last character of a text');
    assert.equal(buildsOn(after(6), [word]), false, 'past the text');
    assert.equal(buildsOn({ type: 'deleteText', version, id: { replica: 1, counter: 9 }, ranges: [{ replica: 1, counter: 4, length: 5 }] }, [word]), true, 'a range over it');
    assert.equal(buildsOn({ type: 'deleteText', version, id: { replica: 1, counter: 9 }, ranges: [{ replica: 2, counter: 2, length: 4 }] }, [word]), false, 'the same counters of another replica');
    assert.equal(buildsOn({ type: 'setMark', version, id: { replica: 1, counter: 9 }, mark: 'bold', applied: true, start: { element: { replica: 1, counter: 3 }, side: 'before' }, end: null }, [word]), true, 'the start of a mark');
    assert.equal(buildsOn({ type: 'moveBlock', version, id: { replica: 1, counter: 9 }, block: { replica: 3, counter: 1 }, place: { parent: { replica: 1, counter: 1 }, key: 'a0' } }, [block]), true, 'the place of a move');
    assert.equal(buildsOn({ type: 'updateBlock', version, id: { replica: 1, counter: 9 }, block: { replica: 3, counter: 1 }, content: TEXT }, [block]), false, 'another block');
    assert.equal(buildsOn(after(5), [block]), false, 'only through a text it is not given');
  });
});
