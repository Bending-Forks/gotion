import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  keyBetween,
  PROTOCOL_VERSION,
  Replica,
  type BlockContent,
  type DeleteBlock,
  type Id,
  type InsertBlock,
  type InsertText,
  type JoinBlock,
  type MoveBlock,
  type Operation,
  type ShownBlock,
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

describe('Replica, dividing and joining blocks (the table of ADR-01)', () => {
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
});

describe('Replica, the examples of US-08', () => {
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

// The outcomes of ADR-11: the blocks were typed one after the other before the moves, nestings,
// joins and deletions listed after them, which every client received before acting.
describe('Replica, the table of ADR-11', () => {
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
