// The CamundaRuntime port over the runtime services (plan U12) and the process instance workflow (U11, C8): deployments,
// instance starts and cancellation, suspension, business ids, user tasks, jobs, messages, signals, variables, incidents,
// decisions, clock pinning and definition XML. Reads that decide a rejection (does the instance exist, is it active) go to
// the projection store, which the workflow keeps current; commands go to Temporal (updates and signals) or services.

import { randomUUID } from 'node:crypto';
import { adHocProblems, type MigrationPlan, migrationProblems, modificationProblems } from '@moabualruz/rice-flow-bpmn-runtime';
import {
  activateElements as activateElementsDef,
  assignBusinessId as assignBusinessIdDef,
  assignUserTask as assignUserTaskDef,
  type BpmnIr,
  cancel as cancelDef,
  completeUserTask as completeUserTaskDef,
  migrate as migrateDef,
  modify as modifyDef,
  processInstanceWorkflowId,
  resolveIncident as resolveIncidentDef,
  resume as resumeDef,
  setClock as setClockDef,
  setVariables as setVariablesDef,
  stateQuery,
  suspend as suspendDef,
  type JsonObject as TemporalJsonObject,
  unassignUserTask as unassignUserTaskDef,
  updateUserTask as updateUserTaskDef,
  type WorkflowClock,
} from '@moabualruz/rice-flow-bpmn-temporal';
import {
  createConditionalEvaluationService,
  DeploymentError,
  DuplicateMessageError,
  type EngineOptions,
  type EvaluateConditionalsResponse,
  NotCorrelatedError,
  type ProcessInstanceGateway,
} from '@moabualruz/rice-flow-runtime-services';
import { isStoreError, type RiceFlowStore, type SharedClock } from '@moabualruz/rice-flow-store';
import { type Client, WorkflowNotFoundError } from '@temporalio/client';
import { GatewayError, GrpcCode, internal } from '../errors.js';
import { decodeRequestText } from '../http.js';
import { runBatchOperation } from './batch.js';
import { collectMatches } from './collect-matches.js';
import { CamundaRejection, type CamundaRuntime, reasons, type TenantScope } from './runtime.js';

type JsonObject = { [key: string]: unknown };
type Row = Readonly<Record<string, unknown>>;

/** The services the adapter drives: the `createRuntimeServices` result (U12). */
export interface RuntimeServicesHandle {
  readonly deployments: {
    deploy(request: {
      readonly resources: readonly { readonly name: string; readonly content: string }[];
      readonly tenantId?: string;
      readonly options?: EngineOptions;
    }): Promise<unknown>;
  };
  readonly router: {
    publish(request: JsonObject): Promise<{ readonly tenantId: string; readonly messageKey: string }>;
    correlate(request: JsonObject): Promise<{ readonly tenantId: string; readonly messageKey: string; readonly processInstanceKey: string }>;
    broadcastSignal(request: JsonObject): Promise<{ readonly tenantId: string; readonly signalKey: string }>;
  };
  readonly jobs: {
    activate(request: JsonObject): Promise<unknown[]>;
    complete(jobKey: string, body?: JsonObject): Promise<void>;
    fail(jobKey: string, body?: JsonObject): Promise<void>;
    throwError(jobKey: string, body: JsonObject): Promise<void>;
    pumpOutcomes(limit?: number): Promise<number>;
  };
  readonly decide: (input: JsonObject) => Promise<{ readonly decisionEvaluationKey: string; readonly output: unknown; readonly failure?: string }>;
  readonly resources?: {
    deleteResource(resourceKey: string, options?: { readonly deleteHistory?: boolean }): Promise<{ readonly resourceKey: string; readonly batchOperation: null }>;
  };
  readonly conditionals?: {
    evaluate(request: {
      readonly variables: Record<string, unknown>;
      readonly tenantId?: string;
      readonly processDefinitionKey?: string;
      readonly now?: string;
      readonly clock?: WorkflowClock;
    }): Promise<EvaluateConditionalsResponse>;
  };
}

export interface CamundaRuntimeAdapterOptions {
  readonly store: RiceFlowStore;
  readonly services: RuntimeServicesHandle;
  /** Starts instances (the U12 Temporal gateway). */
  readonly gateway: ProcessInstanceGateway;
  /** Temporal client for instance updates and signals. One namespace today; per-tenant namespaces follow the gateway mapping. */
  readonly client: Client;
  /** Keys reserved for each new instance (element instances, jobs, user tasks). Default 1000. */
  readonly keyBlockSize?: number;
  /** Workflow time for standalone decision evaluation. Default host time. */
  readonly now?: () => Date;
}

const DEFAULT_TENANT = '<default>';

export function notSupported(what: string, waitsOn: string): GatewayError {
  return new GatewayError({ grpcCode: GrpcCode.UNIMPLEMENTED, title: 'NOT_IMPLEMENTED', detail: `${what} is not supported by this engine yet (${waitsOn}).`, status: 501 });
}

const inScope = (row: Row | undefined, scope: TenantScope): row is Row => row !== undefined && (scope === undefined || scope.includes(String(row.tenantId ?? DEFAULT_TENANT)));

export function createCamundaRuntimeAdapter(options: CamundaRuntimeAdapterOptions): CamundaRuntime {
  const { store, services, gateway, client } = options;
  const projections = store.projections;
  const blockSize = options.keyBlockSize ?? 1000;
  const get = async (entity: Parameters<typeof projections.get>[0], key: string) => (await projections.get(entity, key)) as Row | undefined;
  const handle = (processInstanceKey: string) => client.workflow.getHandle(processInstanceWorkflowId(processInstanceKey));
  const inputId = () => randomUUID();
  const conditionals = services.conditionals ?? createConditionalEvaluationService({ store, gateway, ...(options.keyBlockSize ? { keyBlockSize: options.keyBlockSize } : {}) });
  const clockNow = ({ pinnedAtMs }: SharedClock) => (pinnedAtMs !== null ? new Date(pinnedAtMs) : (options.now?.() ?? new Date()));
  const isLiveWorkflow = (wf: unknown): boolean => typeof (wf as { describe?: unknown })?.describe === 'function';
  const waitForProjection = async (processInstanceKey: string, ready: (row: Row | undefined) => boolean): Promise<void> => {
    if (!isLiveWorkflow(handle(processInstanceKey))) return;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (ready(await get('processInstance', processInstanceKey))) {
        const searched = await projections.search('processInstance', { filter: { processInstanceKey }, page: { limit: 1 } });
        if (ready(searched.items[0] as Row | undefined)) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const broadcastClock = async ({ pinnedAtMs, revision }: SharedClock) => {
    const active = await collectMatches(projections, 'processInstance', { state: 'ACTIVE' });
    const suspended = await collectMatches(projections, 'processInstance', { state: 'SUSPENDED' });
    for (const item of active.concat(suspended)) {
      const key = String(item.processInstanceKey);
      try {
        await handle(key).executeUpdate(setClockDef, { args: [{ inputId: inputId(), revision, pinnedAtMs, ...(pinnedAtMs === null ? { offsetMs: 0 } : {}) }] });
      } catch (error) {
        // It ended in the meantime and needs no clock; the others still do.
        if (!(error instanceof WorkflowNotFoundError)) throw error;
      }
    }
  };

  // The task can close or acquire an assignee between the projection read and the workflow update.
  const taskCall = async (
    action: 'assign' | 'update' | 'complete',
    key: string,
    scope: TenantScope,
    run: (wf: ReturnType<typeof handle>) => Promise<unknown>,
    allowOverride = true,
  ) => {
    const missing = () => new CamundaRejection(action.toUpperCase(), 'NOT_FOUND', reasons.userTaskNotFound(action, key));
    const assigned = () => new CamundaRejection('ASSIGN', 'INVALID_STATE', `Expected to assign user task with key '${key}', but it is already assigned`);
    const task = await get('userTask', key);
    if (!inScope(task, scope) || task.state !== 'CREATED') throw missing();
    if (!allowOverride && task.assignee !== null && task.assignee !== undefined) throw assigned();
    try {
      await run(handle(String(task.processInstanceKey)));
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'type' in cause) {
        if (cause.type === 'UserTaskNotOpen') throw missing();
        if (cause.type === 'UserTaskAlreadyAssigned') throw assigned();
      }
      throw error;
    }
  };

  /** Store errors of the job table as Camunda rejections. */
  const jobCall = async (command: string, action: 'complete' | 'fail' | 'update' | 'error', jobKey: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      if (isStoreError(error, 'not-found')) {
        throw new CamundaRejection(command, 'NOT_FOUND', action === 'error' ? reasons.jobErrorNotFound(jobKey) : reasons.jobNotFound(action, jobKey));
      }
      if (isStoreError(error, 'invalid-state')) throw new CamundaRejection(command, 'INVALID_STATE', error.message);
      if (isStoreError(error, 'invalid-argument')) throw new CamundaRejection(command, 'INVALID_ARGUMENT', error.message);
      throw error;
    }
    await services.jobs.pumpOutcomes();
  };

  const jobInScope = async (command: string, action: 'complete' | 'fail' | 'update' | 'error', jobKey: string, scope: TenantScope) => {
    if (scope === undefined) return;
    const row = await get('job', jobKey);
    if (!inScope(row, scope)) throw new CamundaRejection(command, 'NOT_FOUND', action === 'error' ? reasons.jobErrorNotFound(jobKey) : reasons.jobNotFound(action, jobKey));
  };

  const latestDefinition = async (processDefinitionId: string, tenantId: string, version?: number) => {
    const page = await projections.search('processDefinition', {
      filter: { processDefinitionId, tenantId, state: 'ACTIVE', ...(version !== undefined && version !== -1 ? { version } : {}) },
      sort: [{ field: 'version', order: 'DESC' }],
      page: { limit: 1 },
    });
    const item = page.items[0];
    return item ? await get('processDefinition', String(item.processDefinitionKey)) : undefined;
  };

  const resolveInstanceIncidents = async (processInstanceKey: string, scope: TenantScope) => {
    const incidents = await collectMatches(projections, 'incident', { processInstanceKey, state: 'ACTIVE' }, scope);
    for (const incident of incidents) {
      await handle(processInstanceKey).executeUpdate(resolveIncidentDef, { args: [{ inputId: inputId(), incidentKey: String(incident.incidentKey) }] });
    }
  };

  const runtime: CamundaRuntime = {
    async deploy(resources, tenantId) {
      try {
        return (await services.deployments.deploy({
          resources: resources.map((resource) => ({ name: resource.name, content: decodeRequestText(resource.content) })),
          tenantId,
        })) as never;
      } catch (error) {
        if (error instanceof DeploymentError) {
          const lines = error.diagnostics.map((d: { resource: string; message: string }) => `'${d.resource}': ${d.message}`).join('\n');
          throw new CamundaRejection('CREATE', 'INVALID_ARGUMENT', `Expected to deploy new resources, but encountered the following errors:\n${lines}`);
        }
        throw error;
      }
    },

    async createProcessInstance(request) {
      if (request.tags?.length) throw notSupported('Process instance tags', 'the engine does not store tags');
      const definition = request.processDefinitionKey
        ? await get('processDefinition', request.processDefinitionKey)
        : await latestDefinition(request.processDefinitionId as string, request.tenantId, request.processDefinitionVersion);
      if (!definition || String(definition.tenantId) !== request.tenantId) {
        throw new CamundaRejection(
          'CREATE',
          'NOT_FOUND',
          request.processDefinitionKey
            ? reasons.processDefinitionKeyNotFound(request.processDefinitionKey)
            : reasons.processDefinitionIdNotFound(request.processDefinitionId ?? ''),
        );
      }
      if (definition.state === 'DRAINING' || definition.state === 'DELETED') {
        throw new CamundaRejection(
          'CREATE',
          'INVALID_STATE',
          reasons.createOnDraining(String(definition.processDefinitionId), Number(definition.version), String(definition.processDefinitionKey)),
        );
      }
      const keyBlock = await projections.allocateKeys(blockSize);
      const processInstanceKey = keyBlock.start;
      const clock = await projections.readClock();
      try {
        await projections.reserveStart(String(definition.processDefinitionKey), processInstanceKey);
      } catch (error) {
        if (isStoreError(error, 'not-found')) throw new CamundaRejection('CREATE', 'NOT_FOUND', reasons.processDefinitionKeyNotFound(String(definition.processDefinitionKey)));
        if (isStoreError(error, 'invalid-state'))
          throw new CamundaRejection(
            'CREATE',
            'INVALID_STATE',
            reasons.createOnDraining(String(definition.processDefinitionId), Number(definition.version), String(definition.processDefinitionKey)),
          );
        throw error;
      }
      const options = (definition.options as EngineOptions | null | undefined) ?? undefined;
      await gateway.startInstance({
        definitionKey: String(definition.processDefinitionKey),
        processDefinitionVersion: Number(definition.version),
        irSha256: String(definition.irSha256),
        bpmnProcessId: String(definition.processDefinitionId),
        tenantId: request.tenantId,
        keyBlock,
        variables: (request.variables ?? {}) as never,
        ...(request.startInstructions?.length ? { startInstructions: request.startInstructions } : {}),
        ...(request.businessId !== undefined ? { businessId: request.businessId } : {}),
        ...(options ? { options } : {}),
        ...(clock.revision ? { clock } : {}),
      });
      let variables: Readonly<Record<string, unknown>> = {};
      if (request.awaitCompletion) {
        const result = (await waitForCompletion(handle(processInstanceKey).result(), processInstanceKey, request.requestTimeout)) as { variables?: Record<string, unknown> };
        const all = result.variables ?? {};
        variables = request.fetchVariables?.length ? Object.fromEntries(Object.entries(all).filter(([name]) => request.fetchVariables?.includes(name))) : all;
      } else {
        await waitForProjection(processInstanceKey, (row) => row !== undefined);
      }
      return {
        processDefinitionId: String(definition.processDefinitionId),
        processDefinitionVersion: Number(definition.version),
        tenantId: request.tenantId,
        variables,
        processDefinitionKey: String(definition.processDefinitionKey),
        processInstanceKey,
        tags: [],
        businessId: request.businessId ?? null,
      };
    },

    async cancelProcessInstance(processInstanceKey, scope) {
      const row = await get('processInstance', processInstanceKey);
      if (!inScope(row, scope) || (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED'))
        throw new CamundaRejection('CANCEL', 'NOT_FOUND', reasons.processInstanceNotFound(processInstanceKey));
      await handle(processInstanceKey).signal(cancelDef, { inputId: inputId() });
      await waitForProjection(processInstanceKey, (current) => current?.state === 'TERMINATED' || current?.state === 'COMPLETED');
    },

    async suspendProcessInstance(processInstanceKey, scope) {
      const row = await get('processInstance', processInstanceKey);
      if (!inScope(row, scope) || (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED'))
        throw new CamundaRejection('SUSPEND', 'NOT_FOUND', reasons.suspendNotFound(processInstanceKey));
      if (row.state === 'SUSPENDED') throw new CamundaRejection('SUSPEND', 'INVALID_STATE', reasons.alreadySuspended(processInstanceKey));
      await handle(processInstanceKey).executeUpdate(suspendDef, { args: [{ inputId: inputId() }] });
    },
    async resumeProcessInstance(processInstanceKey, scope) {
      const row = await get('processInstance', processInstanceKey);
      if (!inScope(row, scope) || (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED'))
        throw new CamundaRejection('RESUME', 'NOT_FOUND', reasons.resumeNotFound(processInstanceKey));
      if (row.state !== 'SUSPENDED') throw new CamundaRejection('RESUME', 'INVALID_STATE', reasons.notSuspended(processInstanceKey));
      await handle(processInstanceKey).executeUpdate(resumeDef, { args: [{ inputId: inputId() }] });
    },
    async deleteProcessInstance(processInstanceKey, scope) {
      const row = await get('processInstance', processInstanceKey);
      if (!inScope(row, scope)) return;
      if (row.state === 'ACTIVE' || row.state === 'SUSPENDED') throw new CamundaRejection('DELETE', 'INVALID_STATE', reasons.deleteStillActive(processInstanceKey));
      try {
        await projections.deleteProcessInstance(processInstanceKey);
      } catch (error) {
        if (isStoreError(error, 'invalid-state')) throw new CamundaRejection('DELETE', 'INVALID_STATE', error.message);
        throw error;
      }
    },
    async assignBusinessId(processInstanceKey, businessId, scope) {
      const row = await get('processInstance', processInstanceKey);
      if (!inScope(row, scope) || (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED'))
        throw new CamundaRejection('ASSIGN', 'NOT_FOUND', reasons.businessIdNotFound(processInstanceKey));
      if (row.businessId !== null && row.businessId !== undefined) throw new CamundaRejection('ASSIGN', 'INVALID_STATE', reasons.businessIdAlreadyAssigned(processInstanceKey));
      await handle(processInstanceKey).executeUpdate(assignBusinessIdDef, { args: [{ inputId: inputId(), businessId }] });
    },

    async resolveProcessInstanceIncidents(processInstanceKey, scope) {
      await resolveInstanceIncidents(processInstanceKey, scope);
      const key = (await projections.allocateKeys(1)).start;
      return { batchOperationKey: key, batchOperationType: 'RESOLVE_INCIDENT' };
    },

    async modifyProcessInstance(processInstanceKey, plan, scope) {
      const instance = await get('processInstance', processInstanceKey);
      if (!inScope(instance, scope) || instance.state !== 'ACTIVE') throw new CamundaRejection('MODIFY', 'NOT_FOUND', reasons.modifyNotFound(processInstanceKey));
      const wf = handle(processInstanceKey);
      const definition = await get('processDefinition', String(instance.processDefinitionKey));
      if (definition?.ir && 'query' in wf && typeof wf.query === 'function') {
        const { engine } = await wf.query(stateQuery);
        const problems = modificationProblems(definition.ir as BpmnIr, engine, plan);
        if (problems.length > 0) throw new CamundaRejection('MODIFY', 'INVALID_ARGUMENT', problems.join('; '));
      }
      await wf.executeUpdate(modifyDef, { args: [{ inputId: inputId(), plan }] });
    },

    async migrateProcessInstance(processInstanceKey, request, scope) {
      const instance = await get('processInstance', processInstanceKey);
      if (!inScope(instance, scope) || instance.state !== 'ACTIVE') throw new CamundaRejection('MIGRATE', 'NOT_FOUND', reasons.migrateNotFound(processInstanceKey));
      const target = await get('processDefinition', request.targetProcessDefinitionKey);
      if (!inScope(target, scope) || String(target.tenantId ?? DEFAULT_TENANT) !== String(instance.tenantId ?? DEFAULT_TENANT)) {
        throw new CamundaRejection('MIGRATE', 'NOT_FOUND', reasons.processDefinitionKeyNotFound(request.targetProcessDefinitionKey));
      }
      const targetIrSha256 = String(target.irSha256);
      const plan: MigrationPlan = { targetIrSha256, mappings: request.mappingInstructions };
      const wf = handle(processInstanceKey);
      const source = await get('processDefinition', String(instance.processDefinitionKey));
      if (source?.ir && target.ir && 'query' in wf && typeof wf.query === 'function') {
        const { engine } = await wf.query(stateQuery);
        const problems = migrationProblems(source.ir as BpmnIr, engine, plan, target.ir as BpmnIr);
        if (problems.length > 0) throw new CamundaRejection('MIGRATE', 'INVALID_ARGUMENT', problems.join('; '));
      }
      await wf.executeUpdate(migrateDef, {
        args: [
          {
            inputId: inputId(),
            plan,
            targetDefinitionKey: request.targetProcessDefinitionKey,
            targetIrSha256,
            targetProcessDefinitionVersion: Number(target.version),
          },
        ],
      });
    },

    async activateAdHocActivities(adHocSubProcessInstanceKey, request, scope) {
      const element = await get('elementInstance', adHocSubProcessInstanceKey);
      if (!inScope(element, scope) || element.state !== 'ACTIVE' || (element.type !== 'SUB_PROCESS' && element.type !== 'AD_HOC_SUB_PROCESS')) {
        throw new CamundaRejection('ACTIVATE', 'NOT_FOUND', reasons.adHocNotFound(adHocSubProcessInstanceKey));
      }
      const cancelRemainingInstances = request.cancelRemainingInstances === true;
      const elementIds = request.elements.map((e) => e.elementId);
      let variables: TemporalJsonObject | undefined;
      for (const item of request.elements) {
        if (!item.variables) continue;
        variables ??= {};
        for (const [k, v] of Object.entries(item.variables)) {
          if (Object.hasOwn(variables, k) && JSON.stringify(variables[k]) !== JSON.stringify(v)) {
            throw new CamundaRejection('ACTIVATE', 'INVALID_ARGUMENT', `Conflicting variable '${k}' across ad-hoc elements.`);
          }
          Object.defineProperty(variables, k, { value: v, writable: true, enumerable: true, configurable: true });
        }
      }
      const definition = await get('processDefinition', String(element.processDefinitionKey));
      const ir = definition?.ir as BpmnIr | undefined;
      if (ir) {
        const irElement = ir.elements.find((e) => e.id === String(element.elementId));
        if (irElement?.kind !== 'subProcess' || !irElement.adHoc) {
          throw new CamundaRejection('ACTIVATE', 'NOT_FOUND', reasons.adHocNotFound(adHocSubProcessInstanceKey));
        }
      }
      const wf = handle(String(element.processInstanceKey));
      if (ir && 'query' in wf && typeof wf.query === 'function') {
        const { engine } = await wf.query(stateQuery);
        const problems = adHocProblems(ir, engine, adHocSubProcessInstanceKey, elementIds, false, cancelRemainingInstances);
        if (problems.length > 0) throw new CamundaRejection('ACTIVATE', 'INVALID_ARGUMENT', problems.join('; '));
      }
      await wf.executeUpdate(activateElementsDef, {
        args: [
          {
            inputId: inputId(),
            elementInstanceKey: adHocSubProcessInstanceKey,
            elements: elementIds,
            ...(variables ? { variables } : {}),
            ...(request.cancelRemainingInstances !== undefined ? { cancelRemainingInstances: request.cancelRemainingInstances } : {}),
          },
        ],
      });
    },

    async setVariables(elementInstanceKey, request, scope) {
      const instance = await get('processInstance', elementInstanceKey);
      const element = instance ? undefined : await get('elementInstance', elementInstanceKey);
      const owner = instance ?? element;
      if (!inScope(owner, scope))
        throw new CamundaRejection('UPDATE', 'NOT_FOUND', `Expected to update variables for element with key '${elementInstanceKey}', but no such element was found`);
      const processInstanceKey = String(owner.processInstanceKey);
      // `local` has no counterpart in the setVariables update yet: the workflow applies its own propagation rule.
      await handle(processInstanceKey).executeUpdate(setVariablesDef, { args: [{ inputId: inputId(), scopeKey: elementInstanceKey, variables: request.variables as never }] });
    },

    async activateJobs(request, signal) {
      // The broker long-polls up to requestTimeout; a disconnect ends the wait, and what was claimed meanwhile is given back.
      return (await services.jobs.activate({ ...request, signal } as never)) as never;
    },
    async completeJob(jobKey, variables, scope) {
      await jobInScope('COMPLETE', 'complete', jobKey, scope);
      await jobCall('COMPLETE', 'complete', jobKey, () => services.jobs.complete(jobKey, variables ? { variables: variables as JsonObject } : {}));
    },
    async failJob(jobKey, failure, scope) {
      await jobInScope('FAIL', 'fail', jobKey, scope);
      await jobCall('FAIL', 'fail', jobKey, () => services.jobs.fail(jobKey, { ...failure } as JsonObject));
    },
    async throwJobError(jobKey, error, scope) {
      await jobInScope('THROW_ERROR', 'error', jobKey, scope);
      await jobCall('THROW_ERROR', 'error', jobKey, () => services.jobs.throwError(jobKey, { ...error } as JsonObject));
    },
    async updateJob(jobKey, changeset, scope) {
      await jobInScope('UPDATE', 'update', jobKey, scope);
      await jobCall('UPDATE', 'update', jobKey, async () => {
        await store.jobs.resolve(jobKey, { ...changeset, kind: 'update' });
      });
    },

    async publishMessage(request) {
      try {
        return await services.router.publish({ ...request });
      } catch (error) {
        if (error instanceof DuplicateMessageError) throw new CamundaRejection('PUBLISH', 'ALREADY_EXISTS', reasons.messageAlreadyPublished(request.messageId ?? ''));
        throw error;
      }
    },
    async correlateMessage(request) {
      try {
        return await services.router.correlate({ ...request });
      } catch (error) {
        if (error instanceof NotCorrelatedError) throw new CamundaRejection('CORRELATE', 'NOT_FOUND', reasons.subscriptionNotFound(request.name, request.correlationKey));
        throw error;
      }
    },
    async broadcastSignal(request) {
      return services.router.broadcastSignal({ ...request });
    },

    async evaluateConditionals(request) {
      try {
        const clock = await projections.readClock();
        return await conditionals.evaluate({
          variables: request.variables as never,
          tenantId: request.tenantId,
          ...(request.processDefinitionKey !== undefined ? { processDefinitionKey: request.processDefinitionKey } : {}),
          now: clockNow(clock).toISOString(),
          ...(clock.revision ? { clock } : {}),
        });
      } catch (error) {
        if (isStoreError(error, 'not-found')) {
          throw new CamundaRejection('EVALUATE', 'NOT_FOUND', reasons.conditionalProcessNotFound(request.processDefinitionKey ?? ''));
        }
        if (isStoreError(error, 'invalid-state')) throw new CamundaRejection('EVALUATE', 'INVALID_STATE', error.message);
        if (isStoreError(error, 'invalid-argument')) throw new CamundaRejection('EVALUATE', 'INVALID_ARGUMENT', error.message);
        throw error;
      }
    },

    async assignUserTask(userTaskKey, request, scope) {
      await taskCall(
        'assign',
        userTaskKey,
        scope,
        (wf) =>
          wf.executeUpdate(assignUserTaskDef, {
            args: [{ inputId: inputId(), userTaskKey, assignee: request.assignee, ...(request.allowOverride !== undefined ? { allowOverride: request.allowOverride } : {}) }],
          }),
        request.allowOverride,
      );
    },
    async unassignUserTask(userTaskKey, scope) {
      await taskCall('assign', userTaskKey, scope, (wf) =>
        wf.executeUpdate(unassignUserTaskDef, {
          args: [{ inputId: inputId(), userTaskKey }],
        }),
      );
    },
    async updateUserTask(userTaskKey, request, scope) {
      await taskCall('update', userTaskKey, scope, (wf) =>
        wf.executeUpdate(updateUserTaskDef, {
          args: [{ inputId: inputId(), userTaskKey, ...(request.changeset !== undefined ? { changeset: request.changeset as never } : {}) }],
        }),
      );
    },
    async completeUserTask(userTaskKey, request, scope) {
      await taskCall('complete', userTaskKey, scope, (wf) =>
        wf.executeUpdate(completeUserTaskDef, {
          args: [{ inputId: inputId(), userTaskKey, variables: (request.variables ?? {}) as never }],
        }),
      );
    },

    async resolveIncident(incidentKey, scope) {
      const incident = await get('incident', incidentKey);
      if (!inScope(incident, scope) || incident.state !== 'ACTIVE') throw new CamundaRejection('RESOLVE', 'NOT_FOUND', reasons.incidentNotFound(incidentKey));
      await handle(String(incident.processInstanceKey)).executeUpdate(resolveIncidentDef, { args: [{ inputId: inputId(), incidentKey }] });
    },

    async evaluateDecision(request) {
      let definition: Row | undefined;
      if (request.decisionDefinitionKey) definition = await get('decisionDefinition', request.decisionDefinitionKey);
      else {
        const page = await projections.search('decisionDefinition', {
          filter: { decisionDefinitionId: request.decisionDefinitionId, tenantId: request.tenantId },
          sort: [{ field: 'version', order: 'DESC' }],
          page: { limit: 1 },
        });
        const item = page.items[0];
        definition = item ? await get('decisionDefinition', String(item.decisionDefinitionKey)) : undefined;
      }
      const id = request.decisionDefinitionId ?? request.decisionDefinitionKey ?? '';
      if (!definition || String(definition.tenantId) !== request.tenantId) throw new CamundaRejection('EVALUATE', 'NOT_FOUND', reasons.decisionIdNotFound(id));
      const result = await services.decide({
        requestId: inputId(),
        tenantId: request.tenantId,
        decisionId: String(definition.decisionDefinitionId),
        decisionDefinitionKey: String(definition.decisionDefinitionKey),
        variables: request.variables as JsonObject,
        now: clockNow(await projections.readClock()).toISOString(),
      });
      const instances = await collectMatches(projections, 'decisionInstance', { decisionEvaluationKey: result.decisionEvaluationKey }, undefined, [
        { field: 'decisionEvaluationInstanceKey', order: 'ASC' },
      ]);
      const evaluated = await Promise.all(
        instances.map(async (item) => {
          const key = String(item.decisionEvaluationInstanceKey);
          const row = await get('decisionInstance', key);
          if (!row) throw internal(`Could not load decision instance ${key}.`);
          return row;
        }),
      );
      const output = JSON.stringify(result.output ?? null);
      return {
        decisionDefinitionId: String(definition.decisionDefinitionId),
        decisionDefinitionKey: String(definition.decisionDefinitionKey),
        decisionDefinitionName: String(definition.name),
        decisionDefinitionVersion: Number(definition.version),
        decisionEvaluationKey: result.decisionEvaluationKey,
        decisionInstanceKey: result.decisionEvaluationKey,
        decisionRequirementsId: String(definition.decisionRequirementsId),
        decisionRequirementsKey: String(definition.decisionRequirementsKey),
        evaluatedDecisions: evaluated.map((row) => ({
          decisionDefinitionId: String(row.decisionDefinitionId),
          decisionDefinitionName: String(row.decisionDefinitionName),
          decisionDefinitionVersion: Number(row.decisionDefinitionVersion),
          decisionDefinitionType: String(row.decisionDefinitionType),
          output: String(row.result),
          tenantId: String(row.tenantId),
          matchedRules: (row.matchedRules as never) ?? [],
          evaluatedInputs: (row.evaluatedInputs as never) ?? [],
          decisionDefinitionKey: String(row.decisionDefinitionKey),
          decisionEvaluationInstanceKey: String(row.decisionEvaluationInstanceKey),
        })),
        failedDecisionDefinitionId: result.failure ? String(definition.decisionDefinitionId) : null,
        failureMessage: result.failure ?? null,
        output,
        tenantId: request.tenantId,
      };
    },

    async processDefinitionXml(key) {
      const row = await get('processDefinition', key);
      return typeof row?.xml === 'string' ? row.xml : undefined;
    },
    async decisionDefinitionXml(key) {
      const row = await get('decisionDefinition', key);
      if (!row) return undefined;
      const drg = await get('decisionRequirements', String(row.decisionRequirementsKey));
      return typeof drg?.xml === 'string' ? drg.xml : undefined;
    },
    async decisionRequirementsXml(key) {
      const row = await get('decisionRequirements', key);
      return typeof row?.xml === 'string' ? row.xml : undefined;
    },
    async deleteResource(resourceKey, deleteOptions, scope) {
      let found: { entity: string; row: Row } | undefined;
      for (const entity of ['processDefinition', 'decisionRequirements', 'form', 'resource'] as const) {
        const row = await get(entity, resourceKey);
        if (row) {
          found = { entity, row };
          break;
        }
      }
      if (!found || !inScope(found.row, scope)) throw new CamundaRejection('DELETE', 'NOT_FOUND', reasons.resourceNotFound(resourceKey));
      if (found.entity === 'processDefinition' && found.row.state === 'DRAINING' && deleteOptions.deleteHistory) {
        throw new CamundaRejection('DELETE', 'INVALID_STATE', reasons.deleteDraining(resourceKey));
      }
      if (!services.resources) throw notSupported('Resource deletion', 'the resource service is not configured');
      try {
        return await services.resources.deleteResource(resourceKey, deleteOptions);
      } catch (error) {
        if (isStoreError(error, 'not-found')) throw new CamundaRejection('DELETE', 'NOT_FOUND', reasons.resourceNotFound(resourceKey));
        if (isStoreError(error, 'unsupported')) throw notSupported('History deletion', 'the store has no batch history deletion yet');
        throw error;
      }
    },

    async pinClock(timestamp) {
      await broadcastClock(await projections.setClock(timestamp));
    },
    async resetClock() {
      await broadcastClock(await projections.setClock(null));
    },

    async createBatchOperation(request, scope, actor) {
      const clock = await projections.readClock();
      return runBatchOperation(
        {
          projections,
          now: () => clockNow(clock),
          cancelProcessInstance: (key, s) => runtime.cancelProcessInstance(key, s),
          deleteProcessInstance: (key, s) => runtime.deleteProcessInstance(key, s),
          migrateProcessInstance: (key, req, s) => runtime.migrateProcessInstance(key, req, s),
          modifyProcessInstance: (key, plan, s) => runtime.modifyProcessInstance(key, plan, s),
          resolveProcessInstanceIncidents: (key, s) => resolveInstanceIncidents(key, s),
          resumeProcessInstance: (key, s) => runtime.resumeProcessInstance(key, s),
          suspendProcessInstance: (key, s) => runtime.suspendProcessInstance(key, s),
          updateJob: (key, changeset, s) => runtime.updateJob(key, changeset, s),
        },
        request,
        scope,
        actor,
      );
    },
  };
  return runtime;
}

/** A longer timer fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

async function waitForCompletion(result: Promise<unknown>, processInstanceKey: string, timeout = 0): Promise<unknown> {
  if (timeout <= 0) return result;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    const end = Date.now() + timeout;
    const schedule = (remaining: number) => {
      if (remaining > MAX_TIMER_MS) {
        timer = setTimeout(() => schedule(end - Date.now()), MAX_TIMER_MS);
        return;
      }
      const expire = () =>
        reject(
          new GatewayError({
            grpcCode: GrpcCode.DEADLINE_EXCEEDED,
            title: 'Gateway Timeout',
            detail: `Timed out waiting for process instance ${processInstanceKey} to complete.`,
          }),
        );
      if (remaining <= 0) expire();
      else timer = setTimeout(expire, remaining);
    };
    schedule(timeout);
  });
  try {
    return await Promise.race([result, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
