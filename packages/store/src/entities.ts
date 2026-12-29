// The searchable entities and their field schemas: the single source of truth that every backend (memory, PostgreSQL,
// OpenSearch) and the Camunda query compiler read. Field names and their order follow the Camunda 8.10 Orchestration
// Cluster REST search result shapes, written from the public documentation; `order` is the response field order.
// Fields marked `internal` are rice-flow bookkeeping: searchable by the compiler where a Camunda filter needs them, never
// part of a Camunda response item.

export type FieldType =
  /** 64-bit decimal key string, compared as an integer. */
  | 'key'
  /** Exact string (keyword), compared by Unicode code point. */
  | 'string'
  /** Integer number. */
  | 'int'
  | 'bool'
  /** ISO 8601 date-time string, compared by instant. */
  | 'date'
  /** Array of strings: conditions match elements. */
  | 'list'
  /** A JSON-serialized variable value: a string, except that a numeric range operand compares numerically and matches only
   * numeric values. */
  | 'value'
  /** Arbitrary JSON: stored and returned, never filtered or sorted. */
  | 'json';

export interface FieldSpec {
  readonly type: FieldType;
  readonly nullable?: boolean;
  readonly internal?: boolean;
  readonly storedOnly?: boolean;
}

export interface EntitySpec {
  /** The unique key field. */
  readonly key: string;
  /** Whether the key is a 64-bit decimal (`key`) or an opaque string id. */
  readonly keyType: 'key' | 'string';
  /** Fields in Camunda response order, then internal fields. */
  readonly fields: Readonly<Record<string, FieldSpec>>;
  /** Fields a Camunda search may sort by. */
  readonly sortable: readonly string[];
  /** Fields the rice-flow text search reads. */
  readonly text: readonly string[];
  /** The field that ties a row to a process instance, when the entity has one. */
  readonly instanceField?: string;
}

function field<T extends FieldType>(type: T) {
  return <N extends boolean = false>(nullable?: N) => ({ type, nullable: (nullable ?? false) as N });
}
const k = field('key');
const s = field('string');
const i = field('int');
const b = field('bool');
const d = field('date');
const l = () => ({ type: 'list' as const, nullable: false as const });
const j = field('json');
const v = field('value');
const internal = <F extends FieldSpec>(spec: F): F & { readonly internal: true } => ({ ...spec, internal: true });

const payload = () => internal({ ...s(true), storedOnly: true });

export const ENTITIES = {
  processDefinition: {
    key: 'processDefinitionKey',
    keyType: 'key',
    fields: {
      name: s(true),
      resourceName: s(),
      version: i(),
      versionTag: s(true),
      processDefinitionId: s(),
      tenantId: s(),
      processDefinitionKey: k(),
      hasStartForm: b(),
      state: s(),
      deploymentKey: internal(k(true)),
      irSha256: internal(s(true)),
      latest: internal(b(true)),
      elementNames: internal(j(true)),
      ir: internal(j(true)),
      options: internal(j(true)),
      xml: payload(),
    },
    sortable: ['processDefinitionKey', 'name', 'resourceName', 'version', 'versionTag', 'processDefinitionId', 'tenantId'],
    text: ['name', 'processDefinitionId', 'resourceName'],
  },
  decisionDefinition: {
    key: 'decisionDefinitionKey',
    keyType: 'key',
    fields: {
      decisionDefinitionId: s(),
      decisionDefinitionKey: k(),
      decisionRequirementsId: s(),
      decisionRequirementsKey: k(),
      decisionRequirementsName: s(),
      decisionRequirementsVersion: i(),
      name: s(),
      tenantId: s(),
      version: i(),
      deploymentKey: internal(k(true)),
      latest: internal(b(true)),
    },
    sortable: [
      'decisionDefinitionKey',
      'decisionDefinitionId',
      'name',
      'version',
      'decisionRequirementsId',
      'decisionRequirementsKey',
      'decisionRequirementsName',
      'decisionRequirementsVersion',
      'tenantId',
    ],
    text: ['name', 'decisionDefinitionId', 'decisionRequirementsName'],
  },
  decisionRequirements: {
    key: 'decisionRequirementsKey',
    keyType: 'key',
    fields: {
      decisionRequirementsId: s(),
      decisionRequirementsKey: k(),
      decisionRequirementsName: s(),
      resourceName: s(),
      tenantId: s(),
      version: i(),
      deploymentKey: internal(k(true)),
      xml: payload(),
    },
    sortable: ['decisionRequirementsKey', 'decisionRequirementsName', 'version', 'decisionRequirementsId', 'tenantId'],
    text: ['decisionRequirementsName', 'decisionRequirementsId', 'resourceName'],
  },
  form: {
    key: 'formKey',
    keyType: 'key',
    fields: {
      tenantId: s(),
      formId: s(),
      schema: s(),
      version: i(),
      formKey: k(),
      deploymentKey: internal(k(true)),
      versionTag: internal(s(true)),
    },
    sortable: ['formKey', 'formId', 'version', 'tenantId'],
    text: ['formId'],
  },
  processInstance: {
    key: 'processInstanceKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      processDefinitionId: s(),
      processDefinitionName: s(true),
      processDefinitionVersion: i(),
      processDefinitionVersionTag: s(true),
      startDate: d(),
      endDate: d(true),
      state: s(),
      suspendedDate: d(true),
      hasIncident: b(),
      tenantId: s(),
      processInstanceKey: k(),
      processDefinitionKey: k(),
      parentProcessInstanceKey: k(true),
      parentElementInstanceKey: k(true),
      rootProcessInstanceKey: k(true),
      tags: l(),
      businessId: s(true),
      batchOperationIds: internal(l()),
      activeIncidents: internal(l()),
    },
    sortable: [
      'processInstanceKey',
      'processDefinitionId',
      'processDefinitionName',
      'processDefinitionVersion',
      'processDefinitionVersionTag',
      'processDefinitionKey',
      'parentProcessInstanceKey',
      'parentElementInstanceKey',
      'startDate',
      'endDate',
      'suspendedDate',
      'state',
      'hasIncident',
      'tenantId',
      'businessId',
    ],
    text: ['processDefinitionName', 'processDefinitionId', 'businessId'],
  },
  elementInstance: {
    key: 'elementInstanceKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      processDefinitionId: s(true),
      startDate: d(),
      endDate: d(true),
      elementId: s(),
      elementName: s(),
      type: s(),
      state: s(),
      hasIncident: b(),
      tenantId: s(),
      elementInstanceKey: k(),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      processDefinitionKey: k(true),
      incidentKey: k(true),
      flowScopeKey: internal(k(true)),
    },
    sortable: [
      'elementInstanceKey',
      'processInstanceKey',
      'processDefinitionKey',
      'processDefinitionId',
      'startDate',
      'endDate',
      'elementId',
      'elementName',
      'type',
      'state',
      'incidentKey',
      'tenantId',
    ],
    text: ['elementName', 'elementId'],
  },
  variable: {
    key: 'variableKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      name: s(),
      tenantId: s(),
      variableKey: k(),
      scopeKey: k(),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      value: v(),
      isTruncated: b(),
      fullValue: payload(),
    },
    sortable: ['value', 'name', 'tenantId', 'variableKey', 'scopeKey', 'processInstanceKey'],
    text: ['name', 'value'],
  },
  job: {
    key: 'jobKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      customHeaders: j(),
      deadline: d(true),
      deniedReason: s(true),
      elementId: s(true),
      elementInstanceKey: k(),
      endTime: d(true),
      errorCode: s(true),
      errorMessage: s(true),
      hasFailedWithRetriesLeft: b(),
      isDenied: b(true),
      jobKey: k(),
      kind: s(),
      listenerEventType: s(),
      processDefinitionId: s(true),
      processDefinitionKey: k(true),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      businessId: s(true),
      retries: i(),
      state: s(),
      tenantId: s(),
      type: s(),
      worker: s(),
      creationTime: d(true),
      lastUpdateTime: d(true),
      priority: i(),
      processDefinitionVersion: internal(i(true)),
      variables: internal(j()),
      taskToken: payload(),
      retryAt: internal(d(true)),
      activationId: payload(),
      leaseToken: payload(),
      leased: internal(b(true)),
    },
    sortable: [
      'creationTime',
      'deadline',
      'deniedReason',
      'elementId',
      'elementInstanceKey',
      'endTime',
      'errorCode',
      'errorMessage',
      'hasFailedWithRetriesLeft',
      'isDenied',
      'jobKey',
      'kind',
      'listenerEventType',
      'priority',
      'processDefinitionId',
      'processDefinitionKey',
      'processInstanceKey',
      'retries',
      'state',
      'tenantId',
      'type',
      'worker',
    ],
    text: ['type', 'worker', 'errorMessage', 'elementId'],
  },
  userTask: {
    key: 'userTaskKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      name: s(true),
      state: s(),
      assignee: s(true),
      elementId: s(),
      candidateGroups: l(),
      candidateUsers: l(),
      processDefinitionId: s(),
      creationDate: d(),
      completionDate: d(true),
      followUpDate: d(true),
      dueDate: d(true),
      tenantId: s(),
      externalFormReference: s(true),
      processDefinitionVersion: i(),
      customHeaders: j(),
      priority: i(),
      userTaskKey: k(),
      elementInstanceKey: k(),
      processName: s(true),
      processDefinitionKey: k(),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      businessId: s(true),
      formKey: k(true),
      tags: l(),
    },
    sortable: ['creationDate', 'completionDate', 'followUpDate', 'dueDate', 'priority', 'name', 'businessId'],
    text: ['name', 'assignee', 'elementId', 'processName'],
  },
  incident: {
    key: 'incidentKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      processDefinitionId: s(),
      errorType: s(),
      errorMessage: s(),
      elementId: s(),
      creationTime: d(),
      state: s(),
      tenantId: s(),
      incidentKey: k(),
      processDefinitionKey: k(),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      elementInstanceKey: k(),
      jobKey: k(true),
      errorHashCode: internal(i(true)),
    },
    sortable: [
      'incidentKey',
      'processDefinitionKey',
      'processDefinitionId',
      'processInstanceKey',
      'errorType',
      'elementId',
      'elementInstanceKey',
      'creationTime',
      'state',
      'jobKey',
      'tenantId',
    ],
    text: ['errorMessage', 'elementId'],
  },
  messageSubscription: {
    key: 'messageSubscriptionKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      businessId: s(true),
      messageSubscriptionKey: k(),
      processDefinitionId: s(),
      processDefinitionKey: k(true),
      processInstanceKey: k(true),
      rootProcessInstanceKey: k(true),
      elementId: s(),
      elementInstanceKey: k(true),
      messageSubscriptionState: s(),
      lastUpdatedDate: d(),
      messageName: s(),
      correlationKey: s(true),
      messageSubscriptionType: s(),
      toolProperties: j(),
      processDefinitionName: s(true),
      processDefinitionVersion: i(true),
      toolName: s(true),
      inboundConnectorType: s(true),
      tenantId: s(),
    },
    sortable: [
      'businessId',
      'messageSubscriptionKey',
      'processDefinitionId',
      'processDefinitionName',
      'processDefinitionVersion',
      'processInstanceKey',
      'elementId',
      'elementInstanceKey',
      'messageSubscriptionState',
      'messageSubscriptionType',
      'lastUpdatedDate',
      'messageName',
      'correlationKey',
      'tenantId',
      'toolName',
      'inboundConnectorType',
    ],
    text: ['messageName', 'correlationKey', 'elementId'],
  },
  decisionInstance: {
    key: 'decisionEvaluationInstanceKey',
    keyType: 'string',
    instanceField: 'processInstanceKey',
    fields: {
      businessId: s(true),
      decisionDefinitionId: s(),
      decisionDefinitionKey: k(),
      decisionDefinitionName: s(),
      decisionDefinitionType: s(),
      decisionDefinitionVersion: i(),
      decisionEvaluationInstanceKey: s(),
      decisionEvaluationKey: k(),
      elementInstanceKey: k(true),
      evaluationDate: d(),
      evaluationFailure: s(true),
      processDefinitionKey: k(true),
      processInstanceKey: k(true),
      result: s(),
      rootDecisionDefinitionKey: k(),
      rootProcessInstanceKey: k(true),
      state: s(),
      tenantId: s(),
      decisionRequirementsKey: internal(k(true)),
      evaluatedInputs: internal(j(true)),
      matchedRules: internal(j(true)),
    },
    sortable: [
      'businessId',
      'decisionDefinitionId',
      'decisionDefinitionKey',
      'decisionDefinitionName',
      'decisionDefinitionType',
      'decisionDefinitionVersion',
      'decisionEvaluationInstanceKey',
      'decisionEvaluationKey',
      'elementInstanceKey',
      'evaluationDate',
      'evaluationFailure',
      'processDefinitionKey',
      'processInstanceKey',
      'rootDecisionDefinitionKey',
      'state',
      'tenantId',
    ],
    text: ['decisionDefinitionName', 'decisionDefinitionId', 'evaluationFailure'],
  },
  // One traversal of a sequence flow, projected from the engine's sequenceFlow records.
  sequenceFlow: {
    key: 'flowKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      sequenceFlowId: s(),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      processDefinitionKey: k(true),
      processDefinitionId: s(true),
      elementId: s(),
      tenantId: s(),
      flowKey: internal(k()),
      takenAt: internal(d(true)),
      sourceElementInstanceKey: internal(k(true)),
    },
    sortable: ['flowKey', 'sequenceFlowId'],
    text: [],
  },
  // A message correlated to a subscription or a message start event, written by the correlation table on acknowledge
  // (or when an opened subscription drains a buffered message).
  correlatedMessageSubscription: {
    key: 'correlationId',
    keyType: 'key',
    fields: {
      businessId: s(true),
      correlationKey: s(true),
      correlationTime: d(),
      elementId: s(),
      elementInstanceKey: k(true),
      messageKey: k(),
      messageName: s(),
      partitionId: i(),
      processDefinitionId: s(),
      processDefinitionKey: k(true),
      processInstanceKey: k(),
      rootProcessInstanceKey: k(true),
      subscriptionKey: k(),
      tenantId: s(),
      correlationId: internal(k()),
    },
    sortable: [
      'businessId',
      'correlationKey',
      'correlationTime',
      'elementId',
      'elementInstanceKey',
      'messageKey',
      'messageName',
      'partitionId',
      'processDefinitionId',
      'processDefinitionKey',
      'processInstanceKey',
      'subscriptionKey',
      'tenantId',
    ],
    text: ['messageName', 'correlationKey'],
  },
  // One job transition, written by the job table (never by `apply` or `write`): the source of the job statistics.
  jobEvent: {
    key: 'eventKey',
    keyType: 'key',
    fields: {
      eventKey: k(),
      jobKey: k(),
      jobType: s(),
      worker: s(),
      kind: s(),
      at: d(),
      errorCode: s(true),
      errorMessage: s(true),
      tenantId: s(),
    },
    sortable: ['eventKey', 'at'],
    text: [],
  },
  // A deployed resource that is not a process, decision or form (Camunda generic resources, for example RPA scripts).
  resource: {
    key: 'resourceKey',
    keyType: 'key',
    fields: {
      resourceName: s(),
      version: i(),
      versionTag: s(true),
      resourceId: s(),
      tenantId: s(),
      resourceKey: k(),
      deploymentKey: internal(k(true)),
      content: payload(),
    },
    sortable: ['resourceKey', 'resourceName', 'resourceId', 'version', 'versionTag', 'deploymentKey', 'tenantId'],
    text: ['resourceName', 'resourceId'],
  },
  deployment: {
    key: 'deploymentKey',
    keyType: 'key',
    fields: {
      deploymentKey: k(),
      tenantId: s(),
      deployments: j(),
    },
    sortable: ['deploymentKey', 'tenantId'],
    text: [],
  },
  batchOperation: {
    key: 'batchOperationKey',
    keyType: 'key',
    fields: {
      batchOperationKey: k(),
      state: s(),
      batchOperationType: s(true),
      startDate: d(true),
      endDate: d(true),
      actorType: s(true),
      actorId: s(true),
      operationsTotalCount: i(),
      operationsFailedCount: i(),
      operationsCompletedCount: i(),
      errors: j(),
      tenantId: internal(s(true)),
    },
    sortable: ['batchOperationKey', 'batchOperationType', 'state', 'startDate', 'endDate', 'actorType', 'actorId'],
    text: ['batchOperationKey', 'batchOperationType', 'actorId'],
  },
  batchOperationItem: {
    key: 'batchOperationItemKey',
    keyType: 'key',
    fields: {
      operationType: s(),
      batchOperationKey: k(),
      itemKey: s(),
      processInstanceKey: k(true),
      rootProcessInstanceKey: k(true),
      state: s(),
      processedDate: d(true),
      errorMessage: s(true),
      batchOperationItemKey: internal(k()),
      tenantId: internal(s(true)),
    },
    sortable: ['batchOperationItemKey', 'batchOperationKey', 'itemKey', 'processInstanceKey', 'processedDate', 'state'],
    text: ['itemKey', 'errorMessage'],
  },
  // Audit log entries projected from entity lifecycle records (e.g. user tasks).
  auditLog: {
    key: 'auditLogKey',
    keyType: 'key',
    instanceField: 'processInstanceKey',
    fields: {
      auditLogKey: k(),
      entityKey: k(),
      entityType: s(),
      operationType: s(),
      category: s(),
      result: s(),
      timestamp: d(),
      actorType: s(true),
      actorId: s(true),
      tenantId: s(),
      tenantScope: s(true),
      batchOperationKey: k(true),
      batchOperationType: s(true),
      processDefinitionId: s(true),
      processDefinitionKey: k(true),
      processInstanceKey: k(true),
      rootProcessInstanceKey: k(true),
      elementInstanceKey: k(true),
      userTaskKey: k(true),
      jobKey: k(true),
      decisionRequirementsId: s(true),
      decisionRequirementsKey: k(true),
      decisionDefinitionId: s(true),
      decisionDefinitionKey: k(true),
      decisionEvaluationKey: k(true),
      deploymentKey: k(true),
      formKey: k(true),
      resourceKey: k(true),
      relatedEntityKey: s(true),
      relatedEntityType: s(true),
      entityDescription: s(true),
    },
    sortable: [
      'auditLogKey',
      'entityKey',
      'entityType',
      'operationType',
      'category',
      'result',
      'timestamp',
      'actorType',
      'actorId',
      'tenantId',
      'processDefinitionId',
      'processDefinitionKey',
      'processInstanceKey',
      'rootProcessInstanceKey',
      'elementInstanceKey',
      'userTaskKey',
    ],
    text: ['operationType', 'actorId', 'entityDescription'],
  },
} as const satisfies Record<string, EntitySpec>;

export type Entity = keyof typeof ENTITIES;
export const ENTITY_NAMES = Object.keys(ENTITIES) as Entity[];

type FieldValue<F> = F extends { readonly type: infer T; readonly nullable?: infer N }
  ?
      | (T extends 'key' | 'string' | 'date' | 'value' ? string : T extends 'int' ? number : T extends 'bool' ? boolean : T extends 'list' ? readonly string[] : unknown)
      | ([N] extends [true] ? null : never)
  : never;

type Fields<E extends Entity> = (typeof ENTITIES)[E]['fields'];
type InternalNames<E extends Entity> = { [N in keyof Fields<E>]: Fields<E>[N] extends { internal: true } ? N : never }[keyof Fields<E>];
type PublicNames<E extends Entity> = Exclude<keyof Fields<E>, InternalNames<E>>;

/** A stored row: every public field, internal fields optional. */
export type EntityRow<E extends Entity> = { readonly [N in PublicNames<E>]: FieldValue<Fields<E>[N]> } & {
  readonly [N in InternalNames<E>]?: FieldValue<Fields<E>[N]>;
};

export type FieldOf<E extends Entity> = keyof Fields<E> & string;

export function entitySpec(entity: Entity): EntitySpec {
  return ENTITIES[entity] as EntitySpec;
}

export function isEntity(value: unknown): value is Entity {
  return typeof value === 'string' && Object.hasOwn(ENTITIES, value);
}

/** The Camunda response item for a row: public fields in documented order, internal fields dropped. */
export function toCamundaItem<E extends Entity>(entity: E, row: EntityRow<E>): Record<string, unknown> {
  const spec = entitySpec(entity);
  const out: Record<string, unknown> = {};
  const source = row as Record<string, unknown>;
  for (const [name, field] of Object.entries(spec.fields)) if (!field.internal) out[name] = source[name] ?? (field.type === 'list' ? [] : null);
  return out;
}
