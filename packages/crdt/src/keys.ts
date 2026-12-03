/**
 * The position keys of the blocks among their siblings, in the format of David Greenspan's
 * "Implementing Fractional Indexing" (see {@link PositionKey}). Written here and not taken from the
 * `fractional-indexing` library, because the package has no runtime dependency.
 *
 * @module
 */

import type { PositionKey } from './ids.ts';

/** The base-62 digits, in the order of their UTF-16 code units. */
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** The smallest key, before which no key can be made. */
export const SMALLEST_KEY = `A${'0'.repeat(26)}`;

/**
 * The length of the integer part of a key, its first letter included: 2 for "a", up to 27 for "z",
 * and 2 for "Z", up to 27 for "A"; `NaN` for a key that does not start with a letter.
 */
export function integerLength(key: PositionKey): number {
  const head = key.charCodeAt(0);
  if (head >= 0x61 && head <= 0x7a) {
    return head - 0x61 + 2;
  }
  return head >= 0x41 && head <= 0x5a ? 0x5a - head + 2 : Number.NaN;
}

/**
 * A key between `before` and `after`: after `before` when `after` is `null`, before `after` when
 * `before` is `null`, the first key of a parent with no children when both are. Both are keys that
 * the decoders accept, as every key of a tree is; another key gives a wrong result.
 *
 * @throws {Error} if `before` does not come before `after`, as between two equal keys.
 */
export function keyBetween(before: PositionKey | null, after: PositionKey | null): PositionKey {
  if (before !== null && after !== null && before >= after) {
    throw new Error(`${before} does not come before ${after}`);
  }
  if (before === null) {
    if (after === null) {
      return 'a0';
    }
    const integer = after.slice(0, integerLength(after));
    if (integer === SMALLEST_KEY) {
      return integer + midpoint('', after.slice(integer.length));
    }
    if (integer < after) {
      return integer;
    }
    // No key goes before the smallest one, so a key right after it takes a fraction.
    const below = decrement(integer);
    return below === SMALLEST_KEY ? below + midpoint('', null) : below;
  }
  const integer = before.slice(0, integerLength(before));
  const fraction = before.slice(integer.length);
  const next = increment(integer);
  if (after !== null && integer === after.slice(0, integerLength(after))) {
    return integer + midpoint(fraction, after.slice(integer.length));
  }
  return next !== null && (after === null || next < after) ? next : integer + midpoint(fraction, null);
}

/**
 * The key of a block that goes at `index` among siblings with the keys `keys`, in their order, and
 * the new keys of the siblings that must be moved first, by their index. Between two siblings with
 * different keys the block takes a key between them and no sibling moves. Between two siblings
 * with the same key no key goes, so the siblings with that key on the side of `index` that has
 * fewer of them, after it on a tie, move first to keys of their own, in their order, between that
 * key and the next one on that side, and the block takes a key between theirs and that key.
 *
 * @throws {Error} if `index` is not between 0 and the number of keys, or the keys around it are not in order.
 */
export function insertionKeys(
  keys: readonly PositionKey[],
  index: number,
): { readonly key: PositionKey; readonly moves: readonly { readonly index: number; readonly key: PositionKey }[] } {
  if (!Number.isInteger(index) || index < 0 || index > keys.length) {
    throw new Error(`${index} is not a place among ${keys.length} siblings`);
  }
  const before = keys[index - 1] ?? null;
  const after = keys[index] ?? null;
  if (before === null || after === null || before !== after) {
    return { key: keyBetween(before, after), moves: [] };
  }
  let first = index - 1;
  while (keys[first - 1] === before) {
    first--;
  }
  let last = index;
  while (keys[last + 1] === before) {
    last++;
  }
  /** `count` keys in order between `low` and `high`. */
  const between = (low: PositionKey | null, high: PositionKey | null, count: number): PositionKey[] => {
    const made: PositionKey[] = [];
    for (let n = 0; n < count; n++) {
      made.push(keyBetween(made.at(-1) ?? low, high));
    }
    return made;
  };
  if (last - index + 1 <= index - first) {
    // The block, then the siblings from `index` to `last`.
    const [key, ...moved] = between(before, keys[last + 1] ?? null, last - index + 2) as [PositionKey, ...PositionKey[]];
    return { key, moves: moved.map((key, n) => ({ index: index + n, key })) };
  }
  // The siblings from `first` to `index - 1`, then the block.
  const made = between(keys[first - 1] ?? null, before, index - first + 1);
  return { key: made.at(-1) as PositionKey, moves: made.slice(0, -1).map((key, n) => ({ index: first + n, key })) };
}

/** The digits of a fraction between the fractions `low` and `high`, or after `low` when `high` is `null`. */
function midpoint(low: string, high: string | null): string {
  if (high !== null) {
    // Keep the common prefix, reading the missing digits of `low` as 0.
    let n = 0;
    while ((low.charAt(n) || '0') === high.charAt(n)) {
      n++;
    }
    if (n > 0) {
      return high.slice(0, n) + midpoint(low.slice(n), high.slice(n));
    }
  }
  const first = low === '' ? 0 : DIGITS.indexOf(low.charAt(0));
  const last = high === null ? DIGITS.length : DIGITS.indexOf(high.charAt(0));
  if (last - first > 1) {
    return DIGITS.charAt(Math.round((first + last) / 2));
  }
  if (high !== null && high.length > 1) {
    return high.charAt(0);
  }
  return DIGITS.charAt(first) + midpoint(low.slice(1), null);
}

/** The next integer part, one digit longer past "z…" or one shorter past "Z…", or `null` after the greatest. */
function increment(integer: string): string | null {
  const head = integer.charAt(0);
  const digits = [...integer.slice(1)];
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = DIGITS.indexOf(digits[i] ?? '') + 1;
    if (digit < DIGITS.length) {
      digits[i] = DIGITS.charAt(digit);
      return head + digits.join('');
    }
    digits[i] = '0';
  }
  if (head === 'Z') {
    return 'a0';
  }
  if (head === 'z') {
    return null;
  }
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  return next + (next > 'a' ? [...digits, '0'] : digits.slice(1)).join('');
}

/** The integer part before `integer`, which is not the smallest one. */
function decrement(integer: string): string {
  const head = integer.charAt(0);
  const digits = [...integer.slice(1)];
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = DIGITS.indexOf(digits[i] ?? '') - 1;
    if (digit >= 0) {
      digits[i] = DIGITS.charAt(digit);
      return head + digits.join('');
    }
    digits[i] = 'z';
  }
  if (head === 'a') {
    return 'Zz';
  }
  const previous = String.fromCharCode(head.charCodeAt(0) - 1);
  return previous + (previous < 'Z' ? [...digits, 'z'] : digits.slice(1)).join('');
}
