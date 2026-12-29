// Engine projection records (bpmn-runtime `ProjectionRecord`, Zeebe style value type and intent) to Camunda search rows.
// Pure: the store loads the rows `rowsNeeded` names (under its lock), `project` folds each record over an in-batch
// overlay of them and returns the final rows to write. Records carry no time, tenant or definition data; the per-batch
// `ApplyContext` that the Temporal adapter fills supplies them.
//
// Job cancellations go to the broker in the same transaction as the high-water mark. Other job records,
// subscriptions and timers advance the mark without writing a row here. A (valueType, intent) pair outside `HANDLED` is
// counted as unknown and skipped, so a newer engine never wedges an older projector; a test pins the table against the
// engine's emitted pairs.
import type { ProjectionRecord } from '@moabualruz/rice-flow-bpmn-runtime';
import type { Entity, EntityRow } from '../entities.js';
import { StoreError } from '../errors.js';
import { isKey, type Key } from '../keys.js';
import { validateRow } from '../rows.js';
import { textPrefix } from '../semantics.js';

export interface ApplyContext {
  /** Workflow time of the batch (ISO 8601): start, end and creation dates. */
  readonly at: string;
  readonly tenantId: string;
  readonly processDefinitionKey: Key;
  /** bpmnProcessId and version of the instance's definition. */
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
  readonly processDefinitionName?: string | null;
  readonly processDefinitionVersionTag?: string | null;
  readonly parentProcessInstanceKey?: Key | null;
  readonly parentElementInstanceKey?: Key | null;
  readonly rootProcessInstanceKey?: Key | null;
  readonly businessId?: string | null;
  readonly tags?: readonly string[];
}

/** Variable values longer than this are truncated in search rows (Camunda's default limit). */
export const VARIABLE_VALUE_LIMIT = 8191;

export const HANDLED: Readonly<Record<string, readonly string[]>> = {
  processInstance: ['activated', 'completed', 'terminated', 'migrated', 'suspended', 'resumed', 'updated'],
  elementInstance: ['activated', 'completed', 'terminated', 'migrated'],
  variable: ['created', 'updated'],
  incident: ['created', 'resolved', 'migrated'],
  userTask: ['created', 'completed', 'canceled', 'migrated', 'assigned', 'unassigned', 'updated'],
  job: ['created', 'retried', 'completed', 'failed', 'errorThrown', 'canceled', 'migrated'],
  messageSubscription: ['created', 'correlated', 'deleted', 'migrated'],
  signalSubscription: ['created', 'deleted', 'migrated'],
  timer: ['created', 'canceled', 'triggered', 'migrated'],
  sequenceFlow: ['taken'],
};

/** Value types whose rows other tables own. */
const ROWLESS = new Set(['job', 'messageSubscription', 'signalSubscription', 'timer']);

const ELEMENT_TYPES: Readonly<Record<string, string>> = {
  process: 'PROCESS',
  subProcess: 'SUB_PROCESS',
  transaction: 'SUB_PROCESS',
  eventSubProcess: 'EVENT_SUB_PROCESS',
  startEvent: 'START_EVENT',
  endEvent: 'END_EVENT',
  intermediateCatch: 'INTERMEDIATE_CATCH_EVENT',
  intermediateThrow: 'INTERMEDIATE_THROW_EVENT',
  boundaryEvent: 'BOUNDARY_EVENT',
  serviceTask: 'SERVICE_TASK',
  sendTask: 'SEND_TASK',
  receiveTask: 'RECEIVE_TASK',
  userTask: 'USER_TASK',
  manualTask: 'MANUAL_TASK',
  scriptTask: 'SCRIPT_TASK',
  businessRuleTask: 'BUSINESS_RULE_TASK',
  task: 'TASK',
  exclusiveGateway: 'EXCLUSIVE_GATEWAY',
  parallelGateway: 'PARALLEL_GATEWAY',
  inclusiveGateway: 'INCLUSIVE_GATEWAY',
  eventBasedGateway: 'EVENT_BASED_GATEWAY',
  callActivity: 'CALL_ACTIVITY',
  multiInstanceBody: 'MULTI_INSTANCE_BODY',
};

export function camundaElementType(bpmnElementType: unknown): string {
  return typeof bpmnElementType === 'string' ? (ELEMENT_TYPES[bpmnElementType] ?? 'UNKNOWN') : 'UNKNOWN';
}

const USER_TASK_OPERATIONS: Readonly<Record<string, string>> = {
  created: 'CREATE',
  assigned: 'ASSIGN',
  unassigned: 'UNASSIGN',
  updated: 'UPDATE',
  completed: 'COMPLETE',
  canceled: 'CANCEL',
  migrated: 'MIGRATE',
};

function auditKey(entityKey: string, sequence: number): string {
  const base = BigInt(entityKey);
  const seq = BigInt(sequence);
  const maxSafe = (1n << 52n) - 1n;
  if (base >= 0n && base <= maxSafe && seq >= 0n && seq < 1024n) return String((base << 10n) | seq);
  let hash = 0xcbf29ce484222325n;
  const input = `${entityKey}:${sequence}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & ((1n << 62n) - 1n);
  }
  return String(hash === 0n ? 1n : hash);
}

/** Java `String.hashCode`, which Camunda exposes as `incidentErrorHashCode`. */
export function javaHashCode(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
  return h;
}

export type RowRef = readonly [entity: Entity, key: string];
export type Loaded = (entity: Entity, key: string) => EntityRow<Entity> | undefined;

/** Every row a batch may read: the instance, its definition and each record's own and owning rows. */
export function rowsNeeded(records: readonly ProjectionRecord[], context: ApplyContext): RowRef[] {
  const refs = new Map<string, RowRef>();
  const add = (entity: Entity, key: string | undefined) => {
    if (key) refs.set(`${entity}\u0000${key}`, [entity, key]);
  };
  add('processDefinition', context.processDefinitionKey);
  for (const r of records) {
    add('processInstance', r.processInstanceKey);
    if (r.valueType === 'elementInstance') add('elementInstance', r.key);
    if (r.valueType === 'variable') add('variable', r.key);
    if (r.valueType === 'userTask') add('userTask', r.key);
    if (r.valueType === 'incident') {
      add('incident', r.key);
      add('elementInstance', r.elementInstanceKey);
    }
  }
  return [...refs.values()];
}

export function checkContext(context: ApplyContext): void {
  if (context === null || typeof context !== 'object') throw new StoreError('invalid-argument', 'apply needs a context');
  if (typeof context.at !== 'string' || !Number.isFinite(Date.parse(context.at))) throw new StoreError('invalid-argument', 'context.at must be an ISO date-time');
  if (typeof context.tenantId !== 'string' || context.tenantId.length === 0) throw new StoreError('invalid-argument', 'context.tenantId is required');
  if (!isKey(context.processDefinitionKey)) throw new StoreError('invalid-argument', 'context.processDefinitionKey must be a key');
  if (typeof context.processDefinitionId !== 'string' || context.processDefinitionId.length === 0)
    throw new StoreError('invalid-argument', 'context.processDefinitionId is required');
  if (!Number.isSafeInteger(context.processDefinitionVersion)) throw new StoreError('invalid-argument', 'context.processDefinitionVersion must be an integer');
}

export interface Projection {
  /** Final rows to upsert, in first-touched order. */
  readonly rows: readonly { readonly entity: Entity; readonly key: string; readonly row: EntityRow<Entity> }[];
  readonly canceledJobs: readonly Key[];
  readonly ignored: number;
  readonly unknown: number;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : v === null || v === undefined ? null : String(v));
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.length > 0 ? v.split(',').map((s) => s.trim()) : [];
const obj = (v: unknown): Row => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});

export function project(records: readonly ProjectionRecord[], context: ApplyContext, loaded: Loaded): Projection {
  checkContext(context);
  const overlay = new Map<string, { entity: Entity; key: string; row: Row }>();
  const read = (entity: Entity, key: string): Row | undefined => overlay.get(`${entity}\u0000${key}`)?.row ?? (loaded(entity, key) as Row | undefined);
  const write = (entity: Entity, key: string, row: Row) => overlay.set(`${entity}\u0000${key}`, { entity, key, row });
  const definition = (loaded('processDefinition', context.processDefinitionKey) ?? {}) as Row;
  const names = obj(definition.elementNames);
  const elementName = (elementId: string) => str(names[elementId]) ?? elementId;
  const processName = context.processDefinitionName ?? str(definition.name);
  const at = context.at;
  const common = (pik: string) => ({
    processDefinitionId: context.processDefinitionId,
    processDefinitionKey: context.processDefinitionKey,
    processInstanceKey: pik,
    rootProcessInstanceKey: context.rootProcessInstanceKey ?? null,
    tenantId: context.tenantId,
  });
  const canceledJobs: Key[] = [];
  let ignored = 0;
  let unknown = 0;

  const setInstanceIncidents = (pik: string, change: (keys: string[]) => string[]) => {
    const pi = read('processInstance', pik);
    if (!pi) return;
    const keys = change(list(pi.activeIncidents));
    write('processInstance', pik, { ...pi, activeIncidents: keys, hasIncident: keys.length > 0 });
  };

  for (const r of records) {
    const intents = HANDLED[r.valueType];
    if (!intents?.includes(r.intent)) {
      unknown++;
      continue;
    }
    if (r.valueType === 'job' && r.intent === 'canceled') {
      if (!isKey(r.key)) throw new StoreError('invalid-record', 'jobKey must be a key');
      canceledJobs.push(r.key);
      continue;
    }
    if (ROWLESS.has(r.valueType)) {
      ignored++;
      continue;
    }
    const pik = r.processInstanceKey;
    const value = obj(r.value);
    switch (r.valueType) {
      case 'processInstance': {
        const existing = read('processInstance', pik);
        if (r.intent === 'activated') {
          write('processInstance', pik, {
            ...common(pik),
            processDefinitionId: str(value.bpmnProcessId) ?? context.processDefinitionId,
            processDefinitionName: processName,
            processDefinitionVersion: context.processDefinitionVersion,
            processDefinitionVersionTag: context.processDefinitionVersionTag ?? str(definition.versionTag),
            startDate: str(existing?.startDate) ?? at,
            endDate: null,
            state: 'ACTIVE',
            suspendedDate: null,
            hasIncident: existing?.hasIncident ?? false,
            parentProcessInstanceKey: context.parentProcessInstanceKey ?? null,
            parentElementInstanceKey: context.parentElementInstanceKey ?? null,
            tags: [...(context.tags ?? [])],
            businessId: context.businessId ?? null,
            activeIncidents: list(existing?.activeIncidents),
          });
        } else if (existing) {
          if (r.intent === 'migrated') {
            write('processInstance', pik, {
              ...existing,
              processDefinitionKey: context.processDefinitionKey,
              processDefinitionId: context.processDefinitionId,
              processDefinitionVersion: context.processDefinitionVersion,
              processDefinitionName: processName,
              processDefinitionVersionTag: context.processDefinitionVersionTag ?? null,
            });
          } else if (r.intent === 'suspended') {
            write('processInstance', pik, { ...existing, state: 'SUSPENDED', suspendedDate: at });
          } else if (r.intent === 'resumed') {
            write('processInstance', pik, { ...existing, state: 'ACTIVE', suspendedDate: null });
          } else if (r.intent === 'updated') {
            write('processInstance', pik, { ...existing, ...(value.businessId !== undefined ? { businessId: str(value.businessId) } : {}) });
          } else write('processInstance', pik, { ...existing, state: r.intent === 'completed' ? 'COMPLETED' : 'TERMINATED', endDate: at });
        }
        break;
      }
      case 'elementInstance': {
        const existing = read('elementInstance', r.key);
        if (r.intent === 'activated') {
          const elementId = r.elementId ?? str(existing?.elementId) ?? '';
          write('elementInstance', r.key, {
            ...common(pik),
            startDate: str(existing?.startDate) ?? at,
            endDate: null,
            elementId,
            elementName: value.role === 'process' ? (processName ?? elementId) : elementName(elementId),
            type: camundaElementType(value.bpmnElementType),
            state: 'ACTIVE',
            hasIncident: existing?.hasIncident ?? false,
            elementInstanceKey: r.key,
            incidentKey: existing?.incidentKey ?? null,
            flowScopeKey: r.scopeKey ?? null,
          });
        } else if (existing && r.intent === 'migrated') {
          // Instance migration: the same element instance now runs the mapped element of the target definition.
          const elementId = r.elementId ?? str(existing.elementId) ?? '';
          write('elementInstance', r.key, {
            ...existing,
            ...common(pik),
            elementId,
            elementName: value.role === 'process' ? (processName ?? elementId) : elementName(elementId),
            type: camundaElementType(value.bpmnElementType),
          });
        } else if (existing) write('elementInstance', r.key, { ...existing, state: r.intent === 'completed' ? 'COMPLETED' : 'TERMINATED', endDate: at });
        break;
      }
      case 'variable': {
        const existing = read('variable', r.key);
        const full = JSON.stringify(value.value ?? null);
        const truncated = full.length > VARIABLE_VALUE_LIMIT;
        write('variable', r.key, {
          name: str(value.name) ?? str(existing?.name) ?? '',
          tenantId: context.tenantId,
          variableKey: r.key,
          scopeKey: r.scopeKey ?? str(existing?.scopeKey) ?? pik,
          processInstanceKey: pik,
          rootProcessInstanceKey: context.rootProcessInstanceKey ?? null,
          value: textPrefix(full, VARIABLE_VALUE_LIMIT),
          isTruncated: truncated,
          fullValue: truncated ? full : null,
        });
        break;
      }
      case 'incident': {
        const existing = read('incident', r.key);
        const elementInstanceKey = r.elementInstanceKey ?? str(existing?.elementInstanceKey) ?? str(value.elementInstanceKey) ?? pik;
        if (r.intent === 'created') {
          const errorMessage = str(value.errorMessage) ?? '';
          write('incident', r.key, {
            ...common(pik),
            errorType: str(value.errorType) ?? 'UNKNOWN',
            errorMessage,
            elementId: r.elementId ?? str(value.elementId) ?? '',
            creationTime: at,
            state: 'ACTIVE',
            incidentKey: r.key,
            elementInstanceKey,
            jobKey: str(value.jobKey),
            errorHashCode: javaHashCode(errorMessage),
          });
          const element = read('elementInstance', elementInstanceKey);
          if (element) write('elementInstance', elementInstanceKey, { ...element, hasIncident: true, incidentKey: r.key });
          setInstanceIncidents(pik, (keys) => (keys.includes(r.key) ? keys : [...keys, r.key]));
        } else if (existing && r.intent === 'migrated') {
          write('incident', r.key, { ...existing, ...common(pik), elementId: r.elementId ?? str(existing.elementId) ?? '' });
        } else if (existing) {
          write('incident', r.key, { ...existing, state: 'RESOLVED' });
          const element = read('elementInstance', elementInstanceKey);
          if (element && element.incidentKey === r.key) write('elementInstance', elementInstanceKey, { ...element, hasIncident: false, incidentKey: null });
          setInstanceIncidents(pik, (keys) => keys.filter((k) => k !== r.key));
        }
        break;
      }
      case 'sequenceFlow': {
        // PROVISIONAL until a recording shows it: elementId is the flow id too (a sequence flow is a BPMN element).
        const flowId = r.elementId ?? '';
        write('sequenceFlow', r.key, {
          sequenceFlowId: flowId,
          processInstanceKey: pik,
          rootProcessInstanceKey: context.rootProcessInstanceKey ?? null,
          processDefinitionKey: context.processDefinitionKey,
          processDefinitionId: context.processDefinitionId,
          elementId: flowId,
          tenantId: context.tenantId,
          flowKey: r.key,
          takenAt: str(value.takenAt) ?? at,
          sourceElementInstanceKey: r.elementInstanceKey ?? null,
        });
        break;
      }
      case 'userTask': {
        const existing = read('userTask', r.key);
        let written: Row | undefined;
        if (r.intent === 'created') {
          const form = obj(value.form);
          const elementId = r.elementId ?? '';
          written = {
            ...common(pik),
            name: elementName(elementId),
            state: 'CREATED',
            assignee: str(value.assignee),
            elementId,
            candidateGroups: list(value.candidateGroups),
            candidateUsers: list(value.candidateUsers),
            creationDate: at,
            completionDate: null,
            followUpDate: str(value.followUpDate),
            dueDate: str(value.dueDate),
            externalFormReference: form.kind === 'externalReference' ? str(form.value) : null,
            processDefinitionVersion: context.processDefinitionVersion,
            customHeaders: obj(value.headers),
            priority: typeof value.priority === 'number' && Number.isSafeInteger(value.priority) ? value.priority : 50,
            userTaskKey: r.key,
            elementInstanceKey: r.elementInstanceKey ?? pik,
            processName,
            businessId: context.businessId ?? null,
            formKey: form.kind === 'formKey' && isKey(form.value) ? form.value : null,
            tags: [...(context.tags ?? [])],
          };
          write('userTask', r.key, written);
        } else if (existing && r.intent === 'migrated') {
          const elementId = r.elementId ?? str(existing.elementId) ?? '';
          written = {
            ...existing,
            ...common(pik),
            elementId,
            name: elementName(elementId),
            processDefinitionVersion: context.processDefinitionVersion,
            processName,
          };
          write('userTask', r.key, written);
        } else if (existing && r.intent === 'assigned') {
          written = { ...existing, assignee: str(value.assignee) };
          write('userTask', r.key, written);
        } else if (existing && r.intent === 'unassigned') {
          written = { ...existing, assignee: null };
          write('userTask', r.key, written);
        } else if (existing && r.intent === 'updated') {
          written = {
            ...existing,
            ...(value.candidateGroups !== undefined ? { candidateGroups: list(value.candidateGroups) } : {}),
            ...(value.candidateUsers !== undefined ? { candidateUsers: list(value.candidateUsers) } : {}),
            ...(value.dueDate !== undefined ? { dueDate: str(value.dueDate) } : {}),
            ...(value.followUpDate !== undefined ? { followUpDate: str(value.followUpDate) } : {}),
            ...(typeof value.priority === 'number' && Number.isSafeInteger(value.priority) ? { priority: value.priority } : {}),
          };
          write('userTask', r.key, written);
        } else if (existing) {
          written = { ...existing, state: r.intent === 'completed' ? 'COMPLETED' : 'CANCELED', completionDate: at };
          write('userTask', r.key, written);
        }
        if (written) {
          const operationType = USER_TASK_OPERATIONS[r.intent] ?? 'UNKNOWN';
          const logKey = auditKey(r.key, r.sequence);
          const assignee = r.intent === 'assigned' ? str(value.assignee) : null;
          write('auditLog', logKey, {
            auditLogKey: logKey,
            entityKey: r.key,
            entityType: 'USER_TASK',
            operationType,
            category: 'USER_TASKS',
            result: 'SUCCESS',
            timestamp: at,
            actorType: str(value.actorType),
            actorId: str(value.actorId),
            tenantId: context.tenantId,
            tenantScope: 'TENANT',
            batchOperationKey: isKey(value.batchOperationKey) ? value.batchOperationKey : null,
            batchOperationType: str(value.batchOperationType),
            processDefinitionId: context.processDefinitionId,
            processDefinitionKey: context.processDefinitionKey,
            processInstanceKey: pik,
            rootProcessInstanceKey: context.rootProcessInstanceKey ?? null,
            elementInstanceKey: str(written.elementInstanceKey) ?? r.elementInstanceKey ?? pik,
            userTaskKey: r.key,
            jobKey: null,
            decisionRequirementsId: null,
            decisionRequirementsKey: null,
            decisionDefinitionId: null,
            decisionDefinitionKey: null,
            decisionEvaluationKey: null,
            deploymentKey: null,
            formKey: isKey(written.formKey) ? written.formKey : null,
            resourceKey: null,
            relatedEntityKey: assignee,
            relatedEntityType: assignee ? 'USER' : null,
            entityDescription: str(written.name) ?? str(written.elementId),
          });
        }
        break;
      }
    }
  }
  const rows = [...overlay.values()].map(({ entity, key, row }) => ({ entity, key, row: validateRow(entity, row) as EntityRow<Entity> }));
  return { rows, canceledJobs, ignored, unknown };
}
