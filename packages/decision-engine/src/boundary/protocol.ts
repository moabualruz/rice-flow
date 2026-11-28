// Messages between the evaluator pool and its workers. Plain structured-clone data only.

import type { RawInput, RawOutcome } from '../engines/floken.js';
import type { SanitizedFacts } from '../facts.js';
import type { BoundedRelease, DecisionResult, EvaluatorIdentity } from '../types.js';

export type EngineKind = 'owned' | 'floken-guarded' | 'floken-raw';
export const ENGINE_KINDS: ReadonlyArray<EngineKind> = Object.freeze(['owned', 'floken-guarded', 'floken-raw']);

export interface WorkerData {
  readonly engine: EngineKind;
  readonly identity: EvaluatorIdentity;
  readonly maxCachedReleases: number;
  /** Test-only resource probes; never set by production callers. */
  readonly testHooks: boolean;
}

export type WorkerRequest =
  | { readonly type: 'evaluate'; readonly id: number; readonly key: string; readonly release?: BoundedRelease; readonly decision: string; readonly facts: SanitizedFacts }
  | {
      readonly type: 'raw';
      readonly id: number;
      readonly xml: string;
      readonly decision: string;
      readonly inputs: ReadonlyArray<readonly [string, RawInput]> | { readonly facts: Record<string, unknown> };
    }
  | { readonly type: 'probe'; readonly id: number; readonly kind: 'spin' | 'heap' | 'stack' };

export type WorkerResponse =
  | { readonly type: 'ready'; readonly engine?: EngineKind; readonly timeZone: string; readonly heapLimitMiB: number }
  | { readonly type: 'result'; readonly id: number; readonly result: DecisionResult; readonly evaluationMs: number }
  | { readonly type: 'raw'; readonly id: number; readonly outcome: RawOutcome; readonly evaluationMs: number }
  | { readonly type: 'failure'; readonly id: number; readonly code: string; readonly message: string };
