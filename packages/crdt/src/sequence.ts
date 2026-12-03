/**
 * The one sequence of characters that holds the text of a whole page, with the marker of each block
 * in it.
 *
 * The sequence follows Fugue (Weidner and Kleppmann): every element, a character or a marker, is a
 * child of the element it was inserted next to, on the left or on the right, and the order of the
 * sequence is a walk of that tree: the left children, then the element, then the right children,
 * siblings on the same side ordered by their ids. Concurrent insertions at the same place keep the
 * text of each collaborator together, typed forwards or backwards.
 *
 * A character belongs to the block of the nearest marker before it whose block holds text, so a
 * character a concurrent insertion puts after the marker of a page block goes to the block before.
 * Deleting a block keeps its marker, so a character typed in it meanwhile stays in the deleted block
 * and is not shown, instead of moving to the block before. A line break inside a block is a
 * character like any other.
 *
 * Joining a block inserts a join point, an element placed like a character, where the text of the
 * joined block shows from then on (ADR-11): its characters stay after its marker, so an edit or a
 * division of them shows at the join point. Of two join points of the same block only the one with
 * the smaller id shows it, and a join point that would show the text of a block inside itself,
 * directly or through other join points, shows nothing: the join points are taken in the order of
 * their ids, each against those taken before it, so replicas that hold the same operations show the
 * same text, whatever the order they applied them in.
 *
 * Deleted characters stay in the tree, since later insertions may name them as their parent.
 *
 * @module
 */

import { compareIds, idKey, type BlockId, type Id, type IdRange } from './ids.ts';
import type { SequencePosition, Side } from './protocol.ts';

type Element = {
  readonly id: Id;
  /** The character, a Unicode code point, or `null` for the marker of a block or a join point. */
  readonly character: string | null;
  /** For a marker, whether its block holds text: a page block does not. */
  readonly holdsText: boolean;
  /** For a join point, the block whose text shows there. */
  readonly joins: BlockId | null;
  readonly left: Element[];
  readonly right: Element[];
  /** A deleted character, or the marker of a deleted block. */
  deleted: boolean;
};

/** The styles of a run of characters, those Markdown can express; a link carries its URL. */
export type Styles = {
  readonly bold?: true;
  readonly italic?: true;
  readonly code?: true;
  readonly strikethrough?: true;
  readonly link?: string;
};

/** A run of characters with the same styles. */
export type Span = { readonly text: string; readonly styles: Styles };

/**
 * A block that is not deleted, with the text it shows. A joined block shows none, since its text
 * shows at its join point, in the text of another block.
 */
export type BlockText = { readonly block: BlockId; readonly joined: boolean; readonly text: readonly Span[] };

/** A marker, with the characters and join points after it up to the next marker that holds text. */
type Owned = { readonly marker: Element; readonly elements: Element[] };

/**
 * The sequence of a page on one replica. It applies each operation once and in an order that
 * respects what the operation builds on, as the session of the page delivers them; an operation
 * whose id it already holds has no effect.
 */
export class Sequence {
  /** The root of the tree, which has only right children. */
  readonly #root: Element = { id: { replica: 0, counter: 0 }, character: null, holdsText: false, joins: null, left: [], right: [], deleted: false };
  readonly #elements = new Map<string, Element>();

  /**
   * Inserts the characters of `text` at `at`: the first one has the id `id`, and each next one is
   * the right child of the one before it, with the next counter.
   *
   * @throws {Error} if the parent of `at` is not in the sequence.
   */
  insertText(id: Id, at: SequencePosition, text: string): void {
    if (this.#elements.has(idKey(id))) {
      return;
    }
    let parent = this.#parent(at);
    let side = at.side;
    let counter = id.counter;
    for (const character of text) {
      parent = this.#attach({ replica: id.replica, counter }, parent, side, { character, holdsText: false, joins: null });
      side = 'right';
      counter++;
    }
  }

  /**
   * Inserts the marker of the block `block` at `at`. A block that holds no text, a page block, gets
   * no character: those after its marker belong to the block before.
   *
   * @throws {Error} if the parent of `at` is not in the sequence.
   */
  insertMarker(block: BlockId, at: SequencePosition, holdsText: boolean): void {
    if (!this.#elements.has(idKey(block))) {
      this.#attach(block, this.#parent(at), at.side, { character: null, holdsText, joins: null });
    }
  }

  /**
   * Inserts at `at` the join point `id` of the block `block`, where the text of that block shows.
   *
   * @throws {Error} if the parent of `at` is not in the sequence, or `block` is not the marker of a block.
   */
  insertJoinPoint(id: Id, at: SequencePosition, block: BlockId): void {
    if (this.#elements.has(idKey(id))) {
      return;
    }
    if (!isMarker(this.#get(block))) {
      throw new Error(`${idKey(block)} is not the marker of a block`);
    }
    this.#attach(id, this.#parent(at), at.side, { character: null, holdsText: false, joins: block });
  }

  /**
   * Deletes the characters of `ranges`, all or none.
   *
   * @throws {Error} if an id is not a character of the sequence.
   */
  deleteText(ranges: readonly IdRange[]): void {
    const deleted: Element[] = [];
    for (const { replica, counter, length } of ranges) {
      for (let offset = 0; offset < length; offset++) {
        const element = this.#get({ replica, counter: counter + offset });
        if (element.character === null) {
          throw new Error(`${idKey(element.id)} is not a character`);
        }
        deleted.push(element);
      }
    }
    for (const element of deleted) {
      element.deleted = true;
    }
  }

  /**
   * Deletes the characters of a block, those inserted in it later included, and keeps its marker.
   *
   * @throws {Error} if `block` is not the marker of a block of the sequence.
   */
  deleteBlock(block: BlockId): void {
    const element = this.#get(block);
    if (!isMarker(element)) {
      throw new Error(`${idKey(block)} is not the marker of a block`);
    }
    element.deleted = true;
  }

  /**
   * Where an element goes to come right after `after` in the sequence, or at its start when `after`
   * is `null`, as Fugue places it: the right child of `after` if it has none, otherwise the left
   * child of the element that follows it.
   *
   * @throws {Error} if `after` is not in the sequence.
   */
  positionAfter(after: Id | null): SequencePosition {
    let next = (after === null ? this.#root : this.#get(after)).right[0];
    if (next === undefined) {
      return { parent: after, side: 'right' };
    }
    while (next.left[0] !== undefined) {
      next = next.left[0];
    }
    return { parent: next.id, side: 'left' };
  }

  /** The blocks that are not deleted, in the order of their markers, each with the text it shows. */
  blocks(): BlockText[] {
    const markers: Owned[] = [];
    const joinPoints: Element[] = [];
    /** The marker that each join point belongs to. */
    const owners = new Map<Element, Owned>();
    let owner: Owned | undefined;
    // ponytail: walks the whole tree on every read, an index over the sequence replaces it for long pages
    for (const element of this.#walk()) {
      if (isMarker(element)) {
        const marker = { marker: element, elements: [] };
        markers.push(marker);
        if (element.holdsText) {
          owner = marker;
        }
        continue;
      }
      owner?.elements.push(element);
      if (element.joins !== null) {
        joinPoints.push(element);
        if (owner !== undefined) {
          owners.set(element, owner);
        }
      }
    }
    const byBlock = new Map(markers.map((marker) => [idKey(marker.marker.id), marker]));
    const shownAt = takeJoinPoints(joinPoints, owners);
    const characters = (marker: Owned): Element[] => {
      const shown: Element[] = [];
      // Without recursion, since a block joined to one that is joined in turn makes a chain as long as the joins.
      const stack = marker.elements.toReversed();
      for (let element = stack.pop(); element !== undefined; element = stack.pop()) {
        if (element.joins === null) {
          if (!element.deleted) {
            shown.push(element);
          }
          continue;
        }
        const joined = byBlock.get(idKey(element.joins));
        if (joined !== undefined && !joined.marker.deleted && shownAt.get(idKey(element.joins)) === element) {
          for (let index = joined.elements.length - 1; index >= 0; index--) {
            stack.push(joined.elements[index] as Element);
          }
        }
      }
      return shown;
    };
    return markers
      .filter((marker) => !marker.marker.deleted)
      .map((marker) => {
        const joined = shownAt.has(idKey(marker.marker.id));
        return { block: marker.marker.id, joined, text: joined ? [] : spans(characters(marker)) };
      });
  }

  /** The elements in the order of the sequence, without recursion, since a run of text is a chain as deep as it is long. */
  *#walk(): Generator<Element> {
    const stack = this.#root.right.toReversed().map((element) => ({ element, expand: true }));
    for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
      const { element, expand } = entry;
      if (!expand) {
        yield element;
        continue;
      }
      stack.push(...element.right.toReversed().map((child) => ({ element: child, expand: true })));
      stack.push({ element, expand: false });
      stack.push(...element.left.toReversed().map((child) => ({ element: child, expand: true })));
    }
  }

  #parent(at: SequencePosition): Element {
    return at.parent === null ? this.#root : this.#get(at.parent);
  }

  #get(id: Id): Element {
    const element = this.#elements.get(idKey(id));
    if (element === undefined) {
      throw new Error(`${idKey(id)} is not in the sequence`);
    }
    return element;
  }

  #attach(id: Id, parent: Element, side: Side, kind: Pick<Element, 'character' | 'holdsText' | 'joins'>): Element {
    const element: Element = { id, ...kind, left: [], right: [], deleted: false };
    const siblings = side === 'left' ? parent.left : parent.right;
    const index = siblings.findIndex((sibling) => compareIds(sibling.id, id) > 0);
    siblings.splice(index === -1 ? siblings.length : index, 0, element);
    this.#elements.set(idKey(id), element);
    return element;
  }
}

function isMarker(element: Element): boolean {
  return element.character === null && element.joins === null;
}

/**
 * The join point that shows the text of each joined block, by the key of the block. The join points
 * are taken in the order of their ids; one is left out if its block is already joined, or if the
 * block it belongs to is that block, or shows at a join point that belongs to that block, and so on
 * through the join points taken before it.
 */
function takeJoinPoints(joinPoints: readonly Element[], owners: ReadonlyMap<Element, Owned>): Map<string, Element> {
  const shownAt = new Map<string, Element>();
  for (const point of joinPoints.toSorted((a, b) => compareIds(a.id, b.id))) {
    const joined = idKey(point.joins as BlockId);
    if (shownAt.has(joined)) {
      continue;
    }
    let owner = owners.get(point);
    while (owner !== undefined && idKey(owner.marker.id) !== joined) {
      const next = shownAt.get(idKey(owner.marker.id));
      owner = next === undefined ? undefined : owners.get(next);
    }
    if (owner === undefined) {
      shownAt.set(joined, point);
    }
  }
  return shownAt;
}

/** The characters as runs with the same styles. */
function spans(characters: readonly Element[]): Span[] {
  return characters.length === 0 ? [] : [{ text: characters.map((element) => element.character).join(''), styles: {} }];
}
