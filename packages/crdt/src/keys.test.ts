import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { keyBetween } from './index.ts';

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
