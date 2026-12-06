/**
 * The tree of the blocks of a page: every block has one parent, the page or another block, and a
 * place among its siblings, given by its position key and, between equal keys, by the order of the
 * markers in the sequence (see `PositionKey`). Moving or nesting a block touches only the
 * tree, never its marker or its characters.
 *
 * Moves follow Kleppmann et al., "A highly-available move operation for replicated trees". The tree
 * keeps the insertions and the moves in a log ordered by their ids, which are their timestamps (see
 * {@link Id}). A move that arrives after moves with greater ids undoes them, takes effect and does
 * them again, so every replica ends with the same tree in whatever order the moves reach it. A move
 * that would put a block under itself or under a block nested in it has no effect. Editing refuses
 * such a move, so a replica holds one only until the refusal arrives and it withdraws the move.
 *
 * Deleting a block marks it, and a block is deleted when it or a block it is nested in is marked.
 * The moves ignore the marks, so they give the same tree on every replica, and a block moved under a
 * deleted block is deleted with it. Editing refuses any update, move, deletion or join of a deleted
 * block, and the insertion or the move of a block under one.
 *
 * @module
 */

import { compareIds, idKey, type BlockId, type Id, type PositionKey } from './ids.ts';
import type { TreePlace } from './protocol.ts';

/**
 * A block shown in the tree, with its place and the blocks shown under it in their order. A block
 * that took the place of a joined one is still under it: its place names that block as its parent.
 */
export type TreeNode = { readonly block: BlockId; readonly place: TreePlace; readonly children: readonly TreeNode[] };

/** A child of a block, or of the page, with its key. */
export type TreeChild = { readonly block: BlockId; readonly key: PositionKey };

/** An insertion or a move, as the log keeps it to undo it and do it again. */
type Move = {
  readonly id: Id;
  readonly block: BlockId;
  readonly place: TreePlace;
  /** The move that had put the block where it was before this one, `undefined` before its insertion. */
  before: Move | undefined;
  /** Whether the move would have closed a cycle, so that it had no effect. */
  skipped: boolean;
};

/** The page, as the parent of the blocks at its top. */
const PAGE = '';

/**
 * The tree of a page on one replica. It applies each operation once, as the session of the page
 * delivers it or as the replica makes it; an operation whose id it already holds has no effect.
 */
export class Tree {
  /** The move that put each block where it is. */
  readonly #places = new Map<string, Move>();
  /** The insertions and the moves, ordered by id. */
  // ponytail: keeps every move forever, since a move with a smaller id may still arrive and undo the later ones; dropping old moves needs to know which ones every replica holds
  readonly #log: Move[] = [];
  readonly #moves = new Map<string, Move>();
  /** The deletions, by their id, each with the key of the block it deletes. */
  readonly #deletions = new Map<string, string>();

  /**
   * Inserts the block `block` at `place`; the id of the insertion is that of the block.
   *
   * @throws {Error} if the parent of `place` is not in the tree.
   */
  insert(block: BlockId, place: TreePlace): void {
    if (!this.#moves.has(idKey(block))) {
      this.#require(place.parent);
      this.#add({ id: block, block, place, before: undefined, skipped: false });
    }
  }

  /**
   * Moves the block `block` to `place` with the move `id`.
   *
   * @returns the moves that have no effect because they would close a cycle: this one, or the
   *   moves with greater ids that it undid and did again after it.
   * @throws {Error} if `block` or the parent of `place` is not in the tree.
   */
  move(id: Id, block: BlockId, place: TreePlace): Id[] {
    if (this.#moves.has(idKey(id))) {
      return [];
    }
    this.#require(block);
    this.#require(place.parent);
    return this.#add({ id, block, place, before: undefined, skipped: false });
  }

  /**
   * Deletes the block `block` with the deletion `id`, together with the blocks nested in it,
   * whenever they get there. They stay in the tree, since later operations may name them.
   *
   * @throws {Error} if `block` is not in the tree.
   */
  delete(id: Id, block: BlockId): void {
    this.#require(block);
    this.#deletions.set(idKey(id), idKey(block));
  }

  /**
   * Takes back the operations with the ids `ids`, as if the tree had never received them: those of
   * a refusal, which lists the refused operation and those of its author that build on it. The
   * moves with greater ids are done again, and one that a withdrawn move made skip may take effect.
   *
   * @throws {Error} as {@link Tree.checkWithdraw}; the tree is then left as it was.
   */
  withdraw(ids: readonly Id[]): void {
    this.checkWithdraw(ids);
    const withdrawn = new Set(ids.map(idKey));
    for (const id of withdrawn) {
      this.#deletions.delete(id);
    }
    const first = ids.flatMap((id) => this.#moves.get(idKey(id)) ?? []).sort((a, b) => compareIds(a.id, b.id))[0];
    if (first === undefined) {
      return;
    }
    for (const move of this.#undoFrom(first.id)) {
      if (withdrawn.has(idKey(move.id))) {
        this.#moves.delete(idKey(move.id));
      } else {
        this.#do(move);
      }
    }
  }

  /**
   * Checks that {@link Tree.withdraw} can take back the operations with the ids `ids`, changing
   * nothing.
   *
   * @throws {Error} if an insertion, a move or a deletion it does not take back names a block whose
   *   insertion it takes back, as the block it moves or deletes or as the parent of its place.
   */
  checkWithdraw(ids: readonly Id[]): void {
    const withdrawn = new Set(ids.map(idKey));
    for (const move of this.#log) {
      if (!withdrawn.has(idKey(move.id)) && [move.block, move.place.parent].some((block) => block !== null && withdrawn.has(idKey(block)))) {
        throw new Error(`${idKey(move.id)} names a block that is taken back without it`);
      }
    }
    for (const [id, block] of this.#deletions) {
      if (!withdrawn.has(id) && withdrawn.has(block)) {
        throw new Error(`the deletion ${id} deletes ${block}, which is taken back without it`);
      }
    }
  }

  /** Whether `block` is deleted: marked by a deletion, or nested in a block that is. */
  isDeleted(block: BlockId): boolean {
    // ponytail: gathers the marks on every call, a count of the marks of each block replaces it for pages with many deletions
    const marked = new Set(this.#deletions.values());
    return [...this.#ancestors(block)].some((at) => marked.has(idKey(at)));
  }

  /** The place of `block`, where the last insertion or move of it that took effect put it, if the tree holds it. */
  place(block: BlockId): TreePlace | undefined {
    return this.#places.get(idKey(block))?.place;
  }

  /** Whether `block` is `ancestor` or nested in it: then a move of `ancestor` under `block` would close a cycle. */
  isWithin(block: BlockId, ancestor: BlockId): boolean {
    return [...this.#ancestors(block)].some((at) => compareIds(at, ancestor) === 0);
  }

  /**
   * The blocks that are not deleted, from the top of the page down, each with the blocks under it,
   * ordered by key and, between equal keys, by the order of their markers. A joined block is not
   * shown: the blocks under it take its place, in their order.
   *
   * @param markers the blocks that are not deleted, in the order of their markers in the sequence.
   * @param joined the blocks joined to another.
   * @throws {Error} if two siblings have the same key and one of them is not in `markers`.
   */
  blocks(markers: readonly BlockId[], joined: readonly BlockId[] = []): TreeNode[] {
    const lifted = new Set(joined.map(idKey));
    const children = this.#children(markers);
    const build = (parent: string): TreeNode[] =>
      (children.get(parent) ?? []).flatMap((move) => {
        const nodes = build(idKey(move.block));
        return lifted.has(idKey(move.block)) ? nodes : [{ block: move.block, place: move.place, children: nodes }];
      });
    return build(PAGE);
  }

  /**
   * The children of `parent`, or of the page when it is `null`, that are not deleted, in their order,
   * the joined ones included: those are not shown, but the blocks under them show in their place.
   *
   * @param markers the blocks that are not deleted, in the order of their markers in the sequence.
   * @throws {Error} if two siblings have the same key and one of them is not in `markers`.
   */
  children(parent: BlockId | null, markers: readonly BlockId[]): TreeChild[] {
    return (this.#children(markers).get(parent === null ? PAGE : idKey(parent)) ?? []).map((move) => ({ block: move.block, key: move.place.key }));
  }

  /** The moves that placed the blocks that are not marked deleted, by the key of their parent, each list in the order of the tree. */
  #children(markers: readonly BlockId[]): Map<string, Move[]> {
    // ponytail: builds the children of every block again at each call, so a change of the editor that inserts or moves k blocks reads the whole tree k times; children kept for each block as moves are applied, undone and redone remove that
    const order = new Map(markers.map((block, index) => [idKey(block), index]));
    const position = (block: BlockId): number => {
      const index = order.get(idKey(block));
      if (index === undefined) {
        throw new Error(`${idKey(block)} has no marker`);
      }
      return index;
    };
    const deleted = new Set(this.#deletions.values());
    const children = new Map<string, Move[]>();
    for (const move of this.#places.values()) {
      if (deleted.has(idKey(move.block))) {
        continue;
      }
      const parent = move.place.parent === null ? PAGE : idKey(move.place.parent);
      const siblings = children.get(parent);
      if (siblings === undefined) {
        children.set(parent, [move]);
      } else {
        siblings.push(move);
      }
    }
    for (const siblings of children.values()) {
      siblings.sort((a, b) => (a.place.key < b.place.key ? -1 : a.place.key > b.place.key ? 1 : position(a.block) - position(b.block)));
    }
    return children;
  }

  /** `block`, then each block it is nested in, up to the top of the page. */
  *#ancestors(block: BlockId): Generator<BlockId> {
    for (let at: BlockId | null = block; at !== null; at = this.#places.get(idKey(at))?.place.parent ?? null) {
      yield at;
    }
  }

  #require(block: BlockId | null): void {
    if (block !== null && !this.#places.has(idKey(block))) {
      throw new Error(`${idKey(block)} is not in the tree`);
    }
  }

  /** Puts `move` in the log in the order of its id, and returns the moves done since that skip. */
  #add(move: Move): Id[] {
    const later = this.#undoFrom(move.id);
    this.#moves.set(idKey(move.id), move);
    return [move, ...later].flatMap((done) => {
      this.#do(done);
      return done.skipped ? [done.id] : [];
    });
  }

  /** Undoes the moves of the log whose ids are not smaller than `id`, newest first, and returns them oldest first. */
  #undoFrom(id: Id): Move[] {
    const undone: Move[] = [];
    for (let last = this.#log.at(-1); last !== undefined && compareIds(last.id, id) >= 0; last = this.#log.at(-1)) {
      this.#log.pop();
      if (!last.skipped) {
        if (last.before === undefined) {
          this.#places.delete(idKey(last.block));
        } else {
          this.#places.set(idKey(last.block), last.before);
        }
      }
      undone.push(last);
    }
    return undone.reverse();
  }

  /** Applies `move` on top of the log, unless it would close a cycle, and appends it to the log. */
  #do(move: Move): void {
    move.before = this.#places.get(idKey(move.block));
    move.skipped = move.place.parent !== null && this.isWithin(move.place.parent, move.block);
    if (!move.skipped) {
      this.#places.set(idKey(move.block), move);
    }
    this.#log.push(move);
  }
}
