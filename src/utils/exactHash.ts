/**
 * @file exactHash.ts
 * @description Compact, zero-dependency 64-bit hashing utilities for exact-set
 * verification of Bloom filter hits (hybrid Bloom + exact hash confirmation).
 */

export const EXACT_HASH_BYTES = 8;

const FNV_PRIME_1 = 16777619;
const FNV_SEED_1 = 2166136261;
const FNV_PRIME_2 = 2246822507;
const FNV_SEED_2 = 3266489909;

function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Computes two independent 32-bit avalanche hashes for a canonicalized rule entry
 * (e.g. `"example.com"` or `"||example.com"`), producing a 64-bit fingerprint.
 * At 3.66M entries, random collision probability is ~2e-13.
 */
export function computeEntryHashPair(entry: string): [number, number] {
  const lower = entry.toLowerCase();
  let h1 = FNV_SEED_1;
  let h2 = FNV_SEED_2;

  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, FNV_PRIME_1);
    h2 ^= Math.imul(code, 0x9e3779b1) >>> 0;
    h2 = Math.imul(h2 ^ (h2 >>> 13), FNV_PRIME_2);
  }

  return [fmix32(h1), fmix32(h2 ^ lower.length)];
}

/**
 * Computes an 8-byte big-endian hash buffer for a canonicalized rule entry.
 */
export function computeEntryHash64(entry: string): Uint8Array {
  const [h1, h2] = computeEntryHashPair(entry);
  const out = new Uint8Array(EXACT_HASH_BYTES);
  const view = new DataView(out.buffer);
  view.setUint32(0, h1, false);
  view.setUint32(4, h2, false);
  return out;
}

/**
 * Compact, growable flat collector storing 8-byte entry hashes contiguously
 * to avoid allocating millions of individual Uint8Array instances during sync.
 */
export class ExactHashCollector {
  private buffer: Uint8Array;
  private view: DataView;
  private count = 0;

  constructor(initialCapacity = 8192) {
    const cap = Math.max(16, initialCapacity);
    this.buffer = new Uint8Array(cap * EXACT_HASH_BYTES);
    this.view = new DataView(this.buffer.buffer);
  }

  /**
   * Appends the 64-bit hash of a rule entry (`"domain"` or `"||domain"`).
   */
  add(entry: string): void {
    const neededBytes = (this.count + 1) * EXACT_HASH_BYTES;
    if (neededBytes > this.buffer.byteLength) {
      const nextBuffer = new Uint8Array(this.buffer.byteLength * 2);
      nextBuffer.set(this.buffer);
      this.buffer = nextBuffer;
      this.view = new DataView(this.buffer.buffer);
    }
    const [h1, h2] = computeEntryHashPair(entry);
    const offset = this.count * EXACT_HASH_BYTES;
    this.view.setUint32(offset, h1, false);
    this.view.setUint32(offset + 4, h2, false);
    this.count++;
  }

  /**
   * Returns the number of collected hash entries.
   */
  get size(): number {
    return this.count;
  }

  /**
   * Resets the collector without releasing its backing array.
   */
  reset(): void {
    this.count = 0;
  }

  /**
   * Returns a tight view containing exactly `size * 8` bytes of collected hashes.
   */
  toUint8Array(): Uint8Array {
    return this.buffer.subarray(0, this.count * EXACT_HASH_BYTES);
  }
}
