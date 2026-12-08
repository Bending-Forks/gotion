import { idKey, lastCounter, Replica, type BlockId, type Operation, type PageId, type ShownBlock } from '@gotion/crdt';
import { UUID } from './page.ts';

/** The longest text of an insertion that compaction joins: an operation of the protocol, at most 1 MiB, is about as long. */
export const MAX_JOINED_TEXT = 65_536;

/**
 * The operations of a snapshot, taken one at a time: `operations`, in their order, with each
 * insertion of text that starts right after the last character of an earlier one of its replica
 * joined to that one, as one insertion of both texts, while it stays within `MAX_JOINED_TEXT`.
 * They rebuild the same replica, since each character of an insertion of text after the first is
 * the right child of the one before it, with the next counter; so a page typed one character per
 * operation takes one operation per run of text. One operation at a time, a caller can let other
 * work run between them.
 */
export class Compaction {
  readonly operations: Operation[] = [];
  // Where each insertion of text is among the compacted operations, by the key of its last character.
  readonly #ends = new Map<string, number>();

  add(operation: Operation): void {
    if (operation.type !== 'insertText') {
      this.operations.push(operation);
      return;
    }
    const { id, at } = operation;
    const end = idKey({ replica: id.replica, counter: lastCounter(operation) });
    const continued = at.side === 'right' && at.parent?.replica === id.replica && at.parent.counter === id.counter - 1 ? this.#ends.get(idKey(at.parent)) : undefined;
    const before = continued === undefined ? undefined : (this.operations[continued] as typeof operation);
    if (continued === undefined || before!.text.length + operation.text.length > MAX_JOINED_TEXT) {
      this.#ends.set(end, this.operations.push(operation) - 1);
      return;
    }
    this.operations[continued] = { ...before!, text: before!.text + operation.text };
    this.#ends.delete(idKey(at.parent!));
    this.#ends.set(end, continued);
  }
}

/** `operations` compacted in one go, as `Compaction` does. */
export function compact(operations: readonly Operation[]): Operation[] {
  const compaction = new Compaction();
  for (const operation of operations) compaction.add(operation);
  return compaction.operations;
}

/** A page block, with the sub-page it holds. */
export type PageBlock = { readonly blockId: BlockId; readonly subPage: PageId };

/** Block Inserted: a page block was inserted, so its sub-page is to be created. */
export type BlockInserted = { readonly type: 'BlockInserted'; readonly pageId: PageId; readonly blockId: BlockId; readonly subPage: PageId };

/** Block Moved: a page block moved to another place in the tree of its page, so its sub-page keeps its parent. */
export type BlockMoved = { readonly type: 'BlockMoved'; readonly pageId: PageId; readonly blockId: BlockId; readonly subPage: PageId };

/**
 * Block Deleted: a block left the page, deleted with the block it is nested in or with the block
 * that shows its text. It lists the page blocks deleted with it: itself, if it is one, and those
 * nested in it.
 */
export type BlockDeleted = { readonly type: 'BlockDeleted'; readonly pageId: PageId; readonly blockId: BlockId; readonly pageBlocks: readonly PageBlock[] };

/** An event of an operation on the tree. */
export type BlockEvent = BlockInserted | BlockMoved | BlockDeleted;

/** Block Tree Deleted: the tree of a deleted page is gone, with the page blocks it still held. */
export type BlockTreeDeleted = { readonly pageId: PageId; readonly pageBlocks: readonly PageBlock[] };

/** An operation broke a rule of the Page Block Tree: the tree refuses it and stays as it was. */
export class PageBlockTreeError extends Error {
  override name = 'PageBlockTreeError';
}

/**
 * The root of the Page Block Tree aggregate: the content of one page, as the replica of Editing
 * holds it. It checks each operation against the rules that the CRDT cannot keep, applies it, and
 * derives the events from what the operation changed on the replica. Editing takes the operations
 * of a page one at a time, so the check always runs on a replica that holds every operation accepted
 * so far, and an operation it accepts never changes the effect of one accepted before it.
 */
export class PageBlockTree {
  readonly page: PageId;
  readonly #replica = new Replica();
  /** The page blocks the tree ever held, by the key of their block: they never change, and a deleted one keeps its sub-page from coming back. */
  readonly #pageBlocks = new Map<string, PageBlock>();

  /** The tree of the page `page`, which starts empty together with it. */
  constructor(page: PageId) {
    this.page = page;
  }

  /**
   * The tree of `page` from a snapshot, the operations of {@link compact} on those of its session
   * log up to a `seq`. They are a history the tree already accepted, so they are applied in their
   * order with no check: a check of an operation against those before it in the snapshot could
   * refuse one that the tree took in another order. The page blocks it held are kept, deleted ones
   * included, so a deleted one still keeps its sub-page from coming back.
   */
  static restore(page: PageId, operations: readonly Operation[]): PageBlockTree {
    const tree = new PageBlockTree(page);
    for (const operation of operations) {
      tree.#replica.apply(operation);
      if (operation.type === 'insertBlock' && operation.content.type === 'pageBlock') {
        tree.#pageBlocks.set(idKey(operation.id), { blockId: operation.id, subPage: operation.content.subPage });
      }
    }
    return tree;
  }

  /** The blocks shown in the page, from the top down, each with its content, its text and the blocks under it. */
  blocks(): ShownBlock[] {
    return this.#replica.blocks();
  }

  /**
   * Insert, update, move or nest, delete or join a block, or edit text: checks `operation` and
   * applies it. A move that would close a cycle, a join with no effect and the division of the text
   * of a deleted block show only once the replica has applied them, so the tree withdraws them
   * before it refuses them.
   *
   * @returns the events of what the operation changed.
   * @throws {PageBlockTreeError} if the operation breaks a rule, names what the page does not hold
   *   or is one the replica refuses, such as a deletion of text that covers a marker; the tree is
   *   then left as it was.
   */
  apply(operation: Operation): BlockEvent[] {
    this.#check(operation);
    const before = operation.type === 'deleteBlock' || operation.type === 'joinBlock' ? this.#replica.present() : [];
    const placed = operation.type === 'moveBlock' ? this.#replica.place(operation.block) : undefined;
    let reported: readonly unknown[];
    try {
      reported = this.#replica.apply(operation);
    } catch (error) {
      throw new PageBlockTreeError(`the page cannot take the operation: ${(error as Error).message}`, { cause: error });
    }
    const broken =
      reported.length > 0
        ? operation.type === 'moveBlock'
          ? 'a block cannot be nested under itself or under a block nested in it'
          : 'a block that is joined already, or whose text would show inside itself or nowhere, cannot be joined'
        : operation.type === 'insertBlock' && this.#dividesDeleted(operation.id)
          ? 'the text of a deleted block cannot be divided'
          : undefined;
    if (broken !== undefined) {
      this.#replica.withdraw([operation]);
      throw new PageBlockTreeError(broken);
    }
    switch (operation.type) {
      case 'insertBlock': {
        if (operation.content.type !== 'pageBlock') return [];
        const pageBlock = { blockId: operation.id, subPage: operation.content.subPage };
        this.#pageBlocks.set(idKey(operation.id), pageBlock);
        return [{ type: 'BlockInserted', pageId: this.page, ...pageBlock }];
      }
      case 'moveBlock': {
        const pageBlock = this.#pageBlocks.get(idKey(operation.block));
        const place = this.#replica.place(operation.block);
        const parent = (at: typeof place) => (at?.parent ? idKey(at.parent) : null);
        if (pageBlock === undefined || (place?.key === placed?.key && parent(place) === parent(placed))) return [];
        return [{ type: 'BlockMoved', pageId: this.page, ...pageBlock }];
      }
      case 'deleteBlock':
      case 'joinBlock':
        return this.#deleted(before);
      default:
        return [];
    }
  }

  /** The page blocks the page holds, each with its sub-page. */
  pageBlocks(): PageBlock[] {
    return this.#pageBlocksHeld(true);
  }

  /** The page blocks the page held and has deleted since, each with its sub-page. */
  deletedPageBlocks(): PageBlock[] {
    return this.#pageBlocksHeld(false);
  }

  #pageBlocksHeld(held: boolean): PageBlock[] {
    const present = new Set(this.#replica.present().map(idKey));
    return [...this.#pageBlocks.values()].filter((pageBlock) => present.has(idKey(pageBlock.blockId)) === held);
  }

  /** Delete block tree: the tree goes with its page, and the page blocks it still holds with it. */
  delete(): BlockTreeDeleted {
    return { pageId: this.page, pageBlocks: this.pageBlocks() };
  }

  /** The rules that the replica can tell before it applies `operation`. */
  #check(operation: Operation): void {
    switch (operation.type) {
      case 'insertBlock':
        this.#notDeleted(operation.place.parent, 'a block cannot be inserted under a deleted block');
        if (operation.content.type === 'pageBlock') {
          const { subPage } = operation.content;
          if (!UUID.test(subPage)) throw new PageBlockTreeError('the sub-page of a page block must be a UUID in lower case');
          if ([...this.#pageBlocks.values()].some((pageBlock) => pageBlock.subPage === subPage)) throw new PageBlockTreeError('a page block must hold a sub-page of its own');
        }
        break;
      case 'updateBlock':
        this.#notDeleted(operation.block, 'a deleted block cannot be updated');
        if (this.#pageBlocks.has(idKey(operation.block))) throw new PageBlockTreeError('a page block is never updated');
        if (operation.content.type === 'pageBlock') throw new PageBlockTreeError('no block becomes a page block');
        break;
      case 'moveBlock':
        this.#notDeleted(operation.block, 'a deleted block cannot be moved');
        this.#notDeleted(operation.place.parent, 'a block cannot be moved under a deleted block');
        break;
      case 'deleteBlock':
        this.#notDeleted(operation.block, 'a deleted block cannot be deleted again');
        break;
      case 'joinBlock':
        this.#notDeleted(operation.block, 'a deleted block cannot be joined');
        if (this.#pageBlocks.has(idKey(operation.block))) throw new PageBlockTreeError('a page block cannot be joined');
        break;
    }
  }

  #notDeleted(block: BlockId | null, rule: string): void {
    if (block !== null && this.#replica.isDeleted(block)) throw new PageBlockTreeError(rule);
  }

  /** Whether the marker of `block` divides the text of a block that left the page, which would show it again. */
  #dividesDeleted(block: BlockId): boolean {
    const divided = this.#replica.divides(block);
    return divided !== null && !this.#replica.present().some((present) => idKey(present) === idKey(divided));
  }

  /** A Block Deleted for each block in `before` that has left the page, with the page blocks deleted with it. */
  #deleted(before: readonly BlockId[]): BlockDeleted[] {
    const present = new Set(this.#replica.present().map(idKey));
    const gone = before.filter((block) => !present.has(idKey(block)));
    const pageBlocks = gone.flatMap((block) => this.#pageBlocks.get(idKey(block)) ?? []);
    return gone.map((block) => ({
      type: 'BlockDeleted',
      pageId: this.page,
      blockId: block,
      pageBlocks: pageBlocks.filter((pageBlock) => this.#isWithin(pageBlock.blockId, block)),
    }));
  }

  /** Whether `block` is `ancestor` or nested in it. */
  #isWithin(block: BlockId, ancestor: BlockId): boolean {
    for (let at: BlockId | null | undefined = block; at; at = this.#replica.place(at)?.parent) {
      if (idKey(at) === idKey(ancestor)) return true;
    }
    return false;
  }
}
