// The IR canonical hash: SHA-256 over canonical JSON (sorted keys, no whitespace) of the IR without `sha256`. Every
// producer seals through `sealIr`, so the hash is one rule. Portable: the model package's pure canonical JSON and SHA-256.

import { canonicalJson, sha256Hex } from '@moabualruz/rice-flow-model';
import type { BpmnIr } from './ir.js';

/** An IR before sealing: every field except `sha256`. */
export type UnsealedBpmnIr = Omit<BpmnIr, 'sha256'>;

/** The canonical hash of an IR; a `sha256` field on the input is ignored. Throws on non-JSON content. */
export function computeIrHash(ir: UnsealedBpmnIr | BpmnIr): string {
  const { sha256: _ignored, ...rest } = ir as BpmnIr;
  return sha256Hex(canonicalJson(rest));
}

/** Returns the IR with its canonical `sha256`. */
export function sealIr(ir: UnsealedBpmnIr): BpmnIr {
  const { sha256: _ignored, ...rest } = ir as BpmnIr;
  return { ...rest, sha256: computeIrHash(rest) };
}
