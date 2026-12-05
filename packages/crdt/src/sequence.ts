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
 * An index follows the tree: its elements in the order of the sequence, as a list, each with a
 * label that grows along it and the marker of the block whose text it is in. So which of two
 * elements comes first, where a text ends and which block a character belongs to take no walk of
 * the sequence, and reading the text of a block visits only that text.
 *
 * @module
 */

import { compareIds, idKey, type BlockId, type Id, type IdRange } from './ids.ts';
import type { Anchor, AnchorSide, SequencePosition, SetMark, Side } from './protocol.ts';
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
  /** The element right before it in the order of the sequence, the root for the first one. */
  previous: Element | null;
  /** The element right after it in the order of the sequence, `null` for the last one. */
  next: Element | null;
  /** A number that grows along the order of the sequence (see `#label`). */
  label: number;
  /**
   * The marker of the block whose text it is in: the nearest marker of a block that holds text at
   * it or before it, `null` before the first one.
   */
  owner: Element | null;
};

/** The labels are integers up to this, so that the points of the anchors (`#point`) stay safe integers. */
const LIMIT = 2 ** 50;

/** The room an element appended at the end of the sequence leaves after its label, for the next ones. */
const GAP = 2 ** 20;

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

/** The styles of a character, with a key that equal styles share. */
type Styled = { readonly styles: Styles; readonly key: string };

/**
 * The sequence of a page on one replica. It applies each operation once and in an order that
 * respects what the operation builds on, as the session of the page delivers them; an operation
 * whose id it already holds has no effect.
 */
export class Sequence {
  /** The root of the tree, which has only right children, and the head of the list of the elements. */
  readonly #root: Element = {
    id: { replica: 0, counter: 0 },
    character: null,
    holdsText: false,
    joins: null,
    parent: null,
    left: [],
    right: [],
    deleted: false,
    previous: null,
    next: null,
    label: 0,
    owner: null,
  };
  readonly #elements = new Map<string, Element>();
  /** The marks of the styles, by their key. They stay, like the deleted characters they may cover. */
  readonly #marks = new Map<string, SetMark>();
  /** The marks anchored to each element, at their start or at their end. */
  readonly #anchored = new Map<Element, SetMark[]>();
  /** The elements each deletion deleted, by its id, so that withdrawing it can tell what stays deleted. */
  readonly #deletions = new Map<string, readonly Element[]>();
  /** The markers of the blocks, deleted or not, in the order of the sequence. */
  #markers: Element[] = [];
  /** The join points, with effect or not. */
  #joinPoints: Element[] = [];
  /** The join point that shows the text of each joined block, by the key of the block, until an operation may change it. */
  #shownAt: Map<string, Element> | null = null;
  /**
   * The marks that cover the place right after markers of blocks that hold text, for those a read
   * reached: a new mark joins those it covers, and a withdrawal drops the marks it takes back.
   */
  readonly #coveringAt = new Map<Element, Covering>();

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
    const before = new Set(this.#joined().values());
    this.#attach(id, this.#parent(at), at.side, { character: null, holdsText: false, joins: block });
    const after = new Set(this.#joined().values());
    return [this.#get(id), ...before]
      .filter((point) => !after.has(point))
      .map((point) => point.id)
      .sort(compareIds);
  }

  /** The join point that shows the text of each joined block, by the key of the block. */
  #joined(): Map<string, Element> {
    this.#shownAt ??= takeJoinPoints(this.#joinPoints);
    return this.#shownAt;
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
    for (const element of this.#joinPoints) {
      if (element.joins !== null && !gone.has(element) && markers.has(idKey(element.joins))) {
        throw new Error(`the join point ${idKey(element.id)} joins ${idKey(element.joins)}, which is taken back without it`);
      }
    }
    for (const [key, deleted] of this.#deletions) {
      if (!keys.has(key) && deleted.some((element) => gone.has(element))) {
        throw new Error(`the deletion ${key} deleted an element that is taken back without it`);
      }
    }
    // What the text of a marker taken back holds goes back to the text before it, from the first element after it that
    // stays: each run of elements taken back is walked once, from its first element
    const resumed: Element[] = [];
    for (const element of gone) {
      if (gone.has(element.previous as Element)) {
        continue;
      }
      let next: Element | null = element;
      let held = false;
      for (; next !== null && gone.has(next); next = next.next) {
        held ||= isTextMarker(next);
      }
      if (held && next !== null) {
        resumed.push(next);
      }
    }
    for (const element of gone) {
      const parent = element.parent as Element;
      const siblings = parent.left.includes(element) ? parent.left : parent.right;
      siblings.splice(siblings.indexOf(element), 1);
      this.#elements.delete(idKey(element.id));
      (element.previous as Element).next = element.next;
      if (element.next !== null) {
        element.next.previous = element.previous;
      }
      this.#anchored.delete(element);
    }
    // A text that a walk from an earlier start already reached is not walked again
    let reached = Number.NEGATIVE_INFINITY;
    for (const start of resumed.toSorted((a, b) => a.label - b.label)) {
      for (let element: Element | null = start; element !== null && element.label > reached && !isTextMarker(element); element = element.next) {
        element.owner = (element.previous as Element).owner;
        reached = element.label;
      }
    }
    this.#markers = this.#markers.filter((marker) => !gone.has(marker));
    this.#joinPoints = this.#joinPoints.filter((point) => !gone.has(point));
    this.#shownAt = null;
    // The marks known to cover the place after the other markers stay, but for those taken back: an element taken back
    // is the anchor only of marks taken back with it
    for (const element of gone) {
      this.#coveringAt.delete(element);
    }
    const restored: Element[] = [];
    for (const key of keys) {
      const mark = this.#marks.get(key);
      for (const element of mark === undefined ? [] : this.#anchorsOf(mark)) {
        this.#anchored.set(element, (this.#anchored.get(element) ?? []).filter((other) => other !== mark));
      }
      for (const covering of mark === undefined ? [] : this.#coveringAt.values()) {
        covering.delete(mark as SetMark);
      }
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
    return this.#get(a).label < this.#get(b).label;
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
    let end = this.#get(after);
    while (end.next !== null && !isTextMarker(end.next)) {
      end = end.next;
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
    for (const element of this.#anchorsOf(mark)) {
      const marks = this.#anchored.get(element);
      if (marks === undefined) {
        this.#anchored.set(element, [mark]);
      } else {
        marks.push(mark);
      }
    }
    const [start, end] = [this.#point(mark.start), this.#point(mark.end)];
    for (const [marker, covering] of this.#coveringAt) {
      if (start <= 4 * marker.label + 3 && 4 * marker.label + 3 < end) {
        covering.add(mark);
      }
    }
  }

  /** The elements `mark` is anchored to that the sequence holds, each once. */
  #anchorsOf(mark: SetMark): Set<Element> {
    return new Set([mark.start, mark.end].flatMap((anchor) => (anchor === null ? [] : (this.#elements.get(idKey(anchor.element)) ?? []))));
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
    const to = this.#get(last);
    if (to.label < this.#get(first).label) {
      throw new Error(`${idKey(last)} comes before ${idKey(first)} in the sequence`);
    }
    const start: Anchor = { element: first, side: 'before' };
    if (!GROWING_MARKS.includes(mark)) {
      return { start, end: { element: last, side: 'after' } };
    }
    return { start, end: to.next === null ? null : { element: to.next.id, side: 'before' } };
  }

  /**
   * The markers of the blocks that are not deleted, in their order, each with the block it is
   * joined to when its join point has effect: the block of the marker that the join point belongs
   * to, whose text shows its text.
   */
  markers(): { readonly block: BlockId; readonly joinedTo: BlockId | null }[] {
    const shownAt = this.#joined();
    return this.#markers
      .filter((marker) => !marker.deleted)
      .map((marker) => ({ block: marker.id, joinedTo: shownAt.get(idKey(marker.id))?.owner?.id ?? null }));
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
    if (!isTextMarker(marker)) {
      return null;
    }
    for (let element = marker.next; element !== null && !isTextMarker(element); element = element.next) {
      if (!isMarker(element)) {
        return (marker.previous as Element).owner?.id ?? null;
      }
    }
    return null;
  }

  /**
   * The block whose text shows the element `element`: the block whose text it is in, or, when that
   * block is joined to another, the block whose text shows its text, through any number of joins.
   * `null` when no marker of a block that holds text comes before it.
   *
   * @throws {Error} if `element` is not in the sequence.
   */
  blockOf(element: Id): BlockId | null {
    const shownAt = this.#joined();
    let owner = this.#get(element).owner;
    // A join point with effect has a block that holds text before it, and the joins with effect make no cycle
    for (let point = owner === null ? undefined : shownAt.get(idKey(owner.id)); point !== undefined; point = owner === null ? undefined : shownAt.get(idKey(owner.id))) {
      owner = point.owner;
    }
    return owner?.id ?? null;
  }

  /** The blocks that are not deleted, in the order of their markers, each with the text it shows. */
  blocks(): BlockText[] {
    const shownAt = this.#joined();
    return this.#markers
      .filter((marker) => !marker.deleted)
      .map((marker) => {
        const joined = shownAt.has(idKey(marker.id));
        return { block: marker.id, joined, ...(joined ? { text: [], elements: [] } : this.#show(marker)) };
      });
  }

  /**
   * The text the block `block` shows, as `blocks` gives it: none when it is joined to another
   * block, whose text shows it, or when it holds no text.
   *
   * @throws {Error} if `block` is not in the sequence.
   */
  text(block: BlockId): { readonly text: readonly Span[]; readonly elements: readonly ShownElement[] } {
    const marker = this.#get(block);
    return this.#joined().has(idKey(block)) ? { text: [], elements: [] } : this.#show(marker);
  }

  /**
   * The text `marker` shows: its characters that are not deleted, as runs of styled characters and
   * as elements, and at each join point with effect the text of the joined block, unless that block
   * is deleted. A marker of a block that holds no text shows none.
   */
  #show(marker: Element): { text: Span[]; elements: ShownElement[] } {
    const shownAt = this.#joined();
    const characters: { readonly character: string; readonly styled: Styled }[] = [];
    const elements: ShownElement[] = [];
    // One frame for the text of the block and one for each joined block shown inside it, the innermost last: without
    // recursion, since a block joined to one that is joined in turn makes a chain as long as the joins.
    const frames = isTextMarker(marker) ? [{ next: marker.next, into: elements, styleOf: this.#styler(marker) }] : [];
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      const element = frame.next;
      if (element === null || isTextMarker(element)) {
        frames.pop();
        continue;
      }
      frame.next = element.next;
      const styled = frame.styleOf(element);
      if (element.joins === null) {
        if (element.character !== null && !element.deleted) {
          characters.push({ character: element.character, styled });
          frame.into.push({ id: element.id, character: element.character });
        }
        continue;
      }
      const joined = this.#get(element.joins);
      if (!joined.deleted && shownAt.get(idKey(joined.id)) === element) {
        const shown: ShownElement[] = [];
        frame.into.push({ id: element.id, joins: joined.id, elements: shown });
        // A block that holds no text shows none where it is joined
        if (isTextMarker(joined)) {
          frames.push({ next: joined.next, into: shown, styleOf: this.#styler(joined) });
        }
      }
    }
    return { text: spans(characters), elements };
  }

  /**
   * The styles of the elements that follow `after`, asked one at a time in their order: a sweep
   * that starts with the marks that cover the place right after `after`, then takes or drops a mark
   * at each of its anchors.
   */
  #styler(after: Element): (element: Element) => Styled {
    const covering = new Covering(this.#covering(after));
    return (element) => {
      const marks = this.#anchored.get(element);
      if (marks === undefined || marks.length === 0) {
        return covering.styled;
      }
      this.#cross(covering, element, 'before', marks);
      const own = covering.styled;
      this.#cross(covering, element, 'after', marks);
      return own;
    };
  }

  /**
   * The marks that cover the place right after `marker`, a marker of a block that holds text: those
   * a read before found, or else a sweep that takes or drops a mark at each anchor from the nearest
   * marker before it whose marks are known, or from the start of the sequence, keeping those of each
   * marker it passes.
   */
  #covering(marker: Element): Covering {
    // ponytail: a text read before the texts in front of it sweeps back to the nearest one whose marks are known, the start of the page at worst, even when no mark reaches it; an index of the marks by their anchors finds them without the sweep
    const known = this.#coveringAt.get(marker);
    if (known !== undefined || this.#marks.size === 0) {
      return known ?? new Covering();
    }
    let from = marker;
    while (from.previous !== null && !this.#coveringAt.has(from)) {
      from = from.previous;
    }
    const before = this.#coveringAt.get(from);
    const covering = new Covering(before);
    for (let element: Element | null = before === undefined ? from : from.next; element !== null; element = element.next) {
      const marks = this.#anchored.get(element) ?? [];
      this.#cross(covering, element, 'before', marks);
      this.#cross(covering, element, 'after', marks);
      if (isTextMarker(element)) {
        this.#coveringAt.set(element, new Covering(covering));
        if (element === marker) {
          break;
        }
      }
    }
    return covering;
  }

  /** Takes into `covering` the marks of `marks` that start at the side `side` of `element`, and drops those that end there. */
  #cross(covering: Covering, element: Element, side: AnchorSide, marks: readonly SetMark[]): void {
    for (const mark of marks) {
      // A mark whose end comes before its start covers nothing
      if (isAt(mark.start, element, side) && this.#point(mark.start) < this.#point(mark.end)) {
        covering.add(mark);
      } else if (isAt(mark.end, element, side)) {
        covering.delete(mark);
      }
    }
  }

  /**
   * Where an anchor is in the order of the sequence: an element with the label `l` is at `4l + 2`,
   * the points right before and right after it at `4l + 1` and `4l + 3`, and the end of the
   * sequence after them all, so that a mark covers what is strictly between its anchors.
   */
  #point(anchor: Anchor | null): number {
    return anchor === null ? Number.POSITIVE_INFINITY : 4 * this.#get(anchor.element).label + (anchor.side === 'before' ? 1 : 3);
  }

  #parent(at: SequencePosition): Element {
    if (at.parent === null && at.side !== 'right') {
      throw new Error('the root of the sequence has only right children');
    }
    return at.parent === null ? this.#root : this.#get(at.parent);
  }

  #get(id: Id): Element {
    const element = this.#elements.get(idKey(id));
    if (element === undefined) {
      throw new Error(`${idKey(id)} is not in the sequence`);
    }
    return element;
  }

  /**
   * Adds an element to the tree, among the children of `parent` on `side` in the order of their ids,
   * and to the list of the index, right after the element that comes before it in the order of the
   * sequence.
   */
  #attach(id: Id, parent: Element, side: Side, kind: Pick<Element, 'character' | 'holdsText' | 'joins'>): Element {
    const siblings = side === 'left' ? parent.left : parent.right;
    const found = siblings.findIndex((sibling) => compareIds(sibling.id, id) > 0);
    const index = found === -1 ? siblings.length : found;
    // After the subtree of the sibling before it; or else right after its parent, on the right; or, as the first left
    // child, right before the first element of the subtree of its parent
    const sibling = siblings[index - 1];
    const previous = sibling !== undefined ? last(sibling) : side === 'right' ? parent : (first(parent).previous as Element);
    const element: Element = { id, ...kind, parent, left: [], right: [], deleted: false, previous, next: previous.next, label: 0, owner: previous.owner };
    siblings.splice(index, 0, element);
    previous.next = element;
    if (element.next !== null) {
      element.next.previous = element;
    }
    this.#elements.set(idKey(id), element);
    this.#label(element);
    if (isTextMarker(element)) {
      // It takes the rest of the text it is inserted in
      element.owner = element;
      for (let next = element.next; next !== null && !isTextMarker(next); next = next.next) {
        next.owner = element;
      }
      this.#shownAt = null;
    }
    if (isMarker(element)) {
      this.#markers.splice(this.#markers.findLastIndex((marker) => marker.label < element.label) + 1, 0, element);
    } else if (element.joins !== null) {
      this.#joinPoints.push(element);
      this.#shownAt = null;
    }
    return element;
  }

  /**
   * Gives `element`, just linked into the list, a label between those of the elements around it: in
   * the middle, or, at the end of the sequence, a fixed gap after the last one, so that typing at the
   * end uses little room. When no integer is left between them, the labels of a run of elements
   * around it are first spread out (see `#spread`).
   */
  #label(element: Element): void {
    const previous = element.previous as Element;
    let room = (element.next?.label ?? LIMIT) - previous.label;
    if (room < 2) {
      this.#spread(element);
      room = (element.next?.label ?? LIMIT) - previous.label;
    }
    element.label = previous.label + (element.next === null ? Math.min(GAP, Math.floor(room / 2)) : Math.floor(room / 2));
  }

  /**
   * Spreads evenly the labels of a run of elements around `element`, which has none yet: the
   * shortest run, doubling its length, whose elements can each take as much room as there are
   * elements in it, so that the longer the run, the longer it takes to fill again (an order
   * maintenance in the manner of Dietz and Sleator).
   *
   * @throws {Error} if the labels up to `LIMIT` do not leave room between every two elements.
   */
  #spread(element: Element): void {
    let first = element;
    let last = element;
    for (let count = 1, length = 2; ; length *= 2) {
      while (count < length && first.previous !== this.#root) {
        first = first.previous as Element;
        count++;
      }
      while (count < length && last.next !== null) {
        last = last.next;
        count++;
      }
      const low = (first.previous as Element).label;
      const step = Math.floor(((last.next?.label ?? LIMIT) - low) / (count + 1));
      if (step >= count || (first.previous === this.#root && last.next === null)) {
        if (step < 2) {
          throw new Error('the sequence has no room left in its labels');
        }
        let label = low;
        for (let next = first; ; next = next.next as Element) {
          label += step;
          next.label = label;
          if (next === last) {
            return;
          }
        }
      }
    }
  }
}

function isMarker(element: Element): boolean {
  return element.character === null && element.joins === null;
}

/** Whether `element` is the marker of a block that holds text, whose text is the elements after it up to the next such marker. */
function isTextMarker(element: Element): boolean {
  return isMarker(element) && element.holdsText;
}

/** The first element of the subtree of `element` in the order of the sequence. */
function first(element: Element): Element {
  let first = element;
  while (first.left[0] !== undefined) {
    first = first.left[0];
  }
  return first;
}

/** The last element of the subtree of `element` in the order of the sequence. */
function last(element: Element): Element {
  let last = element;
  while (last.right.at(-1) !== undefined) {
    last = last.right.at(-1) as Element;
  }
  return last;
}

/** Whether `anchor` is on the side `side` of `element`. */
function isAt(anchor: Anchor | null, element: Element, side: AnchorSide): boolean {
  return anchor !== null && anchor.side === side && compareIds(anchor.element, element.id) === 0;
}

/**
 * The marks that cover a place, those of each style in the order of their ids, so that taking or
 * dropping one, and finding the one that decides each style, does not look at all of them.
 */
class Covering {
  readonly #marks = new Map<Mark, SetMark[]>();
  #styled: Styled | null = null;

  constructor(from?: Covering) {
    if (from !== undefined) {
      for (const [style, marks] of from.#marks) {
        this.#marks.set(style, [...marks]);
      }
      this.#styled = from.#styled;
    }
  }

  add(mark: SetMark): void {
    const marks = this.#marks.get(mark.mark) ?? [];
    const index = byId(marks, mark);
    if (marks[index] !== mark) {
      marks.splice(index, 0, mark);
      this.#marks.set(mark.mark, marks);
      this.#styled = null;
    }
  }

  delete(mark: SetMark): void {
    const marks = this.#marks.get(mark.mark) ?? [];
    const index = byId(marks, mark);
    if (marks[index] === mark) {
      marks.splice(index, 1);
      this.#styled = null;
    }
  }

  /** The styles of a character these marks cover: of the marks of a style, the one with the greatest id decides. */
  get styled(): Styled {
    this.#styled ??= stylesOf([...this.#marks.values()].flatMap((marks) => marks.slice(-1)));
    return this.#styled;
  }
}

/** Where `mark` is, or goes, among `marks` in the order of their ids. */
function byId(marks: readonly SetMark[], mark: SetMark): number {
  let low = 0;
  let high = marks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareIds((marks[middle] as SetMark).id, mark.id) < 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** The styles of a character that `marks` cover: of the marks of a style, the one with the greatest id decides. */
function stylesOf(marks: Iterable<SetMark>): Styled {
  const winners = new Map<Mark, SetMark>();
  for (const mark of marks) {
    const winner = winners.get(mark.mark);
    if (winner === undefined || compareIds(mark.id, winner.id) > 0) {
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
  // The styles are written in the order of MARKS, so equal styles give the same key.
  return { styles, key: JSON.stringify(styles) };
}

/**
 * The join point that shows the text of each joined block, by the key of the block. The join points
 * are taken in the order of their ids; one is left out if its block is already joined, or if the
 * block it belongs to is that block, or shows at a join point that belongs to that block, and so on
 * through the join points taken before it.
 */
function takeJoinPoints(joinPoints: readonly Element[]): Map<string, Element> {
  const shownAt = new Map<string, Element>();
  for (const point of joinPoints.toSorted((a, b) => compareIds(a.id, b.id))) {
    const joined = idKey(point.joins as BlockId);
    if (shownAt.has(joined)) {
      continue;
    }
    let owner = point.owner;
    if (owner === null) {
      // No text comes before it, so it would show the text nowhere.
      continue;
    }
    while (owner !== null && idKey(owner.id) !== joined) {
      owner = shownAt.get(idKey(owner.id))?.owner ?? null;
    }
    if (owner === null) {
      shownAt.set(joined, point);
    }
  }
  return shownAt;
}

/** The characters as runs with the same styles. */
function spans(characters: readonly { readonly character: string; readonly styled: Styled }[]): Span[] {
  const runs: { text: string; readonly styled: Styled }[] = [];
  for (const { character, styled } of characters) {
    const last = runs.at(-1);
    if (last?.styled.key === styled.key) {
      last.text += character;
    } else {
      runs.push({ text: character, styled });
    }
  }
  return runs.map(({ text, styled }) => ({ text, styles: styled.styles }));
}
