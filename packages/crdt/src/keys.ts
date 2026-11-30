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
    return integer < after ? integer : decrement(integer);
  }
  const integer = before.slice(0, integerLength(before));
  const fraction = before.slice(integer.length);
  const next = increment(integer);
  if (after !== null && integer === after.slice(0, integerLength(after))) {
    return integer + midpoint(fraction, after.slice(integer.length));
  }
  return next !== null && (after === null || next < after) ? next : integer + midpoint(fraction, null);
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
