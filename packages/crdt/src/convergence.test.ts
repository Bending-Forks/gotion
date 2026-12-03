import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareIds, idKey } from './ids.ts';
import {
  decodeOperation,
  encodeOperation,
  keyBetween,
  MARKS,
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
  type TreePlace,
  type UpdateBlock,
} from './index.ts';

/** The number of runs, each with a seed of its own counted from the first seed: set both to run a failing seed alone. */
const RUNS = 'CONVERGENCE_RUNS';
const SEED = 'CONVERGENCE_SEED';

/** The integer in the environment variable `name`, or `fallback` when it is not set. */
function setting(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) {
    return fallback;
  }
  assert.match(value, /^\d+$/, `${name} is not an integer: ${JSON.stringify(value)}`);
  return Number(value);
}

const version = PROTOCOL_VERSION;
const TEXT: BlockContent = { type: 'text' };
/** The first character typed in a run: each next one is the next code point, so the page shows which character it is. */
const FIRST_CHARACTER = 0x4e00;

/** Pseudorandom numbers from a seed (mulberry32): the same seed always gives the same run. */
class Random {
  #state: number;

  constructor(seed: number) {
    this.#state = seed >>> 0;
  }

  /** A number from 0, included, to 1, excluded. */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }

  /** An integer from `from` to `to`, both included. */
  between(from: number, to: number): number {
    return from + Math.floor(this.next() * (to - from + 1));
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T | undefined {
    return items[Math.floor(this.next() * items.length)];
  }
}

/** Whether two parents in the tree, a block or the page (`null`), are the same. */
function same(a: Id | null, b: Id | null): boolean {
  return a === null || b === null ? a === b : compareIds(a, b) === 0;
}

/** The greatest counter an operation takes: an insertion of text takes one per character. */
function lastCounter(operation: Operation): number {
  return operation.type === 'insertText' ? operation.id.counter + [...operation.text].length - 1 : operation.id.counter;
}

/** How often the runs reached the cases they must reach. */
type Reached = { cycles: number; hiddenByShowingBlock: number; keptAfterOldParentDeleted: number };

// A client that makes operations on its own replica, with a Lamport clock, as in the tests of the
// replica, and keeps what it needs to make them: where each block is in the tree, from the
// insertions and moves it received, and which elements are markers and join points.
class Client {
  readonly replica = new Replica();
  readonly number: number;
  /** How many operations of each client the replica applied, past the page they all start from. */
  readonly applied: number[];
  readonly #reached: Reached;
  #counter = 0;
  readonly #moves: (InsertBlock | MoveBlock)[] = [];
  /** The moves that have no effect because they would close a cycle. */
  #skipped: Id[] = [];
  /** The blocks received, by the keys of their ids. */
  readonly #blocks = new Map<string, Id>();
  readonly #joinPoints = new Set<string>();
  /** The blocks that a join or a deletion names, by the keys of their ids. */
  readonly #joined = new Set<string>();
  readonly #deleted = new Set<string>();
  /** The operations applied, by the keys of their ids. */
  readonly #received = new Map<string, Operation>();

  constructor(number: number, clients: number, reached: Reached) {
    this.number = number;
    this.applied = new Array<number>(clients).fill(0);
    this.#reached = reached;
  }

  /** Counts an operation of the client `from` as applied. */
  count(from: number): void {
    this.applied[from] = (this.applied[from] ?? 0) + 1;
  }

  receive(operation: Operation): void {
    if (this.#received.has(idKey(operation.id))) {
      // As after a reconnection: an operation the replica holds already has no effect.
      assert.deepEqual(this.replica.apply(operation), [], `${idKey(operation.id)} applied twice reports moves`);
      return;
    }
    this.#received.set(idKey(operation.id), operation);
    const skipped = this.replica.apply(operation);
    this.#counter = Math.max(this.#counter, lastCounter(operation));
    switch (operation.type) {
      case 'insertBlock':
        this.#blocks.set(idKey(operation.id), operation.id);
        this.#moves.push(operation);
        break;
      case 'moveBlock':
        // A move does the later ones again, and reports those of them that have no effect.
        this.#moves.push(operation);
        this.#skipped = [...this.#skipped.filter((id) => compareIds(id, operation.id) < 0), ...skipped];
        this.#reached.cycles += skipped.length;
        break;
      case 'joinBlock':
        this.#joinPoints.add(idKey(operation.id));
        this.#joined.add(idKey(operation.block));
        break;
      case 'deleteBlock':
        this.#deleted.add(idKey(operation.block));
        break;
    }
  }

  /** An operation the replica applied already. */
  again(random: Random): Operation | undefined {
    return random.pick([...this.#received.values()]);
  }

  /** Where `block` is in the tree: the place of its insertion or move with the greatest id that has an effect. */
  place(block: Id): TreePlace {
    let latest: InsertBlock | MoveBlock | undefined;
    for (const move of this.#moves) {
      const moved = move.type === 'insertBlock' ? move.id : move.block;
      if (
        compareIds(moved, block) === 0 &&
        !this.#skipped.some((id) => compareIds(id, move.id) === 0) &&
        (latest === undefined || compareIds(move.id, latest.id) > 0)
      ) {
        latest = move;
      }
    }
    assert.ok(latest, `${idKey(block)} is not in the tree`);
    return latest.place;
  }

  /** Whether `block` is `ancestor` or nested in it. */
  isWithin(block: Id, ancestor: Id): boolean {
    for (let at: Id | null = block; at !== null; at = this.place(at).parent) {
      if (compareIds(at, ancestor) === 0) {
        return true;
      }
    }
    return false;
  }

  /** A key under `parent` among the children it has besides `block`: at an end, or between two with different keys. */
  keyAmong(parent: Id | null, block: Id, random: Random): string {
    const keys = [
      ...new Set(
        [...this.#blocks.values()]
          .filter((other) => compareIds(other, block) !== 0)
          .map((other) => this.place(other))
          .filter((place) => same(place.parent, parent))
          .map((place) => place.key),
      ),
    ].sort();
    const index = random.between(0, keys.length);
    return keyBetween(keys[index - 1] ?? null, keys[index] ?? null);
  }

  /**
   * Whether the marker of `block` comes right after `end` in the sequence, past characters that are
   * not shown: then the two blocks are neighbours there, and a join point at `end` takes the place
   * of that marker.
   */
  follows(end: Id, block: Id, shown: ReadonlySet<string>, order: Order): boolean {
    const next = this.#nextShown(end, shown, order);
    return next !== undefined && compareIds(next, block) === 0;
  }

  /**
   * Whether the markers between that of `before` and that of `block` in the sequence, if any, are
   * only of blocks joined, not shown and not deleted: then the two blocks are neighbours there.
   */
  neighbours(before: Id, block: Id, shownBlocks: ReadonlySet<string>, order: Order): boolean {
    const from = order.places.get(idKey(before)) as number;
    const to = order.places.get(idKey(block)) as number;
    return (
      from < to &&
      order.elements.slice(from + 1, to).every((element) => {
        const key = idKey(element);
        return !this.#blocks.has(key) || (!shownBlocks.has(key) && this.#joined.has(key) && !this.#deleted.has(key));
      })
    );
  }

  /**
   * Whether a block divided from `block` right after `after`, with the key of `block`, comes right
   * after it among their siblings: no sibling with that key has its marker between the two.
   */
  dividesInPlace(block: Id, after: Id, order: Order): boolean {
    const place = this.place(block);
    const from = order.places.get(idKey(block)) as number;
    const to = order.places.get(idKey(after)) as number;
    return (
      from < to &&
      [...this.#blocks.values()].every((other) => {
        const at = order.places.get(idKey(other)) as number;
        const sibling = this.place(other);
        return at <= from || at > to || sibling.key !== place.key || !same(sibling.parent, place.parent);
      })
    );
  }

  /**
   * The index of the last of `characters`, shown one after the other, that follows the one at `from`
   * in a run of the sequence that no marker or join point breaks, past characters that are not shown.
   */
  runEnd(characters: readonly Id[], from: number, shown: ReadonlySet<string>, order: Order): number {
    let to = from;
    for (let next = characters[to + 1]; next !== undefined; next = characters[to + 1]) {
      const following = this.#nextShown(characters[to] as Id, shown, order);
      if (following === undefined || compareIds(following, next) !== 0) {
        break;
      }
      to++;
    }
    return to;
  }

  /** The element after `element` in the sequence, past the characters that are not shown, if any. */
  #nextShown(element: Id, shown: ReadonlySet<string>, order: Order): Id | undefined {
    const at = order.places.get(idKey(element)) as number;
    return order.elements.slice(at + 1).find((next) => this.#blocks.has(idKey(next)) || this.#joinPoints.has(idKey(next)) || shown.has(idKey(next)));
  }

  insertBlock(after: Id | null, place: TreePlace, content: BlockContent): InsertBlock {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'insertBlock', version, id, at, place, content }));
  }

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

  erase(characters: readonly Id[]): DeleteText {
    const ranges = characters.map((character) => ({ ...character, length: 1 }));
    return this.#make((id) => ({ type: 'deleteText', version, id, ranges }));
  }

  mark(mark: Mark, first: Id, last: Id, applied: boolean, url: string | undefined): SetMark {
    const { start, end } = this.replica.anchors(mark, first, last);
    return this.#make((id) => ({ type: 'setMark', version, id, mark, applied, ...(url === undefined ? {} : { url }), start, end }));
  }

  join(block: Id, after: Id): JoinBlock {
    const at = this.replica.positionAfter(after);
    return this.#make((id) => ({ type: 'joinBlock', version, id, block, at }));
  }

  #make<T extends Operation>(build: (id: Id) => T): T {
    const operation = build({ replica: this.number, counter: this.#counter + 1 });
    this.receive(operation);
    return operation;
  }
}

/** The elements of the sequence in their order, deleted or not, and the place of each one by the key of its id. */
type Order = { readonly elements: readonly Id[]; readonly places: ReadonlyMap<string, number> };

/**
 * The elements of the sequence of `replica`, as it gives them one after the other: the first is the
 * one an element inserted at the start of the page goes left of, and the end of a mark of bold over
 * an element is anchored before the next one.
 */
function sequence(replica: Replica): Order {
  const elements: Id[] = [];
  const places = new Map<string, number>();
  for (let element = replica.positionAfter(null).parent; element !== null; ) {
    assert.ok(!places.has(idKey(element)), `${idKey(element)} comes twice in the sequence`);
    places.set(idKey(element), elements.length);
    elements.push(element);
    const end = replica.anchors('bold', element, element).end;
    assert.ok(end === null || end.side === 'before', `the end of a mark of bold over ${idKey(element)} is not before an element`);
    element = end?.element ?? null;
  }
  return { elements, places };
}

/** A block shown, with the ids of the characters it shows. */
type Line = { readonly block: Id; readonly characters: readonly Id[] };

/** The blocks shown, from the top of the page down, each followed by those nested in it. */
function lines(blocks: readonly ShownBlock[], characters: ReadonlyMap<string, Id>): Line[] {
  return blocks.flatMap((block) => [
    {
      block: block.block,
      characters: [...block.text.map((span) => span.text).join('')].map((character) => {
        const id = characters.get(character);
        assert.ok(id, `${character} was never typed`);
        return id;
      }),
    },
    ...lines(block.children, characters),
  ]);
}

/** An operation that a client made, with how many operations of each client it had applied then, its own included. */
type Made = { readonly operation: Operation; readonly client: number; readonly seen: readonly number[] };

/**
 * One run: Alice types a few blocks, then two to four clients edit them at once, each receiving the
 * operations of the others now and then, in an order that keeps what each one builds on. In the end
 * every client receives the rest, and two more replicas receive every operation in orders of their
 * own. Every replica must show the same page, which must show every character that was typed, never
 * deleted and not in a deleted block once, and no other.
 */
function simulate(seed: number, reached: Reached): void {
  const random = new Random(seed);
  /** Every character typed, by its text. */
  const characters = new Map<string, Id>();
  let next = FIRST_CHARACTER;
  const text = (length: number): string => Array.from({ length }, () => String.fromCodePoint(next++)).join('');
  const typed = (typing: InsertText): InsertText => {
    [...typing.text].forEach((character, index) => characters.set(character, { replica: typing.id.replica, counter: typing.id.counter + index }));
    return typing;
  };
  const contents: readonly BlockContent[] = [TEXT, TEXT, { type: 'heading', level: 2 }, { type: 'bulletedList' }, { type: 'toDo', checked: true }, { type: 'code' }];

  const count = random.between(2, 4);
  const clients = Array.from({ length: count }, (_, index) => new Client(index + 1, count, reached));
  const alice = clients[0] as Client;
  const history: Operation[] = [];
  let after: Id | null = null;
  let key: string | null = null;
  for (let left = random.between(2, 4); left > 0; left--) {
    key = keyBetween(key, null);
    const block = alice.insertBlock(after, { parent: null, key }, TEXT);
    const typing = typed(alice.type(block.id, text(random.between(1, 4))));
    history.push(block, typing);
    after = { replica: typing.id.replica, counter: lastCounter(typing) };
  }
  const page = [...history];
  for (const client of clients.slice(1)) {
    page.forEach((operation) => client.receive(operation));
  }

  const act = (client: Client): Operation | undefined => {
    const shown = lines(client.replica.blocks(), characters);
    const line = random.pick(shown);
    if (line === undefined) {
      return undefined;
    }
    const visible = new Set(shown.flatMap((other) => other.characters.map(idKey)));
    let computed: Order | undefined;
    const order = (): Order => (computed ??= sequence(client.replica));
    const roll = random.next();
    if (roll < 0.25) {
      return typed(client.type(random.pick([line.block, ...line.characters]) ?? line.block, text(random.between(1, 3))));
    }
    const from = random.between(0, line.characters.length - 1);
    const first = line.characters[from];
    if (roll < 0.35) {
      return first === undefined ? undefined : client.erase(line.characters.slice(from, from + random.between(1, 4)));
    }
    if (roll < 0.47) {
      // Enter where the rest of the text shown is one run of the sequence, which the new marker takes
      // whole, and where the new block, with the key of the divided one, comes right after it.
      const at = line.characters.findIndex(
        (character, index) =>
          index >= from && client.runEnd(line.characters, index, visible, order()) === line.characters.length - 1 && client.dividesInPlace(line.block, character, order()),
      );
      const after = line.characters[at];
      return after === undefined ? undefined : client.insertBlock(after, client.place(line.block), random.pick(contents) ?? TEXT);
    }
    if (roll < 0.6) {
      const shownBlocks = new Set(shown.map((other) => idKey(other.block)));
      const joinable = shown.flatMap((other, index) => {
        const before = shown[index - 1];
        const end = before === undefined ? undefined : (before.characters.at(-1) ?? before.block);
        return end !== undefined && before !== undefined && client.neighbours(before.block, other.block, shownBlocks, order()) && client.follows(end, other.block, visible, order())
          ? [{ block: other.block, end }]
          : [];
      });
      const chosen = random.pick(joinable);
      return chosen === undefined ? undefined : client.join(chosen.block, chosen.end);
    }
    if (roll < 0.75) {
      const targets = shown.filter((other) => !client.isWithin(other.block, line.block));
      const parent = random.chance(0.3) ? null : (random.pick(targets)?.block ?? null);
      return client.move(line.block, { parent, key: client.keyAmong(parent, line.block, random) });
    }
    if (roll < 0.8) {
      return client.deleteBlock(line.block);
    }
    if (roll < 0.87) {
      return client.update(line.block, random.pick(contents) ?? TEXT);
    }
    if (first === undefined) {
      return undefined;
    }
    // A selection takes one mark for each run of the sequence: this one stays in the run of its first character.
    const last = line.characters[Math.min(client.runEnd(line.characters, from, visible, order()), from + random.between(0, 3))] ?? first;
    const mark = random.pick(MARKS) ?? 'bold';
    const applied = random.chance(0.75);
    return client.mark(mark, first, last, applied, mark === 'link' && applied ? `https://example.com/${random.between(1, 3)}` : undefined);
  };

  const made: Made[][] = clients.map(() => []);
  const ready = (client: Client): Made[] =>
    made.flatMap((list, index) => {
      const next = list[client.applied[index] as number];
      return next !== undefined && next.seen.every((seen, other) => (client.applied[other] as number) >= seen) ? [next] : [];
    });
  const deliver = (client: Client, operation: Made): void => {
    client.receive(operation.operation);
    client.count(operation.client);
  };
  for (let steps = random.between(30, 80); steps > 0; steps--) {
    const index = random.between(0, count - 1);
    const client = clients[index] as Client;
    if (random.chance(0.5)) {
      const operation = act(client);
      if (operation !== undefined) {
        // The others receive it as Editing relays it, through its JSON.
        const relayed = decodeOperation(JSON.parse(encodeOperation(operation)));
        made[index]?.push({ operation: relayed, client: index, seen: [...client.applied] });
        client.count(index);
        history.push(relayed);
      }
    } else if (random.chance(0.1)) {
      const again = client.again(random);
      if (again !== undefined) {
        client.receive(again);
      }
    } else {
      const arrived = random.pick(ready(client));
      if (arrived !== undefined) {
        deliver(client, arrived);
      }
    }
  }

  const observers = [100, 101].map((number) => new Client(number, count, reached));
  for (const observer of observers) {
    page.forEach((operation) => observer.receive(operation));
  }
  const replicas = [...clients, ...observers];
  for (const replica of replicas) {
    for (let arrived = random.pick(ready(replica)); arrived !== undefined; arrived = random.pick(ready(replica))) {
      deliver(replica, arrived);
    }
  }

  const shown = alice.replica.blocks();
  for (const replica of replicas.slice(1)) {
    assert.deepEqual(replica.replica.blocks(), shown, `replica ${replica.number} shows another page than replica ${alice.number}`);
  }
  checkCharacters(history, alice.replica, characters, reached);
}

/**
 * Checks that `replica` shows once every character of `characters` that was never deleted and is not
 * in a deleted block, and no other. A character is in a deleted block when its block is deleted, or
 * nested in a deleted one, or joined and its text shown by such a block; a block joined to another
 * shows its text there even when its old parent is deleted.
 *
 * Only the order of the elements in the sequence comes from the replica. The rest comes from the
 * operations: a character or a join point belongs to the nearest marker before it, a block is where
 * the insertions and moves put it, taken in the order of their ids and skipping those that would
 * close a cycle, and the joins taken are those with the smallest ids, each unless its block is joined
 * already or its join point would show the text of that block inside itself.
 */
function checkCharacters(history: readonly Operation[], replica: Replica, characters: ReadonlyMap<string, Id>, reached: Reached): void {
  const markers = new Set(history.flatMap((operation) => (operation.type === 'insertBlock' ? [idKey(operation.id)] : [])));
  const joins = history.filter((operation): operation is JoinBlock => operation.type === 'joinBlock').toSorted((a, b) => compareIds(a.id, b.id));
  /** The block of each character and join point, by the keys of their ids. */
  const owners = new Map<string, string>();
  const { elements } = sequence(replica);
  let owner: string | undefined;
  for (const element of elements) {
    if (markers.has(idKey(element))) {
      owner = idKey(element);
    } else {
      assert.ok(owner !== undefined, `${idKey(element)} comes before every marker`);
      owners.set(idKey(element), owner);
    }
  }
  assert.equal(elements.length, markers.size + characters.size + joins.length, 'the sequence lost an element');

  /** The parent of each block, by the keys of their ids. */
  const parents = new Map<string, string | null>();
  const moves = history.filter((operation) => operation.type === 'insertBlock' || operation.type === 'moveBlock').toSorted((a, b) => compareIds(a.id, b.id));
  for (const move of moves) {
    const block = idKey(move.type === 'insertBlock' ? move.id : move.block);
    const parent = move.place.parent === null ? null : idKey(move.place.parent);
    let at = parent;
    while (at !== null && at !== block) {
      at = parents.get(at) ?? null;
    }
    if (at === null) {
      parents.set(block, parent);
    }
  }

  const deletedCharacters = new Set(
    history.flatMap((operation) =>
      operation.type === 'deleteText'
        ? operation.ranges.flatMap(({ replica, counter, length }) => Array.from({ length }, (_, offset) => idKey({ replica, counter: counter + offset })))
        : [],
    ),
  );
  const deletedBlocks = new Set(history.flatMap((operation) => (operation.type === 'deleteBlock' ? [idKey(operation.block)] : [])));
  const underDeleted = (block: string): boolean => {
    for (let at: string | null | undefined = block; typeof at === 'string'; at = parents.get(at)) {
      if (deletedBlocks.has(at)) {
        return true;
      }
    }
    return false;
  };
  /** For each joined block, the block of the join point that shows its text. */
  const joinedTo = new Map<string, string>();
  for (const join of joins) {
    const block = idKey(join.block);
    const at = owners.get(idKey(join.id)) as string;
    let owner: string | undefined = at;
    while (owner !== undefined && owner !== block) {
      owner = joinedTo.get(owner);
    }
    if (!joinedTo.has(block) && owner === undefined) {
      joinedTo.set(block, at);
    }
  }

  const times = new Map<string, number>();
  for (const line of lines(replica.blocks(), characters)) {
    for (const character of line.characters) {
      times.set(idKey(character), (times.get(idKey(character)) ?? 0) + 1);
    }
  }
  for (const [character, id] of characters) {
    const key = idKey(id);
    let block = owners.get(key) as string;
    let visible = !deletedCharacters.has(key);
    let joined = false;
    let oldParentDeleted = false;
    while (visible) {
      const to = joinedTo.get(block);
      if (deletedBlocks.has(block) || (to === undefined && underDeleted(block))) {
        visible = false;
      } else if (to === undefined) {
        break;
      } else {
        oldParentDeleted ||= underDeleted(block);
        joined = true;
        block = to;
      }
    }
    if (!visible && joined && !deletedCharacters.has(key)) {
      reached.hiddenByShowingBlock++;
    }
    if (visible && oldParentDeleted) {
      reached.keptAfterOldParentDeleted++;
    }
    assert.equal(times.get(key) ?? 0, visible ? 1 : 0, `${character} (${key}) shows ${times.get(key) ?? 0} times`);
  }
}

test('random concurrent edits converge on every replica and keep every character not deleted once', () => {
  const runs = setting(RUNS, 1000);
  const first = setting(SEED, 1);
  assert.ok(Number.isSafeInteger(runs) && runs > 0, `${RUNS} is not a positive integer: ${runs}`);
  assert.ok(first < 2 ** 32, `${SEED} is not below 2^32: ${first}`);
  const reached: Reached = { cycles: 0, hiddenByShowingBlock: 0, keptAfterOldParentDeleted: 0 };
  for (let run = 0; run < runs; run++) {
    const seed = (first + run) >>> 0;
    try {
      simulate(seed, reached);
    } catch (error) {
      throw new Error(`seed ${seed} fails: run it alone with ${SEED}=${seed} ${RUNS}=1 npm test -w packages/crdt`, { cause: error });
    }
  }
  if (runs >= 1000) {
    // The runs must reach the cases that random edits reach seldom.
    assert.ok(reached.cycles > 0, 'no move closed a cycle');
    assert.ok(reached.hiddenByShowingBlock > 0, 'no character was hidden by a deleted block showing it');
    assert.ok(reached.keptAfterOldParentDeleted > 0, 'no joined text stayed after the old parent of its block was deleted');
  }
});
