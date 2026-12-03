/**
 * The state of a page on one replica: the sequence of its characters, the tree of its blocks and
 * the content of each block, to which it applies every operation of the page.
 *
 * @module
 */

import { characterCount } from './codec.ts';
import { compareIds, idKey, type BlockId, type Id } from './ids.ts';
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

/**
 * A page on one replica. It applies each operation once and in an order that respects what the
 * operation builds on, as the session of the page delivers them or as the replica makes them; an
 * operation whose id it already holds has no effect.
 *
 * The content of a block is a last-writer-wins register: of the insertion and the updates of a
 * block, the one with the greatest id sets it, whatever the order they arrive in.
 */
export class Replica {
  readonly #sequence = new Sequence();
  readonly #tree = new Tree();
  /** The content of each block, by its key, with the id of the operation that set it. */
  readonly #contents = new Map<string, { readonly id: Id; readonly content: BlockContent }>();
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
   *   the moves with greater ids that it undid and did again after it (see `Tree.move`).
   * @throws {Error} if it refers to an element or a block that the page does not hold; the page is
   *   then left as it was.
   */
  apply(operation: Operation): Id[] {
    const skipped = this.#apply(operation);
    const last = operation.id.counter + (operation.type === 'insertText' ? characterCount(operation.text) - 1 : 0);
    this.#counter = Math.max(this.#counter, last);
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
        this.#sequence.deleteBlock(operation.block);
        break;
      case 'joinBlock':
        this.#sequence.insertJoinPoint(operation.id, operation.at, operation.block);
        break;
      case 'insertText':
        this.#sequence.insertText(operation.id, operation.at, operation.text);
        break;
      case 'deleteText':
        this.#sequence.deleteText(operation.ranges);
        break;
      case 'setMark':
        this.#sequence.setMark(operation);
        break;
    }
    return [];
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
    return this.#tree.children(parent, this.#sequence.blocks().map((text) => text.block));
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
    const texts = this.#sequence.blocks();
    const byBlock = new Map(texts.map((text) => [idKey(text.block), text]));
    const show = (node: TreeNode): ShownBlock => {
      const content = this.#contents.get(idKey(node.block));
      if (content === undefined) {
        throw new Error(`${idKey(node.block)} has no content`);
      }
      const shown = byBlock.get(idKey(node.block));
      const text = shown?.text ?? [];
      return {
        block: node.block,
        place: node.place,
        content: content.content,
        // A code block shows its text plain, whatever styles concurrent marks left on it.
        text: content.content.type === 'code' && text.length > 0 ? [{ text: text.map((span) => span.text).join(''), styles: {} }] : text,
        elements: shown?.elements ?? [],
        children: node.children.map(show),
      };
    };
    const markers = texts.map((text) => text.block);
    const joined = texts.filter((text) => text.joined).map((text) => text.block);
    return this.#tree.blocks(markers, joined).map(show);
  }

  #require(block: BlockId | null): void {
    if (block !== null && !this.#contents.has(idKey(block))) {
      throw new Error(`${idKey(block)} is not a block of the page`);
    }
  }

  #set(block: BlockId, id: Id, content: BlockContent): void {
    const current = this.#contents.get(idKey(block));
    if (current === undefined || compareIds(id, current.id) > 0) {
      this.#contents.set(idKey(block), { id, content });
    }
  }
}
