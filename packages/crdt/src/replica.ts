/**
 * The state of a page on one replica: the sequence of its characters, the tree of its blocks and
 * the content of each block, to which it applies every operation of the page.
 *
 * @module
 */

import { characterCount } from './codec.ts';
import { compareIds, idKey, type BlockId, type Id, type IdRange } from './ids.ts';
import type { Anchor, Operation, SequencePosition, TreePlace } from './protocol.ts';
import type { BlockContent, Mark } from './schema.ts';
import { Sequence, type ShownElement, type Span } from './sequence.ts';
import { Tree, type TreeChild, type TreeNode } from './tree.ts';

/**
 * A block shown in the page: its place in the tree, its content, its text, as runs of styled
 * characters and as the elements that show it, and the blocks shown under it, in their order. A
 * block that took the place of a joined one is shown where that block was, but its place is still
 * under it, with a key among its children.
 */
export type ShownBlock = {
  readonly block: BlockId;
  readonly place: TreePlace;
  readonly content: BlockContent;
  readonly text: readonly Span[];
  readonly elements: readonly ShownElement[];
  readonly children: readonly ShownBlock[];
};

/** The greatest counter an operation takes: an insertion of text takes one per character. */
export function lastCounter(operation: Operation): number {
  return operation.id.counter + (operation.type === 'insertText' ? characterCount(operation.text) - 1 : 0);
}

/** The ids an operation refers to, as ranges of the counters of one replica. */
function references(operation: Operation): IdRange[] {
  const one = (id: Id | null | undefined): IdRange[] => (id ? [{ replica: id.replica, counter: id.counter, length: 1 }] : []);
  switch (operation.type) {
    case 'insertBlock':
      return [...one(operation.at.parent), ...one(operation.place.parent)];
    case 'updateBlock':
    case 'deleteBlock':
      return one(operation.block);
    case 'moveBlock':
      return [...one(operation.block), ...one(operation.place.parent)];
    case 'joinBlock':
      return [...one(operation.block), ...one(operation.at.parent)];
    case 'insertText':
      return one(operation.at.parent);
    case 'deleteText':
      return [...operation.ranges];
    case 'setMark':
      return [...one(operation.start.element), ...one(operation.end?.element)];
  }
}

/**
 * Whether `operation` builds on one of `refused`: it refers to the id of one of them, or to an id
 * one of them inserted, such as a character of its text. Its author made it on a replica that held
 * them, so it is refused with them, and a replica withdraws it with them (see `Refused`).
 */
export function buildsOn(operation: Operation, refused: readonly Operation[]): boolean {
  return references(operation).some((range) =>
    refused.some((other) => other.id.replica === range.replica && other.id.counter < range.counter + range.length && range.counter <= lastCounter(other)),
  );
}

/**
 * A page on one replica. It applies each operation once and in an order that respects what the
 * operation builds on, as the session of the page delivers them or as the replica makes them; an
 * operation whose id it already holds has no effect.
 *
 * The content of a block is a last-writer-wins register: of the insertion and the updates of a
 * block, the one with the greatest id sets it, whatever the order they arrive in. The replica keeps
 * them all, so that withdrawing one gives the block the content of the greatest among the others.
 */
export class Replica {
  readonly #sequence = new Sequence();
  readonly #tree = new Tree();
  /** The insertion and the updates of each block, by its key, each with the content it sets, ordered by id. */
  // ponytail: keeps every update forever, so that a withdrawal can go back to the one before; dropping old ones needs to know which updates every replica holds
  readonly #contents = new Map<string, { readonly id: Id; readonly content: BlockContent }[]>();
  #counter = 0;

  /**
   * The greatest counter of the operations the page holds, an insertion of text taking one per
   * character: an operation the replica makes next takes a greater one (see {@link Id}).
   */
  get counter(): number {
    return this.#counter;
  }

  /**
   * Applies `operation` to the page.
   *
   * @returns the moves that have no effect because they would close a cycle: the one applied, or
   *   the moves with greater ids that it undid and did again after it (see `Tree.move`); and the
   *   joins that have no effect: the one applied, or those with greater ids that it deprived of their
   *   effect (see `Sequence.insertJoinPoint`).
   * @throws {Error} if it refers to an element or a block that the page does not hold; the page is
   *   then left as it was.
   */
  apply(operation: Operation): Id[] {
    const skipped = this.#apply(operation);
    this.#counter = Math.max(this.#counter, lastCounter(operation));
    return skipped;
  }

  #apply(operation: Operation): Id[] {
    switch (operation.type) {
      case 'insertBlock':
        // The parent in the tree first: the sequence checks the position before it changes, the tree
        // would be left with the block.
        this.#require(operation.place.parent);
        this.#sequence.insertMarker(operation.id, operation.at, operation.content.type !== 'pageBlock');
        this.#tree.insert(operation.id, operation.place);
        this.#set(operation.id, operation.id, operation.content);
        break;
      case 'updateBlock':
        this.#require(operation.block);
        this.#set(operation.block, operation.id, operation.content);
        break;
      case 'moveBlock':
        return this.#tree.move(operation.id, operation.block, operation.place);
      case 'deleteBlock':
        this.#tree.delete(operation.id, operation.block);
        this.#sequence.deleteBlock(operation.id, operation.block);
        break;
      case 'joinBlock':
        return this.#sequence.insertJoinPoint(operation.id, operation.at, operation.block);
      case 'insertText':
        this.#sequence.insertText(operation.id, operation.at, operation.text);
        break;
      case 'deleteText':
        this.#sequence.deleteText(operation.id, operation.ranges);
        break;
      case 'setMark':
        this.#sequence.setMark(operation);
        break;
    }
    return [];
  }

  /**
   * Takes back `operations`, as if the page had never received them: those of a refusal, which
   * lists the refused operation and those of its author that build on it. Each block gets back the
   * content of the greatest of its insertion and updates that are left, and the moves with greater
   * ids are done again. An operation the page does not hold is ignored.
   *
   * @throws {Error} if it would take back an element of the sequence without the elements inserted
   *   next to it or the marks anchored to it, or a block without an operation that names it; the
   *   page is then left as it was.
   */
  withdraw(operations: readonly Operation[]): void {
    const keys = new Set(operations.map((operation) => idKey(operation.id)));
    for (const operation of operations) {
      const kept = operation.type === 'insertBlock' ? this.#contents.get(idKey(operation.id))?.find((content) => !keys.has(idKey(content.id))) : undefined;
      if (kept !== undefined) {
        throw new Error(`the update ${idKey(kept.id)} names ${idKey(operation.id)}, which is taken back without it`);
      }
    }
    this.#tree.checkWithdraw(operations.map((operation) => operation.id));
    this.#sequence.withdraw(
      operations.flatMap((operation) =>
        operation.type === 'insertText' ? [...operation.text].map((_, index) => ({ replica: operation.id.replica, counter: operation.id.counter + index })) : [operation.id],
      ),
    );
    this.#tree.withdraw(operations.map((operation) => operation.id));
    for (const operation of operations) {
      if (operation.type === 'insertBlock') {
        this.#contents.delete(idKey(operation.id));
      } else if (operation.type === 'updateBlock') {
        const contents = this.#contents.get(idKey(operation.block));
        const index = contents?.findIndex((content) => compareIds(content.id, operation.id) === 0) ?? -1;
        if (index !== -1) {
          contents?.splice(index, 1);
        }
      }
    }
  }

  /** Whether `block` is deleted: deleted itself, or nested in a deleted block (see `Tree`). */
  isDeleted(block: BlockId): boolean {
    return this.#tree.isDeleted(block);
  }

  /** The place of `block` in the tree, if the page holds it: where its insertion or the move of it that took effect last put it. */
  place(block: BlockId): TreePlace | undefined {
    return this.#tree.place(block);
  }

  /**
   * The blocks still in the page: those shown, from the top down, then those joined to a block
   * still in the page, whose text shows there. A block leaves the page when it is deleted, nested in
   * a deleted block, or joined to a block that leaves it.
   */
  present(): BlockId[] {
    const markers = this.#sequence.markers();
    const joinedTo = new Map(markers.flatMap((marker) => (marker.joinedTo === null ? [] : [[idKey(marker.block), marker.joinedTo] as const])));
    const shown = new Map<string, BlockId>();
    const visit = (nodes: readonly TreeNode[]): void => {
      for (const node of nodes) {
        shown.set(idKey(node.block), node.block);
        visit(node.children);
      }
    };
    visit(this.#tree.blocks(markers.map((marker) => marker.block), markers.filter((marker) => marker.joinedTo !== null).map((marker) => marker.block)));
    // A joined block is in the page when the block at the end of its chain of joins is shown.
    const joined: BlockId[] = [];
    const settled = new Map<string, boolean>();
    for (const marker of markers.filter((marker) => marker.joinedTo !== null)) {
      const chain: string[] = [];
      let at: BlockId | undefined = marker.block;
      let present = false;
      while (at !== undefined) {
        const key = idKey(at);
        const known = shown.has(key) ? true : settled.get(key);
        if (known !== undefined) {
          present = known;
          break;
        }
        chain.push(key);
        at = joinedTo.get(key);
      }
      for (const key of chain) {
        settled.set(key, present);
      }
      if (present) {
        joined.push(marker.block);
      }
    }
    return [...shown.values(), ...joined];
  }

  /**
   * The block whose text the marker of `block` divides, `null` if it divides none: the block before
   * it in the sequence that holds text, when the marker takes from it characters, deleted or not,
   * or join points (see `Sequence.divides`).
   *
   * @throws {Error} if `block` is not in the page.
   */
  divides(block: BlockId): BlockId | null {
    return this.#sequence.divides(block);
  }

  /** Where an element goes to come right after `after`, or at the start of the page when `after` is `null`. */
  positionAfter(after: Id | null): SequencePosition {
    return this.#sequence.positionAfter(after);
  }

  /** Where an element goes to come right before `before`, as the marker of a block inserted before another. */
  positionBefore(before: Id): SequencePosition {
    return this.#sequence.positionBefore(before);
  }

  /**
   * The last element of the text that `after` is in: the last one before the next marker of a block
   * that holds text, those that do not show included. A marker placed right after it takes none of
   * them, as the marker of a block inserted after a page block must not.
   */
  textEnd(after: Id): Id {
    return this.#sequence.textEnd(after);
  }

  /** Whether the element `a` comes before the element `b` in the sequence, as the markers of two siblings with the same key are ordered. */
  precedes(a: Id, b: Id): boolean {
    return this.#sequence.precedes(a, b);
  }

  /**
   * The children of `parent`, or of the page when it is `null`, that are not deleted, in their order,
   * each with its key: those joined to another too, whose place the blocks under them take, so that
   * a block placed among them shows where it should.
   */
  children(parent: BlockId | null): TreeChild[] {
    return this.#tree.children(parent, this.#sequence.markers().map((marker) => marker.block));
  }

  /**
   * The block whose text shows the element `element`: the block whose text it is in, or the block
   * that shows the text of that one when it is joined, through any number of joins (see
   * `Sequence.blockOf`).
   *
   * @throws {Error} if `element` is not in the page.
   */
  blockOf(element: Id): BlockId | null {
    return this.#sequence.blockOf(element);
  }

  /**
   * The blocks joined to another, by their key, each with the block whose text shows their text:
   * the block it is joined to, or the one that shows the text of that one, through any number of
   * joins.
   */
  hosts(): Map<string, BlockId> {
    const joinedTo = new Map(this.#sequence.markers().flatMap((marker) => (marker.joinedTo === null ? [] : [[idKey(marker.block), marker.joinedTo] as const])));
    return new Map(
      [...joinedTo].map(([key, block]) => {
        let host = block;
        // The joins with effect make no cycle
        for (let next = joinedTo.get(idKey(host)); next !== undefined; next = joinedTo.get(idKey(host))) {
          host = next;
        }
        return [key, host];
      }),
    );
  }

  /**
   * The anchors of a mark of the style `mark` over the characters from `first` to `last` (see
   * `SetMark`), the start and the end of a run of text that no join point breaks.
   */
  anchors(mark: Mark, first: Id, last: Id): { readonly start: Anchor; readonly end: Anchor | null } {
    return this.#sequence.anchors(mark, first, last);
  }

  /**
   * The blocks shown in the page, from the top down, each with the blocks under it: those that are
   * not deleted, not nested in a deleted one and not joined to another, whose text shows in the
   * block it is joined to.
   */
  blocks(): ShownBlock[] {
    const show = (node: TreeNode): ShownBlock => ({ block: node.block, place: node.place, ...this.block(node.block), children: node.children.map(show) });
    return this.outline().map(show);
  }

  /**
   * The blocks shown in the page, as `blocks` gives them, each with its place and the blocks under
   * it but without its content and its text, so that the tree can be read again without reading the
   * text of the page.
   */
  outline(): TreeNode[] {
    const markers = this.#sequence.markers();
    return this.#tree.blocks(
      markers.map((marker) => marker.block),
      markers.filter((marker) => marker.joinedTo !== null).map((marker) => marker.block),
    );
  }

  /**
   * The content of the block `block` and the text it shows, as `blocks` gives them: only its own,
   * not that of the blocks under it, and none when it is joined to another block.
   *
   * @throws {Error} if `block` is not a block of the page.
   */
  block(block: BlockId): Pick<ShownBlock, 'content' | 'text' | 'elements'> {
    const content = this.#contents.get(idKey(block))?.at(-1)?.content;
    if (content === undefined) {
      throw new Error(`${idKey(block)} is not a block of the page`);
    }
    const { text, elements } = this.#sequence.text(block);
    // A code block shows its text plain, whatever styles concurrent marks left on it.
    return { content, text: content.type === 'code' && text.length > 0 ? [{ text: text.map((span) => span.text).join(''), styles: {} }] : text, elements };
  }

  #require(block: BlockId | null): void {
    if (block !== null && !this.#contents.has(idKey(block))) {
      throw new Error(`${idKey(block)} is not a block of the page`);
    }
  }

  #set(block: BlockId, id: Id, content: BlockContent): void {
    const contents = this.#contents.get(idKey(block)) ?? [];
    const index = contents.findLastIndex((set) => compareIds(set.id, id) <= 0);
    if (contents[index] === undefined || compareIds(contents[index].id, id) !== 0) {
      contents.splice(index + 1, 0, { id, content });
    }
    this.#contents.set(idKey(block), contents);
  }
}
