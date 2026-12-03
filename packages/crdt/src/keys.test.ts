import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { encodeOperation, insertionKeys, keyBetween, PROTOCOL_VERSION as version } from './index.ts';

describe('keyBetween', () => {
  test('makes the key between two keys, before the first one or after the last one', () => {
    const cases: [string | null, string | null, string][] = [
      [null, null, 'a0'],
      [null, 'a0', 'Zz'],
      [null, 'Zz', 'Zy'],
      [null, 'Y00', 'Xzzz'],
      [null, 'a0V', 'a0'],
      [null, 'b999', 'b99'],
      [null, 'b00', 'az'],
      [null, 'A000000000000000000000000001', 'A000000000000000000000000000V'],
      [null, 'A00000000000000000000000001', 'A00000000000000000000000000V'],
      ['a0', null, 'a1'],
      ['bzz', null, 'c000'],
      ['Xzzz', null, 'Y00'],
      ['Zz', null, 'a0'],
      ['zzzzzzzzzzzzzzzzzzzzzzzzzzy', null, 'zzzzzzzzzzzzzzzzzzzzzzzzzzz'],
      ['zzzzzzzzzzzzzzzzzzzzzzzzzzz', null, 'zzzzzzzzzzzzzzzzzzzzzzzzzzzV'],
      ['a0', 'a1', 'a0V'],
      ['a0V', 'a1', 'a0l'],
      ['a0', 'a0V', 'a0G'],
      ['a0', 'a0G', 'a08'],
      ['b125', 'b129', 'b127'],
      ['a0V', 'a0Wz', 'a0W'],
      ['a0', 'a1V', 'a1'],
      ['Zz', 'a0', 'ZzV'],
      ['Zz', 'a1', 'a0'],
    ];
    for (const [before, after, key] of cases) {
      assert.equal(keyBetween(before, after), key, `between ${before} and ${after}`);
    }
  });

  test('refuses two keys that are not in order, since no key goes between them', () => {
    assert.throws(() => keyBetween('a1', 'a0'));
    assert.throws(() => keyBetween('a0', 'a0'));
  });
});

describe('insertionKeys', () => {
  test('puts a block between two siblings with different keys without moving them', () => {
    assert.deepEqual(insertionKeys([], 0), { key: 'a0', moves: [] });
    assert.deepEqual(insertionKeys(['a0', 'a1'], 1), { key: 'a0V', moves: [] });
    assert.deepEqual(insertionKeys(['a0', 'a1', 'a1'], 3), { key: 'a2', moves: [] });
    assert.deepEqual(insertionKeys(['a1', 'a1'], 0), { key: 'a0', moves: [] });
  });

  test('between two siblings with the same key, first moves those with that key on the side that has fewer', () => {
    assert.deepEqual(insertionKeys(['a0', 'a1', 'a1', 'a1'], 3), { key: 'a2', moves: [{ index: 3, key: 'a3' }] });
    assert.deepEqual(insertionKeys(['a1', 'a1', 'a1', 'a2'], 1), { key: 'a0V', moves: [{ index: 0, key: 'a0' }] });
    assert.deepEqual(insertionKeys(['a1', 'a1'], 1), { key: 'a2', moves: [{ index: 1, key: 'a3' }] });
  });

  test('gives every sibling and the block a place in the order asked for', () => {
    const cases: string[][] = [
      ['a1', 'a1', 'a1', 'a1', 'a1'],
      ['Zz', 'a0', 'a0', 'a0', 'a0V', 'a0V', 'a1'],
      ['a0', 'a0', 'a0', 'a0', 'b00'],
    ];
    for (const keys of cases) {
      for (let index = 0; index <= keys.length; index++) {
        const { key, moves } = insertionKeys(keys, index);
        const moved = [...keys];
        for (const move of moves) {
          moved[move.index] = move.key;
        }
        const placed = moved.toSpliced(index, 0, key);
        // Siblings with the same key keep the order of their markers, so only the order of the keys matters.
        placed.forEach((current, n) => {
          const previous = placed[n - 1];
          assert.ok(previous === undefined || previous <= current, `${placed.join(' ')}, from ${keys.join(' ')} at ${index}`);
        });
        assert.notEqual(placed[index - 1], key);
        assert.notEqual(placed[index + 1], key);
      }
    }
  });

  test('makes keys the protocol accepts next to the smallest one', () => {
    const key = 'A00000000000000000000000001';
    const made = insertionKeys([key, key, key], 1);
    for (const place of [made.key, ...made.moves.map((move) => move.key)]) {
      assert.doesNotThrow(() => encodeOperation({ type: 'moveBlock', version, id: { replica: 1, counter: 9 }, block: { replica: 1, counter: 1 }, place: { parent: null, key: place } }));
    }
  });

  test('refuses a place outside the siblings', () => {
    assert.throws(() => insertionKeys(['a0'], 2));
    assert.throws(() => insertionKeys(['a0'], -1));
  });
});
