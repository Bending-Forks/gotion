import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { keyBetween, PROTOCOL_VERSION, Replica, type BlockContent, type Id, type Operation, type ShownBlock, type TreePlace } from '@gotion/crdt';
import { compact, MAX_JOINED_TEXT, PageBlockTree, PageBlockTreeError, type BlockEvent } from './page-block-tree.ts';

const version = PROTOCOL_VERSION;
const TEXT: BlockContent = { type: 'text' };
const PAGE = '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41';
const SUB = '2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52';
const OTHER_SUB = '3d5f7b9c-2e4a-4c6d-8f1b-1a3c5e7d9b63';
const pageBlock = (subPage: string): BlockContent => ({ type: 'pageBlock', subPage });

// A collaborator who makes operations on the replica of their client, as the client does, and
// receives those that Editing accepted.
class Author {
  readonly replica = new Replica();
  readonly #number: number;
  #counter = 0;

  constructor(number: number) {
    this.#number = number;
  }

  receive(...operations: Operation[]): void {
    for (const operation of operations) {
      this.replica.apply(operation);
      this.#counter = Math.max(this.#counter, operation.id.counter + (operation.type === 'insertText' ? [...operation.text].length - 1 : 0));
    }
  }

  insertBlock(after: Id | null, place: TreePlace, content: BlockContent = TEXT): Operation & { type: 'insertBlock' } {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'insertBlock', version, id, at, place, content }));
  }

  type(after: Id, text: string): Operation & { type: 'insertText' } {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'insertText', version, id, at, text }));
  }

  update(block: Id, content: BlockContent): Operation {
    return this.#make((id) => ({ type: 'updateBlock', version, id, block, content }));
  }

  move(block: Id, place: TreePlace): Operation {
    return this.#make((id) => ({ type: 'moveBlock', version, id, block, place }));
  }

  deleteBlock(block: Id): Operation {
    return this.#make((id) => ({ type: 'deleteBlock', version, id, block }));
  }

  erase(...ids: Id[]): Operation {
    const ranges = ids.map((id) => ({ ...id, length: 1 }));
    return this.#make((id) => ({ type: 'deleteText', version, id, ranges }));
  }

  /** Joins `block` to the block before, with its join point right after `after`. */
  join(block: Id, after: Id): Operation {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'joinBlock', version, id, block, at }));
  }

  bold(first: Id, last: Id): Operation {
    const { start, end } = this.replica.anchors('bold', first, last);
    return this.#make((id) => ({ type: 'setMark', version, id, mark: 'bold', applied: true, start, end }));
  }

  #make<T extends Operation>(build: (id: Id) => T): T {
    const operation = build({ replica: this.#number, counter: this.#counter + 1 });
    this.receive(operation);
    return operation;
  }
}

/**
 * The tree of a page in Editing, with Alice who typed one block per name at the top of the page,
 * one after the other, and Bob who received them. `nested` names the blocks to nest under the
 * nearest block before them that is not nested. Each block is named by its text.
 */
function page(names: readonly string[], nested: readonly string[] = []) {
  const tree = new PageBlockTree(PAGE);
  const alice = new Author(1);
  const bob = new Author(2);
  const blocks = new Map<string, Id>();
  const ends = new Map<string, Id>();
  let after: Id | null = null;
  let key: string | null = null;
  let top: Id | null = null;
  for (const name of names) {
    key = keyBetween(key, null);
    const block = alice.insertBlock(after, { parent: nested.includes(name) ? top : null, key });
    const text = alice.type(block.id, name);
    tree.apply(block);
    tree.apply(text);
    bob.receive(block, text);
    blocks.set(name, block.id);
    after = { replica: 1, counter: text.id.counter + [...name].length - 1 };
    ends.set(name, after);
    top = nested.includes(name) ? top : block.id;
  }
  const find = (map: ReadonlyMap<string, Id>, name: string): Id => {
    const found = map.get(name);
    assert.ok(found, name);
    return found;
  };
  return {
    tree,
    alice,
    bob,
    block: (name: string): Id => find(blocks, name),
    end: (name: string): Id => find(ends, name),
    /** The id of the character at `index` of the text of the block named `name`. */
    char: (name: string, index: number): Id => ({ replica: 1, counter: find(blocks, name).counter + 1 + index }),
    /** The name of the block `id`. */
    name: (id: Id): string => [...blocks].find(([, block]) => block.counter === id.counter && block.replica === id.replica)?.[0] ?? `${id.replica}:${id.counter}`,
  };
}

type Shown = readonly (string | Shown)[];

/** The text of each block shown, followed by the blocks nested in it, if any, in an array. */
function texts(blocks: readonly ShownBlock[]): Shown {
  return blocks.flatMap((block) => {
    const text = block.text.map((span) => span.text).join('');
    return block.children.length === 0 ? [text] : [text, texts(block.children)];
  });
}

/**
 * Applies `operation` and checks that the tree refuses it and stays as it was; then its author, if
 * given, withdraws it, as the client does on a refusal.
 */
function refused(tree: PageBlockTree, operation: Operation, author?: Author): void {
  const shown = tree.blocks();
  assert.throws(() => tree.apply(operation), PageBlockTreeError);
  assert.deepEqual(tree.blocks(), shown);
  author?.replica.withdraw([operation]);
}

/** The events as their types and the names of their blocks, with the page blocks deleted with them. */
function named(events: readonly BlockEvent[], name: (id: Id) => string): string[] {
  return events.map((event) =>
    event.type === 'BlockDeleted' ? `${event.type} ${name(event.blockId)} [${event.pageBlocks.map((block) => name(block.blockId)).join(' ')}]` : `${event.type} ${name(event.blockId)}`,
  );
}

describe('Page Block Tree, the rules it checks', () => {
  test('an update that turns a block into a page block is refused', () => {
    const p = page(['Review']);
    refused(p.tree, p.alice.update(p.block('Review'), pageBlock(SUB)), p.alice);
  });

  test('a page block is never updated, not even with the same sub-page', () => {
    const p = page(['red']);
    const block = p.alice.insertBlock(p.end('red'), { parent: null, key: 'a5' }, pageBlock(SUB));
    p.tree.apply(block);

    refused(p.tree, p.alice.update(block.id, TEXT), p.alice);
    refused(p.tree, p.alice.update(block.id, pageBlock(SUB)), p.alice);
  });

  test('a page block is refused when its sub-page is or was held by another page block of the tree, or is not a UUID in lower case', () => {
    const p = page(['red']);
    const first = p.bob.insertBlock(p.end('red'), { parent: null, key: 'a5' }, pageBlock(SUB));
    p.tree.apply(first);
    p.alice.receive(first);

    refused(p.tree, p.alice.insertBlock(first.id, { parent: null, key: 'a6' }, pageBlock(SUB)), p.alice);
    refused(p.tree, p.alice.insertBlock(first.id, { parent: null, key: 'a6' }, pageBlock(OTHER_SUB.toUpperCase())), p.alice);
    refused(p.tree, p.alice.insertBlock(first.id, { parent: null, key: 'a6' }, pageBlock('workspace-1/page-2')), p.alice);

    p.tree.apply(p.alice.deleteBlock(first.id));
    refused(p.tree, p.alice.insertBlock(p.end('red'), { parent: null, key: 'a6' }, pageBlock(SUB)), p.alice);
  });

  test('an update, a move, a deletion or a join of a deleted block, or of a block nested in one, is refused', () => {
    const p = page(['Method', 'Step 1', 'Result'], ['Step 1']);
    const deleted = p.alice.deleteBlock(p.block('Method'));
    p.tree.apply(deleted);

    for (const block of [p.block('Method'), p.block('Step 1')]) {
      refused(p.tree, p.bob.update(block, { type: 'heading', level: 2 }), p.bob);
      refused(p.tree, p.bob.move(block, { parent: null, key: 'a5' }), p.bob);
      refused(p.tree, p.bob.deleteBlock(block), p.bob);
    }
    refused(p.tree, p.bob.join(p.block('Step 1'), p.end('Result')), p.bob);
  });

  test('an insertion or a move under a deleted block, or under a block nested in one, is refused', () => {
    const p = page(['Method', 'Step 1', 'Result'], ['Step 1']);
    p.tree.apply(p.alice.deleteBlock(p.block('Method')));

    for (const parent of [p.block('Method'), p.block('Step 1')]) {
      refused(p.tree, p.bob.insertBlock(p.end('Result'), { parent, key: 'a5' }), p.bob);
      refused(p.tree, p.bob.move(p.block('Result'), { parent, key: 'a5' }), p.bob);
    }
  });

  test('text typed in a deleted block is accepted and stays hidden', () => {
    const p = page(['red', 'green']);
    p.tree.apply(p.alice.deleteBlock(p.block('green')));

    assert.deepEqual(p.tree.apply(p.bob.type(p.end('green'), '!')), []);
    assert.deepEqual(texts(p.tree.blocks()), ['red']);
  });

  test('a move that would nest a block under itself or under a block nested in it is refused, and the tree stays unchanged', () => {
    const p = page(['Method', 'Step 1'], ['Step 1']);
    refused(p.tree, p.alice.move(p.block('Method'), { parent: p.block('Step 1'), key: 'a0' }), p.alice);
    refused(p.tree, p.alice.move(p.block('Method'), { parent: p.block('Method'), key: 'a0' }), p.alice);
    assert.deepEqual(texts(p.tree.blocks()), ['Method', ['Step 1']]);
  });

  test('of two concurrent moves that close a cycle, the one that arrives second is refused, whichever has the greater id', () => {
    for (const second of ['smaller', 'greater']) {
      const p = page(['a', 'b']);
      const x = p.alice.move(p.block('a'), { parent: p.block('b'), key: 'a0' });
      const y = p.bob.move(p.block('b'), { parent: p.block('a'), key: 'a0' });
      const [first, arriving] = second === 'greater' ? [x, y] : [y, x];

      p.tree.apply(first);
      refused(p.tree, arriving);
      assert.deepEqual(texts(p.tree.blocks()), first === x ? ['b', ['a']] : ['a', ['b']], second);
    }
  });

  test('joining a page block is refused', () => {
    const p = page(['red']);
    const block = p.alice.insertBlock(p.end('red'), { parent: null, key: 'a5' }, pageBlock(SUB));
    p.tree.apply(block);

    refused(p.tree, p.alice.join(block.id, p.end('red')), p.alice);
  });

  test('a join point with no block that holds text before it is refused', () => {
    const tree = new PageBlockTree(PAGE);
    const alice = new Author(1);
    const top = alice.insertBlock(null, { parent: null, key: 'a0' }, pageBlock(SUB));
    const block = alice.insertBlock(top.id, { parent: null, key: 'a1' });
    for (const operation of [top, block, alice.type(block.id, 'red')]) {
      tree.apply(operation);
    }

    refused(tree, alice.join(block.id, top.id), alice);
  });

  test('a join of a block already joined is refused, whichever join has the greater id', () => {
    for (const second of ['smaller', 'greater']) {
      const p = page(['Hello', 'world']);
      const a = p.alice.join(p.block('world'), p.end('Hello'));
      const b = p.bob.join(p.block('world'), p.end('Hello'));
      const [first, arriving] = second === 'greater' ? [a, b] : [b, a];

      p.tree.apply(first);
      refused(p.tree, arriving);
      assert.deepEqual(texts(p.tree.blocks()), ['Helloworld'], second);
    }
  });

  test('a join that would show the text of a block inside itself is refused, whichever join has the greater id', () => {
    for (const second of ['smaller', 'greater']) {
      const p = page(['red', 'green', 'blue']);
      const moved = p.alice.move(p.block('blue'), { parent: null, key: keyBetween('a0', 'a1') });
      p.tree.apply(moved);
      p.bob.receive(moved);
      const a = p.alice.join(p.block('green'), p.end('blue'));
      const b = p.bob.join(p.block('blue'), p.end('green'));
      const [first, arriving] = second === 'greater' ? [a, b] : [b, a];

      p.tree.apply(first);
      refused(p.tree, arriving);
      assert.deepEqual(texts(p.tree.blocks()), first === a ? ['red', 'bluegreen'] : ['red', 'greenblue'], second);
    }
  });

  test('a block inserted in the text of a deleted block is refused, and so is what builds on it', () => {
    const p = page(['Hello', 'world']);
    p.tree.apply(p.alice.deleteBlock(p.block('world')));
    const divided = p.bob.insertBlock(p.char('world', 1), { parent: null, key: 'a2' });

    refused(p.tree, divided);
    refused(p.tree, p.bob.type(divided.id, '!'));
  });

  test('a block inserted before characters erased from a deleted block is refused, since text typed after them would show in it', () => {
    const p = page(['Hello', 'world', 'foo']);
    const erased = p.alice.erase(p.char('world', 3), p.char('world', 4));
    p.tree.apply(erased);
    p.tree.apply(p.alice.deleteBlock(p.block('world')));
    p.bob.receive(erased);

    refused(p.tree, p.bob.insertBlock(p.char('world', 2), { parent: null, key: keyBetween('a1', 'a2') }), p.bob);
    assert.deepEqual(p.tree.apply(p.bob.insertBlock(p.end('world'), { parent: null, key: keyBetween('a1', 'a2') })), []);
  });

  test('a block inserted before a join point in the text of a deleted block is refused, though it takes no character', () => {
    const p = page(['Hello', 'world', 'foo']);
    p.tree.apply(p.alice.join(p.block('foo'), p.end('world')));
    p.tree.apply(p.alice.deleteBlock(p.block('world')));

    refused(p.tree, p.alice.insertBlock(p.end('world'), { parent: null, key: 'a2' }), p.alice);
  });

  test('a block inserted in the text of a block joined to a deleted one is refused, though no deletion marks the joined block', () => {
    const p = page(['Hello', 'world']);
    const joined = p.alice.join(p.block('world'), p.end('Hello'));
    const deleted = p.alice.deleteBlock(p.block('Hello'));
    p.tree.apply(joined);
    assert.deepEqual(named(p.tree.apply(deleted), p.name), ['BlockDeleted Hello []', 'BlockDeleted world []']);
    p.bob.receive(joined, deleted);

    refused(p.tree, p.bob.insertBlock(p.char('world', 1), { parent: null, key: 'a2' }), p.bob);
  });

  test('a block divided before the deletion of the block arrives keeps its text, and only the deleted block gets a Block Deleted', () => {
    const p = page(['Hello', 'world']);
    const divided = p.bob.insertBlock(p.char('world', 1), { parent: null, key: 'a2' });
    p.tree.apply(divided);

    assert.deepEqual(named(p.tree.apply(p.alice.deleteBlock(p.block('world'))), p.name), ['BlockDeleted world []']);
    assert.deepEqual(texts(p.tree.blocks()), ['Hello', 'rld']);
  });

  test('a block inserted where it takes no text of a deleted block is accepted', () => {
    const p = page(['Hello', 'world', 'foo']);
    const deleted = p.alice.deleteBlock(p.block('world'));
    p.tree.apply(deleted);
    p.bob.receive(deleted);

    assert.deepEqual(p.tree.apply(p.bob.insertBlock(p.end('world'), { parent: null, key: keyBetween('a1', 'a2') })), []);
    assert.deepEqual(texts(p.tree.blocks()), ['Hello', '', 'foo']);
  });

  test('an operation that names what the page does not hold is refused, and so is a deletion of text that covers a marker', () => {
    const p = page(['red']);
    const missing: Id = { replica: 9, counter: 1 };
    refused(p.tree, { type: 'updateBlock', version, id: { replica: 1, counter: 49 }, block: missing, content: TEXT });
    refused(p.tree, { type: 'deleteText', version, id: { replica: 1, counter: 50 }, ranges: [{ ...p.block('red'), length: 1 }] });
    refused(p.tree, { type: 'insertText', version, id: { replica: 1, counter: 51 }, at: { parent: missing, side: 'right' }, text: '!' });
  });
});

describe('Page Block Tree, the events it derives from the effect of an operation', () => {
  test('inserting a page block emits Block Inserted with its sub-page, inserting another block nothing', () => {
    const p = page(['red']);
    const block = p.alice.insertBlock(p.end('red'), { parent: null, key: 'a5' }, pageBlock(SUB));

    assert.deepEqual(p.tree.apply(block), [{ type: 'BlockInserted', pageId: PAGE, blockId: block.id, subPage: SUB }]);
    assert.deepEqual(p.tree.apply(p.alice.insertBlock(block.id, { parent: null, key: 'a6' })), []);
  });

  test('moving a page block emits Block Moved, a move that leaves it where it is or moves another block nothing', () => {
    const p = page(['red', 'green']);
    const block = p.alice.insertBlock(p.end('green'), { parent: null, key: 'a5' }, pageBlock(SUB));
    p.tree.apply(block);
    p.bob.receive(block);
    const x = p.alice.move(block.id, { parent: p.block('red'), key: 'a0' });
    const y = p.bob.move(block.id, { parent: p.block('green'), key: 'a0' });

    assert.deepEqual(p.tree.apply(y), [{ type: 'BlockMoved', pageId: PAGE, blockId: block.id, subPage: SUB }]);
    assert.deepEqual(p.tree.apply(x), [], 'the move with the greater id keeps the block where it put it');
    assert.deepEqual(p.tree.apply(p.alice.move(p.block('red'), { parent: null, key: 'a9' })), []);
    assert.deepEqual(p.tree.pageBlocks(), [{ blockId: block.id, subPage: SUB }], 'a moved page block is still in the page');
  });

  test('deleting a block emits a Block Deleted for it and for each block nested in it, each with the page blocks deleted with it', () => {
    const p = page(['Method', 'Step 1', 'Step 2', 'Result'], ['Step 1', 'Step 2']);
    const sub = p.alice.insertBlock(p.end('Step 2'), { parent: p.block('Step 2'), key: 'a0' }, pageBlock(SUB));
    p.tree.apply(sub);
    const name = (id: Id): string => (id.counter === sub.id.counter && id.replica === sub.id.replica ? 'sub' : p.name(id));

    assert.deepEqual(named(p.tree.apply(p.alice.deleteBlock(p.block('Method'))), name), [
      'BlockDeleted Method [sub]',
      'BlockDeleted Step 1 []',
      'BlockDeleted Step 2 [sub]',
      'BlockDeleted sub [sub]',
    ]);
    assert.deepEqual(texts(p.tree.blocks()), ['Result']);
  });

  test('deleting a block emits a Block Deleted for each block whose text it shows, through every join, but not for the blocks nested in them', () => {
    const p = page(['red', 'green', 'blue', 'pink']);
    for (const operation of [
      p.alice.move(p.block('pink'), { parent: p.block('green'), key: 'a0' }),
      p.alice.join(p.block('green'), p.end('red')),
      p.alice.join(p.block('blue'), p.end('green')),
    ]) {
      p.tree.apply(operation);
    }
    assert.deepEqual(texts(p.tree.blocks()), ['redgreenblue', 'pink']);

    assert.deepEqual(named(p.tree.apply(p.alice.deleteBlock(p.block('red'))), p.name), ['BlockDeleted red []', 'BlockDeleted green []', 'BlockDeleted blue []']);
    assert.deepEqual(texts(p.tree.blocks()), ['pink']);
  });

  test('a join to a block deleted before it arrives emits a Block Deleted for the joined block', () => {
    const p = page(['red', 'green']);
    p.tree.apply(p.alice.deleteBlock(p.block('red')));

    assert.deepEqual(named(p.tree.apply(p.bob.join(p.block('green'), p.end('red'))), p.name), ['BlockDeleted green []']);
    assert.deepEqual(texts(p.tree.blocks()), []);
  });

  test('deleting the old parent of a joined block emits no Block Deleted for it, since its text shows elsewhere', () => {
    const p = page(['red', 'green', 'blue'], ['blue']);
    p.tree.apply(p.alice.join(p.block('blue'), p.end('red')));

    assert.deepEqual(named(p.tree.apply(p.alice.deleteBlock(p.block('green'))), p.name), ['BlockDeleted green []']);
    assert.deepEqual(texts(p.tree.blocks()), ['redblue']);
  });

  test('an update changes the type of a block, which keeps its id and its place, and emits nothing', () => {
    const p = page(['Question', 'Method', 'Result']);
    const shown = p.tree.blocks();

    assert.deepEqual(p.tree.apply(p.alice.update(p.block('Method'), { type: 'heading', level: 2 })), []);
    const updated = p.tree.blocks();
    assert.deepEqual(
      updated.map((block) => [block.block, block.content.type]),
      shown.map((block) => [block.block, block.block === p.block('Method') ? 'heading' : 'text']),
    );
  });

  test('the page blocks of the tree are those it still holds, which deleting the tree lists in Block Tree Deleted, apart from those it deleted', () => {
    const p = page(['red', 'green']);
    const kept = p.alice.insertBlock(p.end('red'), { parent: null, key: keyBetween('a0', 'a1') }, pageBlock(SUB));
    const gone = p.alice.insertBlock(p.end('green'), { parent: p.block('green'), key: 'a0' }, pageBlock(OTHER_SUB));
    for (const operation of [kept, gone, p.alice.deleteBlock(p.block('green'))]) {
      p.tree.apply(operation);
    }

    assert.deepEqual(p.tree.pageBlocks(), [{ blockId: kept.id, subPage: SUB }]);
    assert.deepEqual(p.tree.deletedPageBlocks(), [{ blockId: gone.id, subPage: OTHER_SUB }]);
    assert.deepEqual(p.tree.delete(), { pageId: PAGE, pageBlocks: [{ blockId: kept.id, subPage: SUB }] });
  });
});

describe('Page Block Tree, restored from a snapshot', () => {
  test('compacting operations joins an insertion of text to the one its replica typed before it, when it starts right after its last character', () => {
    const alice = new Author(1);
    const bob = new Author(2);
    const block = alice.insertBlock(null, { parent: null, key: 'a0' });
    const ab = alice.type(block.id, 'ab');
    bob.receive(block, ab);
    const x = bob.type({ replica: 1, counter: ab.id.counter + 1 }, 'x');
    const c = alice.type({ replica: 1, counter: ab.id.counter + 1 }, 'c');
    alice.receive(x);
    const y = alice.type(x.id, 'y');
    const start = alice.type(block.id, 'z');

    assert.deepEqual(compact([block, ab, x, c, y, start]), [block, { ...ab, text: 'abc' }, x, y, start]);
  });

  test('an insertion of text takes no more once its text would pass MAX_JOINED_TEXT, so no compacted operation is much longer than an operation of the protocol', () => {
    const alice = new Author(1);
    const block = alice.insertBlock(null, { parent: null, key: 'a0' });
    const first = alice.type(block.id, 'a'.repeat(MAX_JOINED_TEXT - 1));
    const fits = alice.type({ replica: 1, counter: first.id.counter + MAX_JOINED_TEXT - 2 }, 'b');
    const over = alice.type({ replica: 1, counter: fits.id.counter }, 'c');
    const next = alice.type(over.id, 'd');

    assert.deepEqual(compact([block, first, fits, over, next]), [block, { ...first, text: `${first.text}b` }, { ...over, text: 'cd' }]);
  });

  test('a tree restored from the compacted operations of its log shows the same page, holds the same page blocks, deleted ones included, and takes each next operation as the tree of the log does', () => {
    const tree = new PageBlockTree(PAGE);
    const alice = new Author(1);
    const bob = new Author(2);
    const log: Operation[] = [];
    const accept = (...operations: Operation[]) => {
      for (const operation of operations) {
        tree.apply(operation);
        log.push(operation);
        alice.receive(operation);
        bob.receive(operation);
      }
    };
    // One character per operation, as a client sends what is typed; returns the last one.
    const typed = (author: Author, after: Id, text: string): Id => {
      for (const character of text) {
        const operation = author.type(after, character);
        accept(operation);
        after = operation.id;
      }
      return after;
    };
    const red = alice.insertBlock(null, { parent: null, key: 'a0' });
    accept(red);
    const redEnd = typed(alice, red.id, 'red');
    const green = alice.insertBlock(redEnd, { parent: null, key: 'a1' });
    accept(green);
    const greenEnd = typed(alice, green.id, 'green');
    const blue = bob.insertBlock(greenEnd, { parent: null, key: 'a2' });
    accept(blue);
    const blueEnd = typed(bob, blue.id, 'blue');
    const kept = bob.insertBlock(blueEnd, { parent: null, key: 'a3' }, pageBlock(SUB));
    const gone = alice.insertBlock(greenEnd, { parent: green.id, key: 'a0' }, pageBlock(OTHER_SUB));
    accept(kept, gone);
    // Bob types in green while edits of Alice are on their way.
    const late = bob.type(greenEnd, '!');
    accept(alice.update(green.id, { type: 'heading', level: 1 }), alice.bold({ replica: 1, counter: red.id.counter + 1 }, redEnd), alice.erase(greenEnd));
    accept(late, alice.deleteBlock(gone.id), bob.move(kept.id, { parent: null, key: keyBetween(null, 'a0') }), bob.join(blue.id, late.id));

    const restored = PageBlockTree.restore(PAGE, compact(log));

    assert.ok(compact(log).length < log.length);
    assert.deepEqual(restored.blocks(), tree.blocks());
    assert.deepEqual(restored.pageBlocks(), tree.pageBlocks());
    assert.deepEqual(restored.deletedPageBlocks(), tree.deletedPageBlocks());
    const take = (operation: Operation) => {
      const outcome = (taking: PageBlockTree) => {
        try {
          return taking.apply(operation);
        } catch (error) {
          if (error instanceof PageBlockTreeError) return 'refused';
          throw error;
        }
      };
      assert.deepEqual(outcome(restored), outcome(tree));
      assert.deepEqual(restored.blocks(), tree.blocks());
    };
    const nest = alice.move(red.id, { parent: green.id, key: 'a1' });
    const cycle = bob.move(green.id, { parent: red.id, key: 'a0' });
    take(alice.insertBlock(redEnd, { parent: null, key: 'a5' }, pageBlock(OTHER_SUB)));
    take(alice.update(gone.id, TEXT));
    take(alice.type(redEnd, 's'));
    take(nest);
    take(cycle);
    take(alice.deleteBlock(green.id));
  });
});
