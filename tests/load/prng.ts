// Deterministic seeded PRNG, UUID generator and Editing shard hash for repeatable datasets and workloads.
import { createHash } from 'node:crypto';

export interface SeededRng {
  /** Uniform 32-bit unsigned integer in [0, 2^32 - 1]. */
  nextUint32(): number;
  /** Uniform floating-point number in [0, 1). */
  next(): number;
  /** Uniform integer in [min, maxExclusive). */
  int(min: number, maxExclusive: number): number;
  /** Picks one item uniformly from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Picks one value according to positive weights. */
  weighted<T>(entries: readonly { readonly value: T; readonly weight: number }[]): T;
  /** Deterministic lowercase RFC 4122 v4 UUID. */
  uuid(): string;
  /** Deterministic lowercase hex tag of `length` characters derived from this stream's seed. */
  tag(length?: number): string;
  /** Returns an independent deterministic sub-stream keyed by `label`, invariant to call order elsewhere. */
  fork(label: string): SeededRng;
}

function rotl(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/** Creates a deterministic xoshiro128** generator seeded by SHA-256 of `seed`. */
export function createRng(seed: string | number): SeededRng {
  const key = String(seed);
  const digest = createHash('sha256').update(key).digest();
  let s0 = digest.readUInt32BE(0);
  let s1 = digest.readUInt32BE(4);
  let s2 = digest.readUInt32BE(8);
  let s3 = digest.readUInt32BE(12);
  if ((s0 | s1 | s2 | s3) === 0) {
    s0 = 0x9e3779b9;
  }

  const nextUint32 = (): number => {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;
    s2 = (s2 ^ t) >>> 0;
    s3 = rotl(s3, 11);
    return result;
  };

  const next = (): number => nextUint32() / 0x100000000;

  const int = (min: number, maxExclusive: number): number => {
    if (!Number.isInteger(min) || !Number.isInteger(maxExclusive) || maxExclusive <= min) {
      throw new RangeError(`invalid integer range [${min}, ${maxExclusive})`);
    }
    return min + Math.floor(next() * (maxExclusive - min));
  };

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new RangeError('cannot pick from an empty array');
    }
    return items[int(0, items.length)]!;
  };

  const weighted = <T>(entries: readonly { readonly value: T; readonly weight: number }[]): T => {
    let total = 0;
    for (const entry of entries) {
      if (!(entry.weight > 0)) {
        throw new RangeError(`weight must be positive, got ${entry.weight}`);
      }
      total += entry.weight;
    }
    if (total === 0) {
      throw new RangeError('cannot pick from an empty weighted list');
    }
    let roll = next() * total;
    for (const entry of entries) {
      roll -= entry.weight;
      if (roll < 0) {
        return entry.value;
      }
    }
    return entries.at(-1)!.value;
  };

  const uuid = (): string => {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, nextUint32(), false);
    view.setUint32(4, nextUint32(), false);
    view.setUint32(8, nextUint32(), false);
    view.setUint32(12, nextUint32(), false);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Buffer.from(bytes).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };

  const tag = (length = 8): string => {
    if (!Number.isInteger(length) || length < 1 || length > 64) {
      throw new RangeError(`tag length must be between 1 and 64, got ${length}`);
    }
    return digest.toString('hex').slice(0, length);
  };

  const fork = (label: string): SeededRng => createRng(`${key}\0${label}`);

  return { nextUint32, next, int, pick, weighted, uuid, tag, fork };
}

/** The Editing instance ordinal that owns `pageId` among `instances`: 32-bit FNV-1a of the lower-case UUID modulo `instances`. */
export function editingShard(pageId: string, instances: number): number {
  if (!Number.isInteger(instances) || instances < 1) {
    throw new RangeError(`instances must be a positive integer, got ${instances}`);
  }
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(pageId.toLowerCase())) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash % instances;
}
