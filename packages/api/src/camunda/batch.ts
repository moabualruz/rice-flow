// Camunda 8.10 batch operation execution and tracking: searches matching store rows in caller tenant scope, runs the
// per-item command or store deletion, and records batchOperation + batchOperationItem status/counts/errors.
import type { MigrationPlan, ModificationPlan } from '@moabualruz/rice-flow-bpmn-runtime';
import { keyAt, MAX_LIMIT, type ProjectionStore, type RowWrite } from '@moabualruz/rice-flow-store';
import { type BatchActor, type BatchOperationRequest, type BatchOperationType, CamundaRejection, type TenantScope } from './runtime.js';

export interface BatchExecutionDeps {
  readonly projections: ProjectionStore;
  readonly now: () => Date;
  readonly cancelProcessInstance: (processInstanceKey: string, scope: TenantScope) => Promise<void>;
  readonly deleteProcessInstance: (processInstanceKey: string, scope: TenantScope) => Promise<void>;
  readonly migrateProcessInstance: (
    processInstanceKey: string,
    request: { readonly targetProcessDefinitionKey: string; readonly mappingInstructions: MigrationPlan['mappings'] },
    scope: TenantScope,
  ) => Promise<void>;
  readonly modifyProcessInstance: (processInstanceKey: string, plan: ModificationPlan, scope: TenantScope) => Promise<void>;
  readonly resolveProcessInstanceIncidents: (processInstanceKey: string, scope: TenantScope) => Promise<void>;
  readonly resumeProcessInstance: (processInstanceKey: string, scope: TenantScope) => Promise<void>;
  readonly suspendProcessInstance: (processInstanceKey: string, scope: TenantScope) => Promise<void>;
  readonly updateJob: (jobKey: string, changeset: { readonly retries?: number; readonly timeout?: number; readonly priority?: number }, scope: TenantScope) => Promise<void>;
}

type SearchEntity = 'processInstance' | 'decisionInstance' | 'job';

interface BatchPlan {
  readonly entity: SearchEntity;
  readonly filter: Readonly<Record<string, unknown>>;
  readonly keyOf: (row: Readonly<Record<string, unknown>>) => string;
  readonly processKeysOf: (row: Readonly<Record<string, unknown>>) => { readonly processInstanceKey: string | null; readonly rootProcessInstanceKey: string | null };
  readonly execute: (itemKey: string) => Promise<void>;
}

const withDefaultState = (filter: Readonly<Record<string, unknown>>, fallback: unknown): Readonly<Record<string, unknown>> =>
  filter.state === undefined ? { ...filter, state: fallback } : filter;

const processKeys = (row: Readonly<Record<string, unknown>>) => ({
  processInstanceKey: String(row.processInstanceKey),
  rootProcessInstanceKey: typeof row.rootProcessInstanceKey === 'string' ? row.rootProcessInstanceKey : null,
});

function planBatch(deps: BatchExecutionDeps, request: BatchOperationRequest, scope: TenantScope): BatchPlan {
  switch (request.type) {
    case 'CANCEL_PROCESS_INSTANCE':
      return {
        entity: 'processInstance',
        filter: withDefaultState(request.filter, { $in: ['ACTIVE', 'SUSPENDED'] }),
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.cancelProcessInstance(key, scope),
      };
    case 'DELETE_PROCESS_INSTANCE':
      return {
        entity: 'processInstance',
        filter: request.filter,
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.deleteProcessInstance(key, scope),
      };
    case 'MIGRATE_PROCESS_INSTANCE':
      return {
        entity: 'processInstance',
        filter: withDefaultState(request.filter, 'ACTIVE'),
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.migrateProcessInstance(key, request.migrationPlan, scope),
      };
    case 'MODIFY_PROCESS_INSTANCE': {
      const plan: ModificationPlan = {
        move: request.moveInstructions.map((m) => ({ source: { elementId: m.sourceElementId }, targetElementId: m.targetElementId })),
      };
      return {
        entity: 'processInstance',
        filter: withDefaultState(request.filter, 'ACTIVE'),
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.modifyProcessInstance(key, plan, scope),
      };
    }
    case 'RESOLVE_INCIDENT':
      return {
        entity: 'processInstance',
        filter: request.filter,
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.resolveProcessInstanceIncidents(key, scope),
      };
    case 'RESUME_PROCESS_INSTANCE':
      return {
        entity: 'processInstance',
        filter: withDefaultState(request.filter, 'SUSPENDED'),
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.resumeProcessInstance(key, scope),
      };
    case 'SUSPEND_PROCESS_INSTANCE':
      return {
        entity: 'processInstance',
        filter: withDefaultState(request.filter, 'ACTIVE'),
        keyOf: (row) => String(row.processInstanceKey),
        processKeysOf: processKeys,
        execute: (key) => deps.suspendProcessInstance(key, scope),
      };
    case 'DELETE_DECISION_INSTANCE':
      return {
        entity: 'decisionInstance',
        filter: request.filter,
        keyOf: (row) => String(row.decisionEvaluationInstanceKey),
        processKeysOf: () => ({ processInstanceKey: null, rootProcessInstanceKey: null }),
        execute: (key) => deps.projections.write([{ entity: 'decisionInstance', key, delete: true }]),
      };
    case 'UPDATE_JOB':
      return {
        entity: 'job',
        filter: request.filter,
        keyOf: (row) => String(row.jobKey),
        processKeysOf: (row) => ({
          processInstanceKey: typeof row.processInstanceKey === 'string' ? row.processInstanceKey : null,
          rootProcessInstanceKey: typeof row.rootProcessInstanceKey === 'string' ? row.rootProcessInstanceKey : null,
        }),
        execute: (key) => deps.updateJob(key, request.changeset, scope),
      };
  }
}

async function collectMatches(
  projections: ProjectionStore,
  entity: SearchEntity,
  filter: Readonly<Record<string, unknown>>,
  scope: TenantScope,
): Promise<readonly Record<string, unknown>[]> {
  const compileOptions = scope ? { tenantIds: scope } : {};
  const matches: Record<string, unknown>[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await projections.search(entity, { filter, page: after ? { after, limit: MAX_LIMIT } : { limit: MAX_LIMIT } }, compileOptions);
    matches.push(...page.items);
    if (page.items.length < MAX_LIMIT || !page.page.endCursor) break;
    after = page.page.endCursor;
  }
  return matches;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof CamundaRejection) return error.reason;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Creates, runs, and persists a Camunda 8.10 batch operation across matched store items. */
export async function runBatchOperation(
  deps: BatchExecutionDeps,
  request: BatchOperationRequest,
  scope: TenantScope,
  actor?: BatchActor,
): Promise<{ readonly batchOperationKey: string; readonly batchOperationType: BatchOperationType }> {
  const plan = planBatch(deps, request, scope);
  const matches = await collectMatches(deps.projections, plan.entity, plan.filter, scope);
  const keyBlock = await deps.projections.allocateKeys(1 + matches.length);
  const batchOperationKey = keyAt(keyBlock, 0);
  const tenantId = scope?.length === 1 ? scope[0] : typeof matches[0]?.tenantId === 'string' ? matches[0].tenantId : null;
  const actorType = actor?.actorType ?? null;
  const actorId = actor?.actorId ?? null;

  const makeBatchRow = (
    state: string,
    startDate: string | null,
    endDate: string | null,
    operationsTotalCount: number,
    operationsCompletedCount: number,
    operationsFailedCount: number,
    errors: readonly { readonly partitionId: number; readonly type: string; readonly message: string }[] = [],
  ): RowWrite => ({
    entity: 'batchOperation',
    row: {
      batchOperationKey,
      state,
      batchOperationType: request.type,
      startDate,
      endDate,
      actorType,
      actorId,
      operationsTotalCount,
      operationsFailedCount,
      operationsCompletedCount,
      errors,
      tenantId,
    },
  });

  const makeItemRow = (
    index: number,
    row: Readonly<Record<string, unknown>>,
    state: 'ACTIVE' | 'COMPLETED' | 'FAILED',
    processedDate: string | null,
    errorMessage: string | null,
  ): RowWrite => {
    const keys = plan.processKeysOf(row);
    return {
      entity: 'batchOperationItem',
      row: {
        batchOperationItemKey: keyAt(keyBlock, index + 1),
        operationType: request.type,
        batchOperationKey,
        itemKey: plan.keyOf(row),
        processInstanceKey: keys.processInstanceKey,
        rootProcessInstanceKey: keys.rootProcessInstanceKey,
        state,
        processedDate,
        errorMessage,
        tenantId: typeof row.tenantId === 'string' ? row.tenantId : tenantId,
      },
    };
  };

  await deps.projections.write([makeBatchRow('CREATED', null, null, matches.length, 0, 0)]);

  const startDate = deps.now().toISOString();
  await deps.projections.write([makeBatchRow('ACTIVE', startDate, null, matches.length, 0, 0), ...matches.map((row, index) => makeItemRow(index, row, 'ACTIVE', null, null))]);

  let completed = 0;
  let failed = 0;
  const finalItems: RowWrite[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const row = matches[i];
    const itemKey = plan.keyOf(row);
    try {
      await plan.execute(itemKey);
      completed += 1;
      finalItems.push(makeItemRow(i, row, 'COMPLETED', deps.now().toISOString(), null));
    } catch (error) {
      failed += 1;
      finalItems.push(makeItemRow(i, row, 'FAILED', deps.now().toISOString(), errorMessageOf(error)));
    }
  }

  const endDate = deps.now().toISOString();
  const finalState = matches.length === 0 || failed === 0 ? 'COMPLETED' : completed === 0 ? 'FAILED' : 'PARTIALLY_COMPLETED';
  await deps.projections.write([makeBatchRow(finalState, startDate, endDate, matches.length, completed, failed), ...finalItems]);

  return { batchOperationKey, batchOperationType: request.type };
}
