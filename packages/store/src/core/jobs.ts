// Job row construction and transitions shared by every primary store. Pure: the caller loads the row under its lock,
// applies the transition and writes the result.
import { StoreError } from '../errors.js';
import { isReportedOutcome, type JobInsert, type JobMigration, type JobOutcome, type JobRow, type JobState, MAX_PRIORITY, MIN_PRIORITY, TERMINAL_JOB_STATES } from '../jobs.js';
import { assertKey } from '../keys.js';
import { validateRow } from '../rows.js';

export const iso = (millis: number): string => new Date(millis).toISOString();

const IDENTITY: readonly (keyof JobInsert)[] = ['type', 'processInstanceKey', 'elementInstanceKey', 'elementId', 'tenantId'];

export function newJobRow(input: JobInsert, now: number): JobRow {
  if (input === null || typeof input !== 'object') throw new StoreError('invalid-record', 'a job must be an object');
  assertKey(input.jobKey, 'jobKey');
  if (typeof input.type !== 'string' || input.type.length === 0) throw new StoreError('invalid-record', 'job type is required');
  if (!Number.isSafeInteger(input.retries) || input.retries < 1) throw new StoreError('invalid-record', 'job retries must be a positive integer');
  if (input.priority !== undefined && !isPriority(input.priority)) throw new StoreError('invalid-record', 'job priority must be a signed 32-bit integer');
  const row = {
    customHeaders: input.customHeaders ?? {},
    deadline: null,
    deniedReason: null,
    elementId: input.elementId,
    elementInstanceKey: input.elementInstanceKey,
    endTime: null,
    errorCode: null,
    errorMessage: null,
    hasFailedWithRetriesLeft: false,
    isDenied: null,
    jobKey: input.jobKey,
    kind: input.kind ?? 'BPMN_ELEMENT',
    listenerEventType: input.listenerEventType ?? 'UNSPECIFIED',
    processDefinitionId: input.processDefinitionId,
    processDefinitionKey: input.processDefinitionKey,
    processInstanceKey: input.processInstanceKey,
    rootProcessInstanceKey: input.rootProcessInstanceKey ?? null,
    businessId: input.businessId ?? null,
    retries: input.retries,
    state: 'CREATED',
    tenantId: input.tenantId,
    type: input.type,
    worker: '',
    creationTime: iso(now),
    lastUpdateTime: iso(now),
    priority: input.priority ?? 0,
    processDefinitionVersion: input.processDefinitionVersion ?? null,
    variables: input.variables ?? {},
    taskToken: input.taskToken ?? null,
    retryAt: null,
    leaseToken: null,
    leased: false,
  };
  return validateRow('job', row);
}

/** Re-insert of an existing key: the same job (a retried broker activity) refreshes its task token; anything else conflicts. */
export function reinsertJob(existing: JobRow, input: JobInsert, now: number): JobRow {
  const e = existing as unknown as Record<string, unknown>;
  for (const field of IDENTITY)
    if (e[field] !== (input as unknown as Record<string, unknown>)[field]) throw new StoreError('conflict', `job ${input.jobKey} exists with a different ${field}`);
  if (existing.state === 'CANCELED' || input.taskToken === undefined || input.taskToken === existing.taskToken) return existing;
  return { ...existing, taskToken: input.taskToken, lastUpdateTime: iso(now) };
}

export function checkJobMigration(update: JobMigration): void {
  if (update === null || typeof update !== 'object') throw new StoreError('invalid-argument', 'job migration must be an object');
  assertKey(update.jobKey, 'jobKey');
  if (typeof update.elementId !== 'string' || update.elementId.length === 0) throw new StoreError('invalid-argument', 'elementId is required');
  if (update.elementInstanceKey !== undefined) assertKey(update.elementInstanceKey, 'elementInstanceKey');
  assertKey(update.processDefinitionKey, 'processDefinitionKey');
  if (typeof update.processDefinitionId !== 'string' || update.processDefinitionId.length === 0) throw new StoreError('invalid-argument', 'processDefinitionId is required');
  if (!Number.isSafeInteger(update.processDefinitionVersion) || update.processDefinitionVersion < 1)
    throw new StoreError('invalid-argument', 'processDefinitionVersion must be a positive integer');
}

export function migrateJob(row: JobRow | undefined, update: JobMigration, now: number): JobRow | undefined {
  if (!row || isTerminal(row)) return undefined;
  return validateRow('job', {
    ...row,
    elementId: update.elementId,
    elementInstanceKey: update.elementInstanceKey ?? row.elementInstanceKey,
    processDefinitionKey: update.processDefinitionKey,
    processDefinitionId: update.processDefinitionId,
    processDefinitionVersion: update.processDefinitionVersion,
    lastUpdateTime: iso(now),
  });
}

export function isTerminal(row: JobRow): boolean {
  return TERMINAL_JOB_STATES.includes(row.state as JobState);
}

export function isPriority(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= MIN_PRIORITY && (value as number) <= MAX_PRIORITY;
}

/** Claimable now; a job activated with a lease is served only to leasing claims. */
export function isClaimable(row: JobRow, now: number, withLease = false): boolean {
  if (isTerminal(row) || row.retries <= 0) return false;
  if (row.leased && !withLease) return false;
  if (row.deadline !== null && Date.parse(row.deadline) > now) return false;
  if (row.retryAt && Date.parse(row.retryAt) > now) return false;
  return true;
}

export function cancelJob(row: JobRow, now: number): JobRow {
  return isTerminal(row) ? row : transitionJob(row, { kind: 'cancel' }, now).row;
}

/** Activate a job; `leaseToken` is a fresh opaque token for a leasing claim, null otherwise. */
export function claimJob(row: JobRow, worker: string, leaseMs: number, now: number, activationId: string, withLease: boolean): JobRow {
  const leaseToken = withLease ? activationId : null;
  return { ...row, activationId, worker, deadline: iso(now + leaseMs), retryAt: null, lastUpdateTime: iso(now), leaseToken, leased: row.leased === true || leaseToken !== null };
}

export function checkClaimArgs(type: string, worker: string, max: number, leaseMs: number, waitMs: number): void {
  if (typeof type !== 'string' || type.length === 0) throw new StoreError('invalid-argument', 'job type is required');
  if (typeof worker !== 'string') throw new StoreError('invalid-argument', 'worker must be a string');
  if (!Number.isSafeInteger(max) || max < 1) throw new StoreError('invalid-argument', 'max must be a positive integer');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new StoreError('invalid-argument', 'leaseMs must be a positive integer');
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new StoreError('invalid-argument', 'waitMs must be a non-negative integer');
}

export interface Transition {
  readonly row: JobRow;
  /** True when the outcome must reach the workflow (stored as pending until acknowledged). */
  readonly report: boolean;
}

export function transitionJob(row: JobRow | undefined, outcome: JobOutcome, now: number): Transition {
  if (!row || isTerminal(row)) throw new StoreError('not-found', 'job not found or no longer open');
  const t = iso(now);
  const leased = row.deadline !== null && Date.parse(row.deadline) > now;
  const needOpen = (token: string | null | undefined) => {
    if (row.retries <= 0) throw new StoreError('invalid-state', `job ${row.jobKey} is in an incident (no retries left)`);
    if (token !== undefined && token !== null && token !== row.leaseToken) throw new StoreError('invalid-state', `job ${row.jobKey} was activated again; the lease token is stale`);
  };
  const ended = { retryAt: null, leaseToken: null };
  const base = { ...row, lastUpdateTime: t };
  switch (outcome?.kind) {
    case 'complete':
      needOpen(outcome.leaseToken);
      return { row: { ...base, ...ended, state: 'COMPLETED', endTime: t, hasFailedWithRetriesLeft: false }, report: true };
    case 'error':
      needOpen(outcome.leaseToken);
      if (typeof outcome.errorCode !== 'string' || outcome.errorCode.length === 0) throw new StoreError('invalid-argument', 'errorCode is required');
      return {
        row: {
          ...base,
          state: 'ERROR_THROWN',
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage ?? null,
          endTime: t,
          ...ended,
          hasFailedWithRetriesLeft: false,
        },
        report: true,
      };
    case 'fail': {
      needOpen(outcome.leaseToken);
      if (outcome.variables !== undefined && (outcome.variables === null || typeof outcome.variables !== 'object' || Array.isArray(outcome.variables)))
        throw new StoreError('invalid-argument', 'variables must be an object');
      if (!Number.isSafeInteger(outcome.retries) || outcome.retries < 0) throw new StoreError('invalid-argument', 'retries must be a non-negative integer');
      const backOff = outcome.retryBackOffMs ?? 0;
      if (!Number.isSafeInteger(backOff) || backOff < 0) throw new StoreError('invalid-argument', 'retryBackOffMs must be a non-negative integer');
      return {
        row: {
          ...base,
          state: 'FAILED',
          retries: outcome.retries,
          errorMessage: outcome.errorMessage ?? null,
          worker: '',
          deadline: null,
          leaseToken: null,
          variables: { ...(row.variables as object), ...(outcome.variables ?? {}) },
          retryAt: outcome.retries > 0 && backOff > 0 ? iso(now + backOff) : null,
          hasFailedWithRetriesLeft: outcome.retries > 0,
        },
        report: isReportedOutcome(outcome, outcome.retries),
      };
    }
    case 'cancel':
      return { row: { ...base, ...ended, state: 'CANCELED', taskToken: null, endTime: t, hasFailedWithRetriesLeft: false }, report: false };
    case 'release':
      if (!leased || !row.activationId || row.activationId !== outcome.activationId) throw new StoreError('invalid-state', 'activation is no longer current');
      return { row: { ...base, worker: '', deadline: null, activationId: null, leaseToken: null }, report: false };
    case 'update': {
      const { retries, timeout, priority } = outcome;
      if (retries === undefined && timeout === undefined && priority === undefined) throw new StoreError('invalid-argument', 'empty job update');
      let updated = row;
      if (retries !== undefined) updated = transitionJob(updated, { kind: 'updateRetries', retries }, now).row;
      if (timeout !== undefined) updated = transitionJob(updated, { kind: 'updateTimeout', timeoutMs: timeout }, now).row;
      if (priority !== undefined) updated = transitionJob(updated, { kind: 'updatePriority', priority }, now).row;
      return { row: updated, report: false };
    }
    case 'updateRetries':
      if (!Number.isSafeInteger(outcome.retries) || outcome.retries < 1) throw new StoreError('invalid-argument', 'retries must be a positive integer');
      return { row: { ...base, state: 'RETRIES_UPDATED', retries: outcome.retries, hasFailedWithRetriesLeft: row.state === 'FAILED' && outcome.retries > 0 }, report: false };
    case 'updateTimeout':
      if (!Number.isSafeInteger(outcome.timeoutMs) || outcome.timeoutMs < 1) throw new StoreError('invalid-argument', 'timeoutMs must be a positive integer');
      if (!leased) throw new StoreError('invalid-state', `job ${row.jobKey} is not activated`);
      return { row: { ...base, state: 'TIMEOUT_UPDATED', deadline: iso(now + outcome.timeoutMs) }, report: false };
    case 'updatePriority':
      if (!isPriority(outcome.priority)) throw new StoreError('invalid-argument', 'priority must be a signed 32-bit integer');
      return { row: { ...base, state: 'PRIORITY_UPDATED', priority: outcome.priority }, report: false };
    default:
      throw new StoreError('invalid-argument', 'unknown job outcome');
  }
}

export type JobEventKind = 'CREATED' | 'COMPLETED' | 'FAILED' | 'ERROR_THROWN';

/** The statistics event of a job transition (none for updates and cancellations). */
export function jobEvent(
  kind: JobEventKind,
  eventKey: string,
  job: JobRow,
  worker: string,
  now: number,
  error?: { readonly code?: string | null; readonly message?: string | null },
) {
  return {
    eventKey,
    jobKey: job.jobKey,
    jobType: job.type,
    worker,
    kind,
    at: iso(now),
    // Group and filter failures by the same strings used in job error cursors.
    errorCode: error ? (error.code ?? '') : null,
    errorMessage: error ? (error.message ?? '') : null,
    tenantId: job.tenantId,
  };
}

export function eventKindOf(outcome: JobOutcome): JobEventKind | undefined {
  return outcome.kind === 'complete' ? 'COMPLETED' : outcome.kind === 'fail' ? 'FAILED' : outcome.kind === 'error' ? 'ERROR_THROWN' : undefined;
}
