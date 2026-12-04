import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Sequence, Tree, type Id, type TreeNode } from './index.ts';

// An operation as its author made it: `apply` replays it on any replica and returns the moves that
// the tree reports as skipped.
type Op = { readonly id: Id; readonly apply: (replica: Replica) => readonly Id[] };

const key = (id: Id) => `${id.replica}:${id.counter}`;

// A replica that makes operations on its own sequence and tree, as a client does, with a Lamport
// clock. The sequence holds only the markers, which order the siblings with the same key.
class Replica {
  readonly sequence = new Sequence();
  readonly tree = new Tree();
  readonly #replica: number;
  #counter = 0;

  constructor(replica: number) {
    this.#replica = replica;
  }

  /** Applies `ops` in order and returns the moves the tree reports as skipped. */
  receive(...ops: Op[]): Id[] {
    const skipped: Id[] = [];
    for (const op of ops) {
      skipped.push(...op.apply(this));
      this.#counter = Math.max(this.#counter, op.id.counter);
    }
    return skipped;
  }

  /** Inserts a block with its marker right after the marker `after`, under `parent` at `key`. */
  insert(after: Id | null, parent: Id | null, key: string): Op {
    const at = this.sequence.positionAfter(after);
    return this.#make((id) => (replica) => {
      replica.sequence.insertMarker(id, at, true);
      replica.tree.insert(id, { parent, key });
      return [];
    });
  }

  move(block: Id, parent: Id | null, key: string): Op {
    return this.#make((id) => (replica) => replica.tree.move(id, block, { parent, key }));
  }

  delete(block: Id): Op {
    return this.#make((id) => (replica) => {
      replica.tree.delete(id, block);
      return [];
    });
  }

  /** The blocks shown, each by its name in `names`, with the blocks nested in it in brackets. */
  render(names: ReadonlyMap<string, string>): string {
    const render = (nodes: readonly TreeNode[]): string =>
      nodes
        .map((node) => {
          const name = names.get(key(node.block)) ?? key(node.block);
          return node.children.length === 0 ? name : `${name}[${render(node.children)}]`;
        })
        .join(' ');
    return render(this.tree.blocks(this.sequence.blocks().map((block) => block.block)));
  }

  #make(apply: (id: Id) => (replica: Replica) => readonly Id[]): Op {
    const id = { replica: this.#replica, counter: this.#counter + 1 };
    const op = { id, apply: apply(id) };
    this.receive(op);
    return op;
  }
}

/** Every order of the operations of `lists` that keeps the order of each list. */
function* interleavings(lists: readonly (readonly Op[])[]): Generator<Op[]> {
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
 * Applies `base`, then the operations each replica made concurrently, one list per replica, in
 * every order a replica can receive them, and checks that every order shows the same tree.
 * Returns that tree, rendered with `names`.
 */
function merge(names: ReadonlyMap<string, string>, base: readonly Op[], ...concurrent: (readonly Op[])[]): string {
  const trees = new Set<string>();
  for (const order of interleavings(concurrent)) {
    const replica = new Replica(99);
    replica.receive(...base, ...order);
    trees.add(replica.render(names));
  }
  assert.equal(trees.size, 1, [...trees].join(' | '));
  return [...trees][0] ?? '';
}

/**
 * Alice with a page of one block per name, each at the top of the page after the one before, and
 * Bob who received it. `nested` puts the block of each of its names under the block before it.
 */
function page(names: string, nested = '') {
  const alice = new Replica(1);
  const base: Op[] = [];
  const ids = new Map<string, Id>();
  const byKey = new Map<string, string>();
  let after: Id | null = null;
  let previous: Id | null = null;
  for (const [index, name] of [...names].entries()) {
    const parent = nested.includes(name) ? previous : null;
    const op = alice.insert(after, parent, `a${index}`);
    base.push(op);
    ids.set(name, op.id);
    byKey.set(key(op.id), name);
    after = op.id;
    previous = op.id;
  }
  const bob = new Replica(2);
  const carol = new Replica(3);
  bob.receive(...base);
  carol.receive(...base);
  const id = (name: string): Id => {
    const found = ids.get(name);
    assert.ok(found, name);
    return found;
  };
  const named = (op: Op, name: string): Op => {
    byKey.set(key(op.id), name);
    return op;
  };
  return { alice, bob, carol, base, id, names: byKey as ReadonlyMap<string, string>, named };
}

describe('Tree', () => {
  test('siblings follow their keys, whatever the order of their markers', () => {
    const { alice, base, names, named } = page('AB');

    const c = named(alice.insert(null, null, 'a0V'), 'C');

    assert.equal(merge(names, [...base, c]), 'A C B');
  });

  test('blocks inserted with the same key at once follow the order of their markers on every replica', () => {
    const { alice, bob, base, id, names, named } = page('A');

    const x = named(alice.insert(id('A'), null, 'a1'), 'X');
    const y = named(bob.insert(null, null, 'a1'), 'Y');

    assert.equal(merge(names, base, [x], [y]), 'A Y X');
  });

  test('two concurrent moves of the same block leave it where the later one puts it, on every replica', () => {
    const { alice, bob, base, id, names } = page('ABC');

    const a = alice.move(id('C'), id('A'), 'a0');
    const b = bob.move(id('C'), id('B'), 'a0');

    assert.equal(merge(names, base, [a], [b]), 'A B[C]');
  });

  test('of two concurrent moves that would make a cycle, the later one has no effect on every replica', () => {
    const { alice, bob, base, id, names } = page('AB');

    const a = alice.move(id('A'), id('B'), 'a0');
    const b = bob.move(id('B'), id('A'), 'a0');

    assert.equal(merge(names, base, [a], [b]), 'B[A]');
  });

  test('of three concurrent moves that would make a cycle of three blocks, the latest one has no effect on every replica', () => {
    const { alice, bob, carol, base, id, names } = page('ABC');

    const a = alice.move(id('A'), id('B'), 'a0');
    const b = bob.move(id('B'), id('C'), 'a0');
    const c = carol.move(id('C'), id('A'), 'a0');

    assert.equal(merge(names, base, [a], [b], [c]), 'C[B[A]]');
  });

  test('the move skipped for a cycle is reported on the replica that applied it first and on the other', () => {
    const { alice, bob, id } = page('AB');

    const a = alice.move(id('A'), id('B'), 'a0');
    const b = bob.move(id('B'), id('A'), 'a0');

    assert.deepEqual(alice.receive(b), [b.id]);
    assert.deepEqual(bob.receive(a), [b.id]);
  });

  test('a move under the block itself or one nested in it has no effect and is reported', () => {
    const { alice, bob, id, names } = page('AC', 'C');

    const under = alice.move(id('A'), id('C'), 'a0');
    const self = alice.move(id('A'), id('A'), 'a0');

    assert.deepEqual(bob.receive(under, self), [under.id, self.id]);
    assert.equal(bob.render(names), 'A[C]');
  });

  test('a block is within itself and the blocks it is nested in, and in no other', () => {
    const { alice, id } = page('ACDB', 'CD');
    const tree = alice.tree;

    assert.equal(tree.isWithin(id('D'), id('A')), true);
    assert.equal(tree.isWithin(id('A'), id('A')), true);
    assert.equal(tree.isWithin(id('A'), id('D')), false);
    assert.equal(tree.isWithin(id('B'), id('A')), false);
  });

  test('a moved block takes the blocks nested in it', () => {
    const { alice, base, id, names } = page('ACB', 'C');

    const a = alice.move(id('A'), id('B'), 'a0');

    assert.equal(merge(names, base, [a]), 'B[A[C]]');
  });

  test('deleting a block hides the blocks nested in it', () => {
    const { alice, base, id, names } = page('ACB', 'C');

    const a = alice.delete(id('A'));

    assert.equal(merge(names, base, [a]), 'B');
  });

  test('a block moved under a block deleted at the same time is deleted with it, on every replica', () => {
    const { alice, bob, base, id, names } = page('ABC');

    const a = alice.delete(id('A'));
    const b = bob.move(id('C'), id('A'), 'a0');

    assert.equal(merge(names, base, [a], [b]), 'B');
  });

  test('a block moved out of a block deleted at the same time stays, on every replica', () => {
    const { alice, bob, base, id, names } = page('ACB', 'C');

    const a = alice.delete(id('A'));
    const b = bob.move(id('C'), null, 'a3');

    assert.equal(merge(names, base, [a], [b]), 'B C');
  });

  test('withdrawing moves undoes them, and a later move of the same block keeps its effect', () => {
    const { alice, id, names } = page('ABCD');

    const first = alice.move(id('D'), id('A'), 'a0');
    const second = alice.move(id('C'), id('A'), 'a1');
    alice.move(id('C'), id('B'), 'a0');
    alice.tree.withdraw([second.id, first.id]);

    assert.equal(alice.render(names), 'A B[C] D');
  });

  test('withdrawing the move that made a cycle gives its effect back to the move it skipped', () => {
    const { alice, bob, id, names } = page('AB');

    const a = alice.move(id('A'), id('B'), 'a0');
    const b = bob.move(id('B'), id('A'), 'a0');
    alice.receive(b);
    alice.tree.withdraw([a.id]);

    assert.equal(alice.render(names), 'A[B]');
  });

  test('withdrawing an insertion and a deletion takes them back', () => {
    const { alice, id, names, named } = page('AB');

    const x = named(alice.insert(id('A'), id('A'), 'a0'), 'X');
    const d = alice.delete(id('B'));
    assert.equal(alice.render(names), 'A[X]');
    alice.tree.withdraw([x.id, d.id]);

    assert.equal(alice.render(names), 'A B');
  });

  test('an operation received twice takes effect once, so withdrawing it once takes it back', () => {
    const { alice, bob, id, names } = page('AB');

    const a = alice.move(id('B'), id('A'), 'a0');
    bob.receive(a, a);
    bob.tree.withdraw([a.id]);

    assert.equal(bob.render(names), 'A B');
  });

  test('an operation that names a block the tree does not hold throws and changes nothing', () => {
    const { alice, id, names } = page('AB');
    const tree = alice.tree;
    const unknown = { replica: 7, counter: 1 };

    assert.throws(() => tree.move({ replica: 1, counter: 50 }, unknown, { parent: null, key: 'a5' }));
    assert.throws(() => tree.move({ replica: 1, counter: 51 }, id('A'), { parent: unknown, key: 'a5' }));
    assert.throws(() => tree.insert({ replica: 1, counter: 52 }, { parent: unknown, key: 'a5' }));
    assert.throws(() => tree.delete({ replica: 1, counter: 53 }, unknown));
    assert.equal(alice.render(names), 'A B');
  });

  test('a block is deleted when it or a block it is nested in is marked, and no longer once moved out of it', () => {
    const { alice, id } = page('ABC', 'B');

    alice.delete(id('A'));
    assert.deepEqual(
      ['A', 'B', 'C'].map((name) => alice.tree.isDeleted(id(name))),
      [true, true, false],
    );

    alice.move(id('B'), null, 'a3');
    assert.deepEqual(
      ['A', 'B', 'C'].map((name) => alice.tree.isDeleted(id(name))),
      [true, false, false],
    );
  });

  test('the place of a block is the one of the last insertion or move that took effect', () => {
    const { alice, bob, id } = page('AB');

    const a = alice.move(id('B'), id('A'), 'a0');
    const b = bob.move(id('A'), id('B'), 'a0');
    alice.receive(b);

    assert.deepEqual(alice.tree.place(id('B')), { parent: id('A'), key: 'a0' });
    assert.deepEqual(alice.tree.place(id('A')), { parent: null, key: 'a0' });
    assert.equal(alice.tree.place({ replica: 7, counter: 1 }), undefined);
    void a;
  });
});
