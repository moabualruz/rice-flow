// The job table: Camunda pull semantics over Temporal async completion (ADR 0001 section 6).
//
// - `insert` is idempotent on `jobKey` (the broker activity may retry) and refuses a different row under the same key.
// - `claim` long-polls up to `waitMs` for activatable jobs of a type: state not terminal, retries above zero, no live
//   lease (`deadline` null or past) and no pending retry back-off (`retryAt` null or past). Higher priority first, then
//   key order. Concurrent claims never return the same job (PostgreSQL: `FOR UPDATE SKIP LOCKED`). A claim sets `worker`
//   and `deadline = now + leaseMs`; an expired lease makes the job activatable again.
// - `resolve` applies an outcome. complete, fail and error need an open job (not terminal, retries above zero), leased
//   or not; a resolved job answers `not-found`, a job in an incident answers `invalid-state`. fail with retries 0 leaves
//   the job FAILED with no retries: the incident state the workflow raises. updateRetries reopens it.
// - Every terminal or incident outcome is kept as a pending outcome until the broker has handed it to Temporal
//   (`pendingOutcomes`, then `acknowledgeOutcome`), so a crash between the table write and the async completion call
//   never loses a completion.
import type { EntityRow } from './entities.js';
import type { Key } from './keys.js';

export type JsonObject = { readonly [name: string]: unknown };

export type JobState = 'CREATED' | 'COMPLETED' | 'FAILED' | 'RETRIES_UPDATED' | 'TIMED_OUT' | 'TIMEOUT_UPDATED' | 'PRIORITY_UPDATED' | 'CANCELED' | 'ERROR_THROWN' | 'MIGRATED';

export const TERMINAL_JOB_STATES: readonly JobState[] = ['COMPLETED', 'CANCELED', 'ERROR_THROWN'];

export type JobRow = EntityRow<'job'>;

export interface JobInsert {
  readonly jobKey: Key;
  readonly type: string;
  readonly processInstanceKey: Key;
  readonly elementInstanceKey: Key;
  readonly elementId: string;
  readonly processDefinitionId: string;
  readonly processDefinitionKey: Key;
  readonly processDefinitionVersion?: number;
  readonly rootProcessInstanceKey?: Key | null;
  readonly businessId?: string | null;
  readonly tenantId: string;
  readonly customHeaders: Readonly<Record<string, string>>;
  readonly variables: JsonObject;
  readonly retries: number;
  readonly priority?: number;
  readonly kind?: string;
  readonly listenerEventType?: string;
  /** Temporal async completion token (base64). */
  readonly taskToken?: string;
}

export type JobOutcome =
  | { readonly kind: 'complete'; readonly variables?: JsonObject; readonly result?: JsonObject }
  | { readonly kind: 'fail'; readonly retries: number; readonly errorMessage?: string; readonly retryBackOffMs?: number; readonly variables?: JsonObject }
  | { readonly kind: 'error'; readonly errorCode: string; readonly errorMessage?: string; readonly variables?: JsonObject }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'updateRetries'; readonly retries: number }
  | { readonly kind: 'updateTimeout'; readonly timeoutMs: number }
  | { readonly kind: 'updatePriority'; readonly priority: number };

/** An outcome the broker still has to hand to the workflow. */
export interface PendingOutcome {
  readonly jobKey: Key;
  readonly taskToken: string | null;
  readonly outcome: JobOutcome;
  readonly job: JobRow;
}

export interface ClaimOptions {
  readonly tenantIds?: readonly string[];
}

export interface JobTable {
  insert(job: JobInsert): Promise<JobRow>;
  claim(type: string, worker: string, max: number, leaseMs: number, waitMs: number, options?: ClaimOptions): Promise<JobRow[]>;
  resolve(jobKey: Key, outcome: JobOutcome): Promise<JobRow>;
  get(jobKey: Key): Promise<JobRow | undefined>;
  pendingOutcomes(limit: number): Promise<PendingOutcome[]>;
  acknowledgeOutcome(jobKey: Key): Promise<void>;
}

/** Outcomes the workflow must learn about (the rest only change the row). */
export function isReportedOutcome(outcome: JobOutcome, retriesAfter: number): boolean {
  return outcome.kind === 'complete' || outcome.kind === 'error' || (outcome.kind === 'fail' && retriesAfter === 0);
}
