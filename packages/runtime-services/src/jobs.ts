// Job broker (ADR 0001 section 6): Camunda pull semantics over Temporal async activity completion.
//
// - `rf.job` (the workflow's activity for a `job` binding) writes the job row with the activity's task token and returns
//   through async completion. A rescheduled job (retry after a failure, continue-as-new) reuses the same job key: the row
//   keeps its state and lease and only the task token is rebound.
// - Workers pull through `activate` (Camunda `POST /v2/jobs/activation`), long-polling the job table with leased claims.
// - complete, fail and error resolve the row; the store keeps each outcome the workflow must learn as a pending outcome,
//   and `pumpOutcomes` hands it to Temporal and then acknowledges it, so a crash between the two never loses one.
// - A job timeout expires the lease, so the job is activatable again; fail with retries 0 reports the failure and the
//   reducer raises a JOB_NO_RETRIES incident. updateRetries then makes it activatable again, and resolving the incident
//   reschedules the job, which rebinds the task token.
import type { JobRequest, Json, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { compareKeys, type JobOutcome, type JobRow, type PendingOutcome, type RiceFlowStore } from '@moabualruz/rice-flow-store';
import type { AsyncCompletion } from './ports.js';

/** Input of `rf.job`: the reducer's job request plus the instance context the workflow holds. */
export interface JobActivityInput {
  readonly processInstanceKey: string;
  readonly tenantId: string;
  readonly definitionKey: string;
  readonly processDefinitionVersion?: number;
  readonly rootProcessInstanceKey?: string | null;
  readonly businessId?: string | null;
  readonly job: JobRequest;
}

/** What `rf.job` resolves with: the shape the workflow turns into a jobCompleted, jobFailed or jobError event. */
export type JobActivityResult =
  | { readonly outcome: 'completed'; readonly variables: JsonObject }
  | { readonly outcome: 'failed'; readonly retries: number; readonly errorMessage?: string; readonly variables?: JsonObject }
  | { readonly outcome: 'error'; readonly errorCode: string; readonly errorMessage?: string; readonly variables?: JsonObject };

/** The Camunda activated job (`POST /v2/jobs/activation` response item), fields in documented order. */
export interface ActivatedJob {
  readonly type: string;
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
  readonly elementId: string;
  readonly customHeaders: Readonly<Record<string, string>>;
  readonly worker: string;
  readonly retries: number;
  readonly deadline: number;
  readonly variables: JsonObject;
  readonly tenantId: string;
  readonly jobKey: string;
  readonly processInstanceKey: string;
  readonly processDefinitionKey: string;
  readonly elementInstanceKey: string;
  readonly kind: string;
  readonly listenerEventType: string;
  readonly userTask: null;
  readonly tags: readonly string[];
  readonly rootProcessInstanceKey: string | null;
  readonly businessId: string | null;
  readonly priority: number;
  readonly jobLeaseToken: string | null;
}

export interface ActivationRequest {
  readonly type: string;
  readonly worker?: string;
  readonly timeout: number;
  readonly maxJobsToActivate: number;
  readonly fetchVariable?: readonly string[];
  readonly requestTimeout?: number;
  readonly tenantIds?: readonly string[];
  readonly withLease?: boolean | null;
  /** Aborts when the worker hung up: the wait ends, and a job already claimed for it is activatable again at once. */
  readonly signal?: AbortSignal;
}

/** Default long-poll time when a request gives none (Camunda's default request timeout is 10 s). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface JobBroker {
  /** The `rf.job` body: register the job under the activity's task token. The caller then completes asynchronously. */
  register(input: JobActivityInput, taskToken: string): Promise<JobRow>;
  activate(request: ActivationRequest): Promise<ActivatedJob[]>;
  complete(jobKey: string, body?: { readonly variables?: JsonObject | null; readonly jobLeaseToken?: string | null }): Promise<void>;
  fail(
    jobKey: string,
    body?: { readonly retries?: number; readonly errorMessage?: string; readonly retryBackOff?: number; readonly variables?: JsonObject; readonly jobLeaseToken?: string | null },
  ): Promise<void>;
  throwError(
    jobKey: string,
    body: { readonly errorCode: string; readonly errorMessage?: string | null; readonly variables?: JsonObject | null; readonly jobLeaseToken?: string | null },
  ): Promise<void>;
  /** Hand pending outcomes to Temporal and return the count. The limit sets the batch size. Failed handovers wait
   * for the next pass. Run after each resolve and periodically. */
  pumpOutcomes(limit?: number): Promise<number>;
  /** The same pass for a periodic round: it rejects with one error when a handover failed, so the caller can wait longer. */
  retryOutcomes(limit?: number): Promise<number>;
}

export function toActivityResult(outcome: JobOutcome): JobActivityResult {
  switch (outcome.kind) {
    case 'complete':
      return { outcome: 'completed', variables: (outcome.variables ?? {}) as JsonObject };
    case 'error':
      return {
        outcome: 'error',
        errorCode: outcome.errorCode,
        ...(outcome.errorMessage !== undefined ? { errorMessage: outcome.errorMessage } : {}),
        ...(outcome.variables !== undefined ? { variables: outcome.variables as JsonObject } : {}),
      };
    case 'fail':
      return {
        outcome: 'failed',
        retries: outcome.retries,
        ...(outcome.errorMessage !== undefined ? { errorMessage: outcome.errorMessage } : {}),
        ...(outcome.variables !== undefined ? { variables: outcome.variables as JsonObject } : {}),
      };
    default:
      throw new Error(`job outcome ${outcome.kind} is not reported to the workflow`);
  }
}

function pick(variables: Json, names: readonly string[] | undefined): JsonObject {
  const all = (variables !== null && typeof variables === 'object' && !Array.isArray(variables) ? variables : {}) as JsonObject;
  if (!names || names.length === 0) return all;
  return Object.fromEntries(names.filter((n) => Object.hasOwn(all, n)).map((n) => [n, all[n]]));
}

export function toActivatedJob(row: JobRow, fetchVariable?: readonly string[]): ActivatedJob {
  return {
    type: row.type,
    processDefinitionId: row.processDefinitionId ?? '',
    processDefinitionVersion: row.processDefinitionVersion ?? 0,
    elementId: row.elementId ?? '',
    customHeaders: (row.customHeaders ?? {}) as Record<string, string>,
    worker: row.worker,
    retries: row.retries,
    deadline: row.deadline ? Date.parse(row.deadline) : 0,
    variables: pick(row.variables as Json, fetchVariable),
    tenantId: row.tenantId,
    jobKey: row.jobKey,
    processInstanceKey: row.processInstanceKey,
    processDefinitionKey: row.processDefinitionKey ?? '',
    elementInstanceKey: row.elementInstanceKey,
    kind: row.kind,
    listenerEventType: row.listenerEventType,
    userTask: null,
    tags: [],
    rootProcessInstanceKey: row.rootProcessInstanceKey ?? null,
    businessId: row.businessId ?? null,
    priority: row.priority,
    jobLeaseToken: row.leaseToken ?? null,
  };
}

export interface JobBrokerOptions {
  readonly store: RiceFlowStore;
  readonly completion: AsyncCompletion;
  /** Called with each outcome a pump hands over (metrics, tests). */
  readonly onHandedOver?: (outcome: PendingOutcome) => void;
  /** Called once for each pass with failed hand-overs. The outcomes stay pending and the next pass retries them. */
  readonly onError?: (error: unknown) => void;
}

export function createJobBroker(options: JobBrokerOptions): JobBroker {
  const { store, completion } = options;
  let tail: Promise<unknown> = Promise.resolve();

  /** One pass: hand every deliverable outcome over. A failed hand-over leaves its outcome pending. */
  async function pumpOnce(limit: number): Promise<{ readonly handed: number; readonly failure?: Error }> {
    let handed = 0;
    let failed = 0;
    let firstError: unknown;
    let after: string | undefined;
    for (;;) {
      // The store accepts only a limit. Include the failed prefix and advance by numeric outcome id.
      const batch = (await store.jobs.pendingOutcomes(limit + failed)).filter((p) => after === undefined || compareKeys(p.outcomeId, after) > 0);
      if (batch.length === 0) {
        if (failed === 0) return { handed };
        return { handed, failure: new Error(`${failed} job outcome${failed === 1 ? '' : 's'} could not be handed to Temporal`, { cause: firstError }) };
      }
      for (const pending of batch) {
        after = pending.outcomeId;
        try {
          const result = await completion.complete(pending.taskToken, { ...toActivityResult(pending.outcome), outcomeId: pending.outcomeId } as unknown as Json);
          if (result === 'gone') {
            // The activity is gone (timed out, cancelled, or completed through another path): the outcome waits for the
            // job's next activity, which the workflow schedules again.
            await store.jobs.releaseToken(pending.jobKey, pending.taskToken);
            continue;
          }
          await store.jobs.acknowledgeOutcome(pending.outcomeId, pending.taskToken);
          options.onHandedOver?.(pending);
          handed++;
        } catch (error) {
          if (failed === 0) firstError = error;
          failed++;
        }
      }
    }
  }

  /** Pumps run one at a time; a caller joins the queue and gets the count of its own pass. A failure never blocks the queue. */
  const pass = (limit = 100) => {
    const run = tail.then(() => pumpOnce(limit));
    tail = run.catch(() => undefined);
    return run;
  };

  const pump = async (limit?: number): Promise<number> => {
    const { handed, failure } = await pass(limit);
    if (failure) options.onError?.(failure);
    return handed;
  };

  return {
    async register(input, taskToken) {
      const job = input.job;
      const row = await store.jobs.insert({
        jobKey: job.jobKey,
        type: job.type,
        processInstanceKey: input.processInstanceKey,
        elementInstanceKey: job.elementInstanceKey,
        elementId: job.elementId,
        processDefinitionId: job.bpmnProcessId,
        processDefinitionKey: input.definitionKey,
        ...(input.processDefinitionVersion !== undefined ? { processDefinitionVersion: input.processDefinitionVersion } : {}),
        rootProcessInstanceKey: input.rootProcessInstanceKey ?? null,
        businessId: input.businessId ?? null,
        tenantId: input.tenantId,
        customHeaders: job.headers,
        variables: job.variables,
        retries: job.retries,
        taskToken,
      });
      // A rescheduled job may hold outcomes that waited for this activity.
      void pump().catch(() => undefined);
      return row;
    },
    async activate(request) {
      const rows = await store.jobs.claim(
        request.type,
        request.worker ?? '',
        request.maxJobsToActivate,
        request.timeout,
        request.requestTimeout === undefined || request.requestTimeout === 0 ? DEFAULT_REQUEST_TIMEOUT_MS : Math.max(0, request.requestTimeout),
        { ...(request.tenantIds ? { tenantIds: request.tenantIds } : {}), withLease: request.withLease === true, ...(request.signal ? { signal: request.signal } : {}) },
      );
      if (request.signal?.aborted) {
        // Nobody receives these jobs. When giving one back fails, its activation still ends with its timeout.
        await Promise.allSettled(rows.map((row) => row.activationId && store.jobs.resolve(row.jobKey, { kind: 'release', activationId: row.activationId })));
        return [];
      }
      return rows.map((row) => toActivatedJob(row, request.fetchVariable));
    },
    async complete(jobKey, body = {}) {
      await store.jobs.resolve(jobKey, { kind: 'complete', variables: body.variables ?? {}, leaseToken: body.jobLeaseToken ?? null });
      void pump().catch(() => undefined);
    },
    async fail(jobKey, body = {}) {
      await store.jobs.resolve(jobKey, {
        kind: 'fail',
        retries: body.retries ?? 0,
        ...(body.errorMessage !== undefined ? { errorMessage: body.errorMessage } : {}),
        ...(body.retryBackOff !== undefined ? { retryBackOffMs: body.retryBackOff } : {}),
        ...(body.variables !== undefined ? { variables: body.variables } : {}),
        leaseToken: body.jobLeaseToken ?? null,
      });
      void pump().catch(() => undefined);
    },
    async throwError(jobKey, body) {
      await store.jobs.resolve(jobKey, {
        kind: 'error',
        errorCode: body.errorCode,
        ...(body.errorMessage ? { errorMessage: body.errorMessage } : {}),
        ...(body.variables ? { variables: body.variables } : {}),
        leaseToken: body.jobLeaseToken ?? null,
      });
      void pump().catch(() => undefined);
    },
    pumpOutcomes: (limit) => pump(limit),
    async retryOutcomes(limit) {
      const { handed, failure } = await pass(limit);
      if (failure) throw failure;
      return handed;
    },
  };
}
