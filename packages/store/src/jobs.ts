// The job table: Camunda pull semantics over Temporal async completion (ADR 0001 section 6).
//
// - `insert` is idempotent on `jobKey` (the broker activity may retry) and refuses a different job under the same key; a
//   re-insert of the same job rebinds the Temporal task token.
// - `claim` long-polls up to `waitMs` for activatable jobs of a type: state not terminal, retries above zero, no live
//   activation (`deadline` null or past) and no pending retry back-off (`retryAt` null or past). Higher priority first,
//   then key order. Concurrent claims never return the same job (PostgreSQL: `FOR UPDATE SKIP LOCKED`). A claim sets
//   `worker` and `deadline = now + leaseMs`. The store reads its clock once for the batch after selection.
//   Each claim has an internal activationId. Only that activation can be released on disconnect.
//   An expired activation makes the job activatable again.
// - A projected cancellation closes the job even if insert arrives later.
// - An update validates retries, timeout and priority together and writes once. A timeout requires a live activation.
// - Job leasing (Camunda 8.10, opt in): a claim `withLease` gives each activation a distinct opaque `leaseToken`. A
//   complete, fail or error carrying a token other than the current activation's is refused (`invalid-state`). A job
//   once activated with a lease is served only to leasing claims.
// - `resolve` applies an outcome. complete, fail and error need an open job (not terminal, retries above zero),
//   activated or not; a resolved job answers `not-found`, a job in an incident answers `invalid-state`. fail with
//   retries 0 leaves the job FAILED with no retries: the incident state the workflow raises; updateRetries reopens it.
//   fail variables are merged into the job variables before it becomes activatable again.
// - Every outcome the workflow must learn (complete, error, fail to zero retries, fail with variables) is kept as a
//   pending outcome with its own `outcomeId` until the broker has handed it to Temporal, so a crash between the table
//   write and the async completion call never loses one.
// - A task token is consumed by the one activity completion it carries. `pendingOutcomes` returns the oldest outcome of
//   each job whose row holds a live token, with that token; `acknowledgeOutcome(outcomeId, handedToken)` removes the
//   outcome and clears the row's token. A later outcome of the same job (a completion after a reported failure, or
//   after an incident's retries were raised) waits until the workflow schedules the job again and `insert` binds the
//   new activity's token. When Temporal no longer knows an activity, `releaseToken` clears the token and the outcome
//   keeps waiting for the next one, so no completion is ever dropped.
// - Priority is a signed 32-bit integer, default 0, higher first.
import type { EntityRow } from './entities.js';
import type { Key } from './keys.js';

export type JsonObject = { readonly [name: string]: unknown };

export type JobState = 'CREATED' | 'COMPLETED' | 'FAILED' | 'RETRIES_UPDATED' | 'TIMED_OUT' | 'TIMEOUT_UPDATED' | 'PRIORITY_UPDATED' | 'CANCELED' | 'ERROR_THROWN' | 'MIGRATED';

export const TERMINAL_JOB_STATES: readonly JobState[] = ['COMPLETED', 'CANCELED', 'ERROR_THROWN'];

export const MIN_PRIORITY = -2147483648;
export const MAX_PRIORITY = 2147483647;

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

/** The lease token of the activation a command was made under; absent or null means unfenced. */
interface Fenced {
  readonly leaseToken?: string | null;
}

export type JobOutcome =
  | (Fenced & { readonly kind: 'complete'; readonly variables?: JsonObject; readonly result?: JsonObject })
  | (Fenced & { readonly kind: 'fail'; readonly retries: number; readonly errorMessage?: string; readonly retryBackOffMs?: number; readonly variables?: JsonObject })
  | (Fenced & { readonly kind: 'error'; readonly errorCode: string; readonly errorMessage?: string; readonly variables?: JsonObject })
  | { readonly kind: 'cancel' }
  | { readonly kind: 'release'; readonly activationId: string }
  | { readonly kind: 'update'; readonly retries?: number; readonly timeout?: number; readonly priority?: number }
  | { readonly kind: 'updateRetries'; readonly retries: number }
  | { readonly kind: 'updateTimeout'; readonly timeoutMs: number }
  | { readonly kind: 'updatePriority'; readonly priority: number };

/** An outcome the broker still has to hand to the workflow. */
export interface PendingOutcome {
  readonly outcomeId: Key;
  readonly jobKey: Key;
  /** The live task token of the activity this outcome completes. */
  readonly taskToken: string;
  readonly outcome: JobOutcome;
  readonly job: JobRow;
}

export interface ClaimOptions {
  readonly tenantIds?: readonly string[];
  readonly withLease?: boolean;
  /** The caller is gone once this aborts: the wait ends and no job is claimed any more. */
  readonly signal?: AbortSignal;
}

export interface JobMigration {
  readonly jobKey: Key;
  readonly elementId: string;
  readonly elementInstanceKey?: Key;
  readonly processDefinitionKey: Key;
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
}

export interface JobTable {
  insert(job: JobInsert): Promise<JobRow>;
  claim(type: string, worker: string, max: number, leaseMs: number, waitMs: number, options?: ClaimOptions): Promise<JobRow[]>;
  resolve(jobKey: Key, outcome: JobOutcome): Promise<JobRow>;
  /** Apply a process instance migration to an open job row; undefined when missing or terminal. */
  migrate(update: JobMigration): Promise<JobRow | undefined>;
  get(jobKey: Key): Promise<JobRow | undefined>;
  /** The oldest outcome of each job holding a live task token, oldest first. */
  pendingOutcomes(limit: number): Promise<PendingOutcome[]>;
  /** The outcome reached Temporal with `handedToken`: remove it and consume that token. */
  acknowledgeOutcome(outcomeId: Key, handedToken: string): Promise<void>;
  /** Temporal no longer knows the activity of `token`: clear it so the job's outcomes wait for its next activity. */
  releaseToken(jobKey: Key, token: string): Promise<void>;
}

/** Outcomes the workflow must learn about (the rest only change the row). */
export function isReportedOutcome(outcome: JobOutcome, retriesAfter: number): boolean {
  if (outcome.kind === 'complete' || outcome.kind === 'error') return true;
  return outcome.kind === 'fail' && (retriesAfter === 0 || Object.keys(outcome.variables ?? {}).length > 0);
}
