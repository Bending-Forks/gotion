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
 * joined block shows from then on: its characters stay after its marker, so an edit or a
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
import type { Anchor, SequencePosition, SetMark, Side } from './protocol.ts';
import { GROWING_MARKS, MARKS, type Mark } from './schema.ts';

type Element = {
  readonly id: Id;
  /** The character, a Unicode code point, or `null` for the marker of a block or a join point. */
  readonly character: string | null;
  /** For a marker, whether its block holds text: a page block does not. */
  readonly holdsText: boolean;
  /** For a join point, the block whose text shows there. */
  readonly joins: BlockId | null;
  /** The element it was inserted next to, `null` for the root. */
  readonly parent: Element | null;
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
 * What the text of a block shows, in its order: its characters that are not deleted, each with its
 * id, and the join points that show the text of a block, each with what that text shows in turn.
 */
export type ShownElement =
  | { readonly id: Id; readonly character: string }
  | { readonly id: Id; readonly joins: BlockId; readonly elements: readonly ShownElement[] };

/**
 * A block that is not deleted, with the text it shows, as runs of styled characters and as its
 * elements. A joined block shows none, since its text shows at its join point, in the text of
 * another block.
 */
export type BlockText = {
  readonly block: BlockId;
  readonly joined: boolean;
  readonly text: readonly Span[];
  readonly elements: readonly ShownElement[];
};

/** A marker, with the characters and join points after it up to the next marker that holds text. */
type Owned = { readonly marker: Element; readonly elements: Element[] };

/**
 * The sequence of a page on one replica. It applies each operation once and in an order that
 * respects what the operation builds on, as the session of the page delivers them; an operation
 * whose id it already holds has no effect.
 */
export class Sequence {
  /** The root of the tree, which has only right children. */
  readonly #root: Element = { id: { replica: 0, counter: 0 }, character: null, holdsText: false, joins: null, parent: null, left: [], right: [], deleted: false };
  readonly #elements = new Map<string, Element>();
  /** The marks of the styles, by their key. They stay, like the deleted characters they may cover. */
  readonly #marks = new Map<string, SetMark>();
  /** The elements each deletion deleted, by its id, so that withdrawing it can tell what stays deleted. */
  readonly #deletions = new Map<string, readonly Element[]>();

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
   * @returns the join points that have no effect: this one, or those with greater ids that it
   *   deprived of their effect, because they join a block already joined, would show the text of a
   *   block inside itself, or have no block that holds text before them.
   * @throws {Error} if the parent of `at` is not in the sequence, or `block` is not the marker of a block.
   */
  insertJoinPoint(id: Id, at: SequencePosition, block: BlockId): Id[] {
    if (this.#elements.has(idKey(id))) {
      return [];
    }
    if (!isMarker(this.#get(block))) {
      throw new Error(`${idKey(block)} is not the marker of a block`);
    }
    const before = this.#shownJoinPoints();
    this.#attach(id, this.#parent(at), at.side, { character: null, holdsText: false, joins: block });
    const after = this.#shownJoinPoints();
    return [this.#get(id), ...before]
      .filter((point) => !after.has(point))
      .map((point) => point.id)
      .sort(compareIds);
  }

  /** The join points that have an effect. */
  #shownJoinPoints(): Set<Element> {
    // ponytail: walks the whole sequence, twice for each join; the index over the sequence replaces it for long pages
    const { joinPoints, owners } = this.#scan();
    return new Set(takeJoinPoints(joinPoints, owners).values());
  }

  /**
   * Deletes the characters of `ranges` with the deletion `id`, all or none.
   *
   * @throws {Error} if an id is not a character of the sequence.
   */
  deleteText(id: Id, ranges: readonly IdRange[]): void {
    if (this.#deletions.has(idKey(id))) {
      return;
    }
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
    this.#deletions.set(idKey(id), deleted);
  }

  /**
   * Deletes the characters of a block with the deletion `id`, those inserted in it later included,
   * and keeps its marker.
   *
   * @throws {Error} if `block` is not the marker of a block of the sequence.
   */
  deleteBlock(id: Id, block: BlockId): void {
    const element = this.#get(block);
    if (!isMarker(element)) {
      throw new Error(`${idKey(block)} is not the marker of a block`);
    }
    element.deleted = true;
    this.#deletions.set(idKey(id), [element]);
  }

  /**
   * Takes back the elements, the deletions and the marks with the ids `ids`, as if the sequence had
   * never received them: an insertion of text names each of its characters. An element goes only
   * with the elements inserted next to it, the marks anchored to it, the join points of its block
   * and the deletions that deleted it. What another deletion also deleted stays deleted. An id the
   * sequence does not hold is ignored.
   *
   * @throws {Error} if an element it takes back has an element inserted next to it, a mark anchored
   *   to it, a join point of its block or a deletion that deleted it, that it does not take back;
   *   the sequence is then left as it was.
   */
  withdraw(ids: readonly Id[]): void {
    const keys = new Set(ids.map(idKey));
    const gone = new Set(ids.flatMap((id) => this.#elements.get(idKey(id)) ?? []));
    for (const element of gone) {
      const kept = [...element.left, ...element.right].find((child) => !gone.has(child));
      if (kept !== undefined) {
        throw new Error(`${idKey(kept.id)} was inserted next to ${idKey(element.id)}, which is taken back without it`);
      }
    }
    for (const [key, mark] of this.#marks) {
      const anchored = [mark.start, mark.end].some((anchor) => anchor !== null && gone.has(this.#get(anchor.element)));
      if (anchored && !keys.has(key)) {
        throw new Error(`the mark ${key} is anchored to an element that is taken back without it`);
      }
    }
    const markers = new Set([...gone].filter(isMarker).map((marker) => idKey(marker.id)));
    for (const element of this.#elements.values()) {
      if (element.joins !== null && !gone.has(element) && markers.has(idKey(element.joins))) {
        throw new Error(`the join point ${idKey(element.id)} joins ${idKey(element.joins)}, which is taken back without it`);
      }
    }
    for (const [key, deleted] of this.#deletions) {
      if (!keys.has(key) && deleted.some((element) => gone.has(element))) {
        throw new Error(`the deletion ${key} deleted an element that is taken back without it`);
      }
    }
    for (const element of gone) {
      const parent = element.parent as Element;
      const siblings = parent.left.includes(element) ? parent.left : parent.right;
      siblings.splice(siblings.indexOf(element), 1);
      this.#elements.delete(idKey(element.id));
    }
    const restored: Element[] = [];
    for (const key of keys) {
      this.#marks.delete(key);
      for (const element of this.#deletions.get(key) ?? []) {
        restored.push(element);
      }
      this.#deletions.delete(key);
    }
    // ponytail: looks through every deletion on each withdrawal, which only a refusal causes; a count of the deletions of each element replaces it if refusals get frequent
    const stillDeleted = new Set([...this.#deletions.values()].flat());
    for (const element of restored) {
      element.deleted = stillDeleted.has(element);
    }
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

  /**
   * Where an element goes to come right before `before` in the sequence, as Fugue places it: the
   * left child of `before` if it has none, otherwise the right child of the element that precedes it.
   *
   * @throws {Error} if `before` is not in the sequence.
   */
  positionBefore(before: Id): SequencePosition {
    let previous = this.#get(before).left.at(-1);
    if (previous === undefined) {
      return { parent: before, side: 'left' };
    }
    while (previous.right.at(-1) !== undefined) {
      previous = previous.right.at(-1) as Element;
    }
    return { parent: previous.id, side: 'right' };
  }

  /**
   * Whether the element `a` comes before the element `b` in the sequence.
   *
   * @throws {Error} if `a` or `b` is not in the sequence.
   */
  precedes(a: Id, b: Id): boolean {
    const first = this.#get(a);
    const second = this.#get(b);
    // ponytail: walks the sequence up to the first of the two, the index over the sequence replaces it for long pages
    for (const element of this.#walk()) {
      if (element === first || element === second) {
        return element === first && first !== second;
      }
    }
    return false;
  }

  /**
   * The last element before `element` in the sequence, deleted or not, for which `test` holds, or
   * `null` when none does.
   *
   * @throws {Error} if `element` is not in the sequence.
   */
  lastBefore(element: Id, test: (element: Id) => boolean): Id | null {
    const target = this.#get(element);
    let last: Id | null = null;
    // ponytail: walks the sequence up to the element, the index over the sequence replaces it for long pages
    for (const other of this.#walk()) {
      if (other === target) {
        break;
      }
      if (test(other.id)) {
        last = other.id;
      }
    }
    return last;
  }

  /**
   * The last element that belongs to the same text as `after`: the last one before the next marker
   * of a block that holds text, deleted elements and those of a page block included, or `after`
   * itself. An element placed right after it takes none of the elements of that text, those that
   * do not show included, as the characters after the marker of a page block that belong to a
   * deleted block.
   *
   * @throws {Error} if `after` is not in the sequence.
   */
  textEnd(after: Id): Id {
    const start = this.#get(after);
    let end = start;
    let seen = false;
    // ponytail: walks the sequence up to the end of that text, the index over the sequence replaces it for long pages
    for (const element of this.#walk()) {
      if (seen && isMarker(element) && element.holdsText) {
        break;
      }
      if (seen) {
        end = element;
      }
      seen ||= element === start;
    }
    return end.id;
  }

  /**
   * Applies or removes a style with the mark `mark`, which every character between its anchors
   * takes, those inserted there later included.
   *
   * @throws {Error} if an anchor is on an element that is not in the sequence, or a style that does
   *   not grow ends after an element that is not a character.
   */
  setMark(mark: SetMark): void {
    if (this.#marks.has(idKey(mark.id))) {
      return;
    }
    this.#get(mark.start.element);
    // A style that does not grow ends after its last character: after a marker or a join point, it
    // would cover the characters typed right before that element.
    if (mark.end !== null && this.#get(mark.end.element).character === null && !GROWING_MARKS.includes(mark.mark)) {
      throw new Error(`${idKey(mark.end.element)} is not a character, after which a mark of ${mark.mark} ends`);
    }
    this.#marks.set(idKey(mark.id), mark);
  }

  /**
   * The anchors of a mark of the style `mark` over the characters from `first` to `last`: before the
   * first one, and for the styles that grow at their end before the element that follows the last
   * one, or at the end of the sequence (`null`) when none follows it, for the others after the last
   * one.
   *
   * A mark covers a range of the sequence, so `first` and `last` must start and end a run of text
   * that no join point breaks: across a join point the text shown is not in the order of the
   * sequence, and a selection there takes one mark for each run.
   *
   * @throws {Error} if `first` or `last` is not in the sequence, or `last` comes before `first`.
   */
  anchors(mark: Mark, first: Id, last: Id): { readonly start: Anchor; readonly end: Anchor | null } {
    const from = this.#get(first);
    const to = this.#get(last);
    let started = false;
    let ended = false;
    let next: Element | undefined;
    for (const element of this.#walk()) {
      if (ended) {
        next = element;
        break;
      }
      started ||= element === from;
      if (element === to) {
        if (!started) {
          throw new Error(`${idKey(last)} comes before ${idKey(first)} in the sequence`);
        }
        ended = true;
      }
    }
    const start: Anchor = { element: first, side: 'before' };
    if (!GROWING_MARKS.includes(mark)) {
      return { start, end: { element: last, side: 'after' } };
    }
    return { start, end: next === undefined ? null : { element: next.id, side: 'before' } };
  }

  /**
   * The markers of the blocks that are not deleted, in their order, each with the block it is
   * joined to when its join point has effect: the block of the marker that the join point belongs
   * to, whose text shows its text.
   */
  markers(): { readonly block: BlockId; readonly joinedTo: BlockId | null }[] {
    const { markers, joinPoints, owners } = this.#scan();
    const shownAt = takeJoinPoints(joinPoints, owners);
    return markers
      .filter((marker) => !marker.marker.deleted)
      .map((marker) => {
        const point = shownAt.get(idKey(marker.marker.id));
        return { block: marker.marker.id, joinedTo: point === undefined ? null : ((owners.get(point) as Owned).marker.id) };
      });
  }

  /**
   * The block whose text the marker of `block` divides: the nearest marker before it of a block
   * that holds text, deleted or not, when the marker takes characters, deleted or not, or join
   * points from its text. A deleted character counts, since text typed after it at the same time
   * would go to the new block. `null` when it takes none of them, when no such marker comes before
   * it, or when `block` holds no text, as a page block does.
   *
   * @throws {Error} if `block` is not in the sequence.
   */
  divides(block: BlockId): BlockId | null {
    const marker = this.#get(block);
    if (!isMarker(marker) || !marker.holdsText) {
      return null;
    }
    let owner: Element | null = null;
    let seen = false;
    // ponytail: walks the sequence up to the end of the text of the marker, the index over the sequence replaces it for long pages
    for (const element of this.#walk()) {
      if (element === marker) {
        seen = true;
      } else if (isMarker(element)) {
        if (element.holdsText) {
          if (seen) {
            break;
          }
          owner = element;
        }
      } else if (seen) {
        return owner?.id ?? null;
      }
    }
    return null;
  }

  /** The blocks that are not deleted, in the order of their markers, each with the text it shows. */
  blocks(): BlockText[] {
    const { markers, joinPoints, owners, places } = this.#scan();
    const byBlock = new Map(markers.map((marker) => [idKey(marker.marker.id), marker]));
    const shownAt = takeJoinPoints(joinPoints, owners);
    /** The characters a block shows, in their order, and its elements, each join point with what it shows. */
    const show = (marker: Owned): { characters: Element[]; elements: ShownElement[] } => {
      const characters: Element[] = [];
      const elements: ShownElement[] = [];
      // Without recursion, since a block joined to one that is joined in turn makes a chain as long as the joins.
      const stack = marker.elements.toReversed().map((element) => ({ element, into: elements }));
      for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
        const { element, into } = entry;
        if (element.joins === null) {
          if (!element.deleted) {
            characters.push(element);
            into.push({ id: element.id, character: element.character as string });
          }
          continue;
        }
        const joined = byBlock.get(idKey(element.joins));
        if (joined !== undefined && !joined.marker.deleted && shownAt.get(idKey(element.joins)) === element) {
          const shown: ShownElement[] = [];
          into.push({ id: element.id, joins: element.joins, elements: shown });
          for (let index = joined.elements.length - 1; index >= 0; index--) {
            stack.push({ element: joined.elements[index] as Element, into: shown });
          }
        }
      }
      return { characters, elements };
    };
    const styles = this.#styles(places);
    return markers
      .filter((marker) => !marker.marker.deleted)
      .map((marker) => {
        const joined = shownAt.has(idKey(marker.marker.id));
        if (joined) {
          return { block: marker.marker.id, joined, text: [], elements: [] };
        }
        const { characters, elements } = show(marker);
        return { block: marker.marker.id, joined, text: spans(characters, styles), elements };
      });
  }

  /**
   * The styles of a character, from its place in the walk: each element at place `i` is at `4i + 2`,
   * the points before and after it at `4i + 1` and `4i + 3`, and a mark covers what is strictly
   * between its anchors. Of the marks of a style that cover a character, the one with the greatest
   * id says whether the character has that style.
   */
  #styles(places: ReadonlyMap<Element, number>): (character: Element) => Styles {
    // Every element is in the walk, so it has a place.
    const point = (anchor: Anchor | null): number =>
      anchor === null ? Number.POSITIVE_INFINITY : 4 * (places.get(this.#get(anchor.element)) as number) + (anchor.side === 'before' ? 1 : 3);
    const marks = [...this.#marks.values()].map((mark) => ({ mark, from: point(mark.start), to: point(mark.end) }));
    return (character) => {
      const at = 4 * (places.get(character) as number) + 2;
      const winners = new Map<Mark, SetMark>();
      // ponytail: checks every mark for every character, a sweep over the anchors in their order replaces it for pages with many styles
      for (const { mark, from, to } of marks) {
        const winner = winners.get(mark.mark);
        if (from < at && at < to && (winner === undefined || compareIds(mark.id, winner.id) > 0)) {
          winners.set(mark.mark, mark);
        }
      }
      const styles: { -readonly [K in keyof Styles]: Styles[K] } = {};
      for (const name of MARKS) {
        const winner = winners.get(name);
        if (winner?.applied !== true) {
          continue;
        }
        if (name !== 'link') {
          styles[name] = true;
        } else if (winner.url !== undefined) {
          styles.link = winner.url;
        }
      }
      return styles;
    };
  }

  /**
   * Walks the sequence once: the markers in their order, each with the characters and join points
   * after it up to the next marker that holds text, the join points with the marker each one belongs
   * to, and the place of each element in the walk.
   */
  #scan(): { markers: Owned[]; joinPoints: Element[]; owners: Map<Element, Owned>; places: Map<Element, number> } {
    const markers: Owned[] = [];
    const joinPoints: Element[] = [];
    const owners = new Map<Element, Owned>();
    const places = new Map<Element, number>();
    let owner: Owned | undefined;
    // ponytail: walks the whole tree on every read, an index over the sequence replaces it for long pages
    for (const element of this.#walk()) {
      places.set(element, places.size);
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
    return { markers, joinPoints, owners, places };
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
    const element: Element = { id, ...kind, parent, left: [], right: [], deleted: false };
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
    if (owner === undefined) {
      // No text comes before it, so it would show the text nowhere.
      continue;
    }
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
function spans(characters: readonly Element[], styleOf: (character: Element) => Styles): Span[] {
  const runs: { text: string; readonly styles: Styles; readonly key: string }[] = [];
  for (const character of characters) {
    const styles = styleOf(character);
    // The styles are written in the order of MARKS, so equal styles give the same key.
    const key = JSON.stringify(styles);
    const last = runs.at(-1);
    if (last?.key === key) {
      last.text += character.character;
    } else {
      runs.push({ text: character.character ?? '', styles, key });
    }
  }
  return runs.map(({ text, styles }) => ({ text, styles }));
}
