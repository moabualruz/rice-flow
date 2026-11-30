// Keys are signed 64-bit integers carried as decimal strings (`^-?[0-9]+$`), as on the Camunda wire. They are never
// converted to a JavaScript number: comparison and arithmetic go through BigInt.
import { StoreError } from './errors.js';

export type Key = string;

/** A half-open range [start, end) of keys (bpmn-runtime owns the type). The first key of a block that starts a process
 * instance is that instance's key. */
export type { KeyBlock } from '@moabualruz/rice-flow-bpmn-runtime';

import type { KeyBlock } from '@moabualruz/rice-flow-bpmn-runtime';

const KEY = /^-?[0-9]+$/;
const MIN = -(2n ** 63n);
const MAX = 2n ** 63n - 1n;

/** The first key the allocator hands out: partition 1 in the Camunda key layout (partition id in bits 51 and up). */
export const FIRST_KEY = (1n << 51n) + 1n;

export function isKey(value: unknown): value is Key {
  if (typeof value !== 'string' || !KEY.test(value) || value.length > 20) return false;
  const n = BigInt(value);
  return n >= MIN && n <= MAX && String(n) === value;
}

export function assertKey(value: unknown, what: string): Key {
  if (!isKey(value)) throw new StoreError('invalid-record', `${what} must be a 64-bit decimal key string`);
  return value;
}

export function compareKeys(a: Key, b: Key): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function blockSize(block: KeyBlock): number {
  return Number(BigInt(block.end) - BigInt(block.start));
}

export function makeBlock(start: bigint, count: number): KeyBlock {
  return { start: String(start), end: String(start + BigInt(count)) };
}

export function keyAt(block: KeyBlock, index: number): Key {
  if (!Number.isInteger(index) || index < 0 || index >= blockSize(block)) throw new StoreError('invalid-argument', `key index ${index} is outside the block`);
  return String(BigInt(block.start) + BigInt(index));
}

export function blockKeys(block: KeyBlock): Key[] {
  return Array.from({ length: blockSize(block) }, (_, i) => keyAt(block, i));
}

export function assertKeyCount(count: number): void {
  if (!Number.isInteger(count) || count < 1 || count > 1_000_000) throw new StoreError('invalid-argument', 'key count must be an integer from 1 to 1000000');
}
