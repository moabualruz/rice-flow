// The `/v2` conformance scenarios. Each is self-contained: it creates what it reads, uses process ids of its own and
// filters searches to them, so recording order and shared state never matter. Empty-store scenarios come first.
import { entitySpec } from '@moabualruz/rice-flow-store';
import { RESOURCES, type ResourceSpec } from '../entities.js';
import type { Scenario, ScenarioStep } from './scenario.js';
import { RESOURCE_SCENARIOS } from './scenarios-forms-resources.js';
import { STATISTICS_SCENARIOS } from './scenarios-statistics.js';

const BPMN_NS = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"';

/** A one service task process: start, a job of `type`, end. */
export function serviceTaskProcess(id: string, type: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${BPMN_NS} id="defs-${id}" targetNamespace="http://rice-flow.test">
  <bpmn:process id="${id}" name="${id} process" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="work" name="Work">
      <bpmn:extensionElements><zeebe:taskDefinition type="${type}" retries="2" /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="work" />
    <bpmn:sequenceFlow id="f2" sourceRef="work" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>
`;
}

/** A process waiting on a message catch event correlated by `orderId`. */
export function messageProcess(id: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${BPMN_NS} id="defs-${id}" targetNamespace="http://rice-flow.test">
  <bpmn:message id="msg" name="${message}">
    <bpmn:extensionElements><zeebe:subscription correlationKey="=orderId" /></bpmn:extensionElements>
  </bpmn:message>
  <bpmn:process id="${id}" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:intermediateCatchEvent id="wait"><bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
      <bpmn:messageEventDefinition messageRef="msg" /></bpmn:intermediateCatchEvent>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="wait" />
    <bpmn:sequenceFlow id="f2" sourceRef="wait" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>
`;
}

/** A process with a root level conditional start event on `go`. */
export function conditionalStartProcess(id: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${BPMN_NS} id="defs-${id}" targetNamespace="http://rice-flow.test">
  <bpmn:process id="${id}" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing>
      <bpmn:conditionalEventDefinition id="cond"><bpmn:condition xsi:type="bpmn:tFormalExpression" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">=go = true</bpmn:condition></bpmn:conditionalEventDefinition>
    </bpmn:startEvent>
    <bpmn:endEvent id="end"><bpmn:incoming>f1</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>
`;
}

/** A user task process. */
export function userTaskProcess(id: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${BPMN_NS} id="defs-${id}" targetNamespace="http://rice-flow.test">
  <bpmn:process id="${id}" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="approve" name="Approve">
      <bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:userTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="approve" />
    <bpmn:sequenceFlow id="f2" sourceRef="approve" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>
`;
}

/** A UNIQUE decision table over one number input. */
export function decisionTable(id: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="drg-${id}" name="${id} requirements" namespace="http://rice-flow.test">
  <decision id="${id}" name="${id} decision">
    <decisionTable id="table-${id}" hitPolicy="UNIQUE">
      <input id="in1" label="Amount"><inputExpression id="ie1" typeRef="number"><text>amount</text></inputExpression></input>
      <output id="out1" name="tier" typeRef="string" />
      <rule id="r1"><inputEntry id="r1i"><text>&lt; 100</text></inputEntry><outputEntry id="r1o"><text>"small"</text></outputEntry></rule>
      <rule id="r2"><inputEntry id="r2i"><text>&gt;= 100</text></inputEntry><outputEntry id="r2o"><text>"large"</text></outputEntry></rule>
    </decisionTable>
  </decision>
</definitions>
`;
}

/** A filter value of the field's store type that matches nothing; enum fields get a value outside every enum, so the recording lists the enum. */
function probeValue(resource: ResourceSpec, field: string): unknown {
  if (resource.keyFields.includes(field)) return '1';
  switch (entitySpec(resource.entity).fields[field]?.type) {
    case 'int':
      return 987654;
    case 'bool':
      return false;
    case 'date':
      return '2000-01-01T00:00:00.000Z';
    default:
      return 'rf-probe-none';
  }
}

const deploy = (name: string, filename: string, content: string, capture: Record<string, string>): ScenarioStep => ({
  name,
  method: 'POST',
  path: '/v2/deployments',
  multipart: [{ name: 'resources', filename, contentType: 'application/octet-stream', content }],
  capture,
});

const ENTITY_GETS: readonly [string, string][] = [
  ['process-instances', 'process instance'],
  ['process-definitions', 'process definition'],
  ['element-instances', 'element instance'],
  ['user-tasks', 'user task'],
  ['variables', 'variable'],
  ['incidents', 'incident'],
  ['decision-definitions', 'decision definition'],
  ['decision-instances', 'decision instance'],
  ['decision-requirements', 'decision requirements'],
];

const SEARCHES = [
  'process-instances',
  'process-definitions',
  'element-instances',
  'user-tasks',
  'variables',
  'incidents',
  'jobs',
  'decision-definitions',
  'decision-instances',
  'decision-requirements',
  'message-subscriptions',
];

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'routing-errors',
    description: 'Unknown paths, unsupported methods, malformed JSON and unparsable path keys.',
    requires: ['http'],
    steps: [
      { name: 'unknown path', method: 'POST', path: '/v2/nowhere', body: {} },
      { name: 'unsupported method', method: 'DELETE', path: '/v2/process-instances/1' },
      { name: 'malformed json', method: 'POST', path: '/v2/process-instances/search', rawBody: 'not json' },
      { name: 'path key not numeric', method: 'GET', path: '/v2/process-instances/abc' },
    ],
  },
  {
    id: 'get-not-found',
    description: 'Get by key of a missing entity, for every entity with a get endpoint.',
    requires: ['store'],
    steps: ENTITY_GETS.map(([path, what]) => ({ name: `missing ${what}`, method: 'GET' as const, path: `/v2/${path}/1` })),
  },
  {
    id: 'search-empty',
    description: 'Every search endpoint over an empty store, with and without a body.',
    requires: ['store'],
    steps: SEARCHES.flatMap((entity) => [
      { name: `${entity} no body`, method: 'POST' as const, path: `/v2/${entity}/search` },
      { name: `${entity} empty body`, method: 'POST' as const, path: `/v2/${entity}/search`, body: {} },
    ]),
  },
  {
    id: 'search-validation',
    description: 'Search request validation: page, sort and filter errors.',
    requires: ['http'],
    steps: [
      { name: 'negative limit', method: 'POST', path: '/v2/process-instances/search', body: { page: { limit: -1 } } },
      { name: 'negative from', method: 'POST', path: '/v2/process-instances/search', body: { page: { from: -1 } } },
      { name: 'unknown sort field', method: 'POST', path: '/v2/process-instances/search', body: { sort: [{ field: 'nope' }] } },
      { name: 'unknown sort order', method: 'POST', path: '/v2/process-instances/search', body: { sort: [{ field: 'state', order: 'sideways' }] } },
      { name: 'key filter not numeric', method: 'POST', path: '/v2/process-instances/search', body: { filter: { processInstanceKey: 'x' } } },
      { name: 'unknown filter property', method: 'POST', path: '/v2/process-instances/search', body: { filter: { bogus: 1 } } },
      { name: 'unknown top level property', method: 'POST', path: '/v2/process-instances/search', body: { bogus: 1 } },
      { name: 'unknown state value', method: 'POST', path: '/v2/process-instances/search', body: { filter: { state: 'SLEEPING' } } },
      { name: 'after and before together', method: 'POST', path: '/v2/process-instances/search', body: { page: { after: 'a', before: 'b' } } },
      { name: 'invalid cursor', method: 'POST', path: '/v2/process-instances/search', body: { page: { after: 'not-a-cursor' } } },
      { name: 'huge limit', method: 'POST', path: '/v2/process-instances/search', body: { page: { limit: 100000 } } },
    ],
  },
  {
    id: 'search-sort-fields',
    description: 'The sortable fields of every search endpoint (from the enum error) and an unknown filter property.',
    requires: ['http'],
    steps: SEARCHES.flatMap((entity) => [
      { name: `${entity} unknown sort field`, method: 'POST' as const, path: `/v2/${entity}/search`, body: { sort: [{ field: 'rfNope' }] } },
      { name: `${entity} unknown filter property`, method: 'POST' as const, path: `/v2/${entity}/search`, body: { filter: { rfNope: 1 } } },
    ]),
  },
  {
    id: 'create-instance-validation',
    description: 'Process instance creation validation.',
    requires: ['http'],
    steps: [
      { name: 'no definition', method: 'POST', path: '/v2/process-instances', body: {} },
      { name: 'both id and key', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'a', processDefinitionKey: '1' } },
      { name: 'key not numeric', method: 'POST', path: '/v2/process-instances', body: { processDefinitionKey: 'abc' } },
      { name: 'variables not an object', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'a', variables: [1] } },
    ],
  },
  {
    id: 'job-lifecycle',
    description: 'Deploy a service task process, start it, activate, complete, and see the instance complete.',
    requires: ['engine', 'store'],
    steps: [
      deploy('deploy', 'rf-job.bpmn', serviceTaskProcess('rf-job', 'rf-job-work'), {
        deploymentKey: '/deploymentKey',
        processDefinitionKey: '/deployments/0/processDefinition/processDefinitionKey',
      }),
      {
        name: 'create instance',
        method: 'POST',
        path: '/v2/process-instances',
        body: { processDefinitionId: 'rf-job', variables: { orderId: 'o-1', amount: 5 } },
        capture: { processInstanceKey: '/processInstanceKey' },
      },
      {
        name: 'activate',
        method: 'POST',
        path: '/v2/jobs/activation',
        body: { type: 'rf-job-work', worker: 'rf-worker', timeout: 60000, maxJobsToActivate: 5, requestTimeout: 5000 },
        capture: { jobKey: '/jobs/0/jobKey', elementInstanceKey: '/jobs/0/elementInstanceKey' },
        until: { pointer: '/jobs', minItems: 1 },
      },
      { name: 'complete', method: 'POST', path: '/v2/jobs/{{jobKey}}/completion', body: { variables: { done: true } } },
      { name: 'complete again', method: 'POST', path: '/v2/jobs/{{jobKey}}/completion', body: {} },
      {
        name: 'instance completed',
        method: 'GET',
        path: '/v2/process-instances/{{processInstanceKey}}',
        until: { pointer: '/state', equals: 'COMPLETED' },
      },
      {
        name: 'search the instance',
        method: 'POST',
        path: '/v2/process-instances/search',
        body: { filter: { processDefinitionId: 'rf-job' } },
        until: { pointer: '/items/0/state', equals: 'COMPLETED' },
      },
      { name: 'definition', method: 'GET', path: '/v2/process-definitions/{{processDefinitionKey}}' },
      { name: 'definition xml', method: 'GET', path: '/v2/process-definitions/{{processDefinitionKey}}/xml' },
      {
        name: 'variables of the instance',
        method: 'POST',
        path: '/v2/variables/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' }, sort: [{ field: 'name' }] },
        until: { pointer: '/items', minItems: 3 },
      },
      {
        name: 'element instances',
        method: 'POST',
        path: '/v2/element-instances/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' }, sort: [{ field: 'startDate' }] },
        until: { pointer: '/items', minItems: 3 },
      },
      {
        name: 'jobs of the instance',
        method: 'POST',
        path: '/v2/jobs/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' } },
        until: { pointer: '/items/0/state', equals: 'COMPLETED' },
      },
    ],
  },
  {
    id: 'job-failure-incident',
    description: 'A job failed without retries raises an incident; resolving it after raising retries lets the job run again.',
    requires: ['engine', 'store'],
    steps: [
      deploy('deploy', 'rf-fail.bpmn', serviceTaskProcess('rf-fail', 'rf-fail-work'), { processDefinitionKey: '/deployments/0/processDefinition/processDefinitionKey' }),
      { name: 'create instance', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-fail' }, capture: { processInstanceKey: '/processInstanceKey' } },
      {
        name: 'activate',
        method: 'POST',
        path: '/v2/jobs/activation',
        body: { type: 'rf-fail-work', worker: 'rf-worker', timeout: 60000, maxJobsToActivate: 1 },
        capture: { jobKey: '/jobs/0/jobKey' },
        until: { pointer: '/jobs', minItems: 1 },
      },
      { name: 'fail without retries', method: 'POST', path: '/v2/jobs/{{jobKey}}/failure', body: { retries: 0, errorMessage: 'boom' } },
      {
        name: 'incident search',
        method: 'POST',
        path: '/v2/incidents/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' } },
        capture: { incidentKey: '/items/0/incidentKey' },
        until: { pointer: '/items', minItems: 1 },
      },
      { name: 'incident', method: 'GET', path: '/v2/incidents/{{incidentKey}}' },
      { name: 'raise retries', method: 'PATCH', path: '/v2/jobs/{{jobKey}}', body: { changeset: { retries: 1 } } },
      { name: 'resolve', method: 'POST', path: '/v2/incidents/{{incidentKey}}/resolution' },
      { name: 'cancel', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/cancellation' },
      { name: 'cancel again', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/cancellation' },
    ],
  },
  {
    id: 'job-validation',
    description: 'Job endpoint validation.',
    requires: ['http'],
    steps: [
      { name: 'activation without type', method: 'POST', path: '/v2/jobs/activation', body: { timeout: 1000, maxJobsToActivate: 1 } },
      { name: 'activation without timeout', method: 'POST', path: '/v2/jobs/activation', body: { type: 't', maxJobsToActivate: 1 } },
      { name: 'activation zero jobs', method: 'POST', path: '/v2/jobs/activation', body: { type: 't', timeout: 1000, maxJobsToActivate: 0 } },
      { name: 'throw error without code', method: 'POST', path: '/v2/jobs/1/error', body: {} },
    ],
  },
  {
    id: 'binding-validation',
    description: 'Request binding and validation texts: missing required fields, coercion of scalars, operators and content types.',
    requires: ['http', 'store'],
    steps: [
      { name: 'assign without assignee', method: 'POST', path: '/v2/user-tasks/1/assignment', body: {} },
      { name: 'pin clock without timestamp', method: 'PUT', path: '/v2/clock', body: {} },
      { name: 'correlate without name', method: 'POST', path: '/v2/messages/correlation', body: { correlationKey: 'x' } },
      { name: 'evaluate with id and key', method: 'POST', path: '/v2/decision-definitions/evaluation', body: { decisionDefinitionId: 'a', decisionDefinitionKey: '1' } },
      { name: 'evaluate key not numeric', method: 'POST', path: '/v2/decision-definitions/evaluation', body: { decisionDefinitionKey: 'abc' } },
      { name: 'deployment as json', method: 'POST', path: '/v2/deployments', body: {} },
      { name: 'activation without max jobs', method: 'POST', path: '/v2/jobs/activation', body: { type: 't', timeout: 1000 } },
      { name: 'activation negative max jobs', method: 'POST', path: '/v2/jobs/activation', body: { type: 't', timeout: 1000, maxJobsToActivate: -3 } },
      { name: 'limit as numeric string', method: 'POST', path: '/v2/process-instances/search', body: { page: { limit: '5' } } },
      { name: 'limit as text', method: 'POST', path: '/v2/process-instances/search', body: { page: { limit: 'abc' } } },
      { name: 'version filter as string', method: 'POST', path: '/v2/process-instances/search', body: { filter: { processDefinitionVersion: '1' } } },
      { name: 'id filter as number', method: 'POST', path: '/v2/process-instances/search', body: { filter: { processDefinitionId: 7 } } },
      { name: 'state filter as number', method: 'POST', path: '/v2/process-instances/search', body: { filter: { state: 5 } } },
      { name: 'unknown filter operator', method: 'POST', path: '/v2/process-instances/search', body: { filter: { state: { $foo: 'ACTIVE' } } } },
      { name: 'in operator not a list', method: 'POST', path: '/v2/process-instances/search', body: { filter: { processDefinitionId: { $in: 'a' } } } },
      { name: 'lower case sort order', method: 'POST', path: '/v2/process-instances/search', body: { sort: [{ field: 'state', order: 'asc' }] } },
      { name: 'sort not a list', method: 'POST', path: '/v2/process-instances/search', body: { sort: { field: 'state' } } },
      { name: 'create with text version', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'a', processDefinitionVersion: 'x' } },
    ],
  },
  {
    id: 'request-fields',
    description:
      'Every optional request property the gateway binds, each sent alone beside a missing required one, so the recording shows Camunda binds it (validation error) rather than refusing it (cannot be parsed).',
    requires: ['http'],
    steps: [
      ...(
        [
          ['operationReference', 1],
          ['startInstructions', [{ elementId: 'x' }]],
          ['runtimeInstructions', []],
          ['awaitCompletion', false],
          ['fetchVariables', []],
          ['requestTimeout', 1],
          ['tags', []],
          ['businessId', 'b'],
          ['processDefinitionVersion', 1],
          ['tenantId', '<default>'],
          ['variables', {}],
        ] as const
      ).map(([field, value]) => ({ name: `create ${field}`, method: 'POST' as const, path: '/v2/process-instances', body: { [field]: value } })),
      ...(
        [
          ['worker', 'w'],
          ['fetchVariable', []],
          ['requestTimeout', 1],
          ['tenantIds', ['<default>']],
          ['tenantFilter', 'PROVIDED'],
          ['timeout', 1000],
          ['maxJobsToActivate', 1],
        ] as const
      ).map(([field, value]) => ({ name: `activate ${field}`, method: 'POST' as const, path: '/v2/jobs/activation', body: { [field]: value } })),
      ...(
        [
          ['correlationKey', 'k'],
          ['timeToLive', 1],
          ['messageId', 'm'],
          ['variables', {}],
          ['tenantId', '<default>'],
        ] as const
      ).map(([field, value]) => ({ name: `publish ${field}`, method: 'POST' as const, path: '/v2/messages/publication', body: { [field]: value } })),
      ...(
        [
          ['correlationKey', 'k'],
          ['variables', {}],
          ['tenantId', '<default>'],
        ] as const
      ).map(([field, value]) => ({ name: `correlate ${field}`, method: 'POST' as const, path: '/v2/messages/correlation', body: { [field]: value } })),
      ...(
        [
          ['variables', {}],
          ['tenantId', '<default>'],
        ] as const
      ).map(([field, value]) => ({ name: `broadcast ${field}`, method: 'POST' as const, path: '/v2/signals/broadcast', body: { [field]: value } })),
      ...(
        [
          ['allowOverride', true],
          ['action', 'assign'],
        ] as const
      ).map(([field, value]) => ({ name: `assign ${field}`, method: 'POST' as const, path: '/v2/user-tasks/1/assignment', body: { [field]: value } })),
      ...(
        [
          ['variables', {}],
          ['tenantId', '<default>'],
        ] as const
      ).map(([field, value]) => ({ name: `evaluate ${field}`, method: 'POST' as const, path: '/v2/decision-definitions/evaluation', body: { [field]: value } })),
      ...(
        [
          ['errorMessage', 'e'],
          ['variables', {}],
        ] as const
      ).map(([field, value]) => ({ name: `throw error ${field}`, method: 'POST' as const, path: '/v2/jobs/1/error', body: { [field]: value } })),
    ],
  },
  {
    id: 'search-filter-fields',
    description: 'Every item field and filter extra as a filter property, per search endpoint, with a value of its type: the recording shows which Camunda accepts.',
    requires: ['http', 'store'],
    steps: RESOURCES.flatMap((resource) =>
      [...resource.fields, ...(resource.filterExtras ?? [])].map((field) => ({
        name: `${resource.segment} filter ${field}`,
        method: 'POST' as const,
        path: `/v2/${resource.segment}/search`,
        body: { filter: { [field]: probeValue(resource, field) } },
      })),
    ),
  },
  {
    id: 'request-fields-engine',
    description: 'Optional properties of key-addressed commands, on keys that do not exist: a NOT_FOUND rejection proves Camunda bound the body.',
    requires: ['engine'],
    steps: [
      { name: 'complete job variables', method: 'POST', path: '/v2/jobs/1/completion', body: { variables: {} } },
      { name: 'complete job result', method: 'POST', path: '/v2/jobs/1/completion', body: { result: {} } },
      { name: 'fail job fields', method: 'POST', path: '/v2/jobs/1/failure', body: { retries: 0, errorMessage: 'e', retryBackOff: 0, variables: {} } },
      { name: 'update job changeset', method: 'PATCH', path: '/v2/jobs/1', body: { changeset: { retries: 1, timeout: 1000, priority: 1 } } },
      { name: 'update job operation reference', method: 'PATCH', path: '/v2/jobs/1', body: { changeset: {}, operationReference: 1 } },
      { name: 'complete user task fields', method: 'POST', path: '/v2/user-tasks/1/completion', body: { variables: {}, action: 'complete' } },
      { name: 'update user task fields', method: 'PATCH', path: '/v2/user-tasks/1', body: { changeset: {}, action: 'update' } },
      { name: 'cancel operation reference', method: 'POST', path: '/v2/process-instances/1/cancellation', body: { operationReference: 1 } },
      { name: 'resolve operation reference', method: 'POST', path: '/v2/incidents/1/resolution', body: { operationReference: 1 } },
    ],
  },
  {
    id: 'instance-operations-binding',
    description: 'Request properties of the process instance operations and set-variables, probed on missing keys.',
    requires: ['engine'],
    steps: [
      ...(
        [
          ['suspension', {}],
          ['suspension', { operationReference: 1 }],
          ['suspension', { rfNope: 1 }],
          ['resumption', { operationReference: 1 }],
          ['resumption', { rfNope: 1 }],
          ['deletion', { operationReference: 1 }],
          ['deletion', { rfNope: 1 }],
          ['business-id-assignment', {}],
          ['business-id-assignment', { businessId: 'b-1' }],
          ['business-id-assignment', { businessId: 'b-1', operationReference: 1 }],
          ['business-id-assignment', { rfNope: 1 }],
          ['incident-resolution', { operationReference: 1 }],
          ['incident-resolution', { rfNope: 1 }],
        ] as const
      ).map(([op, body], index) => ({ name: `${op} ${index} ${JSON.stringify(body)}`, method: 'POST' as const, path: `/v2/process-instances/1/${op}`, body })),
      { name: 'set variables empty', method: 'PUT', path: '/v2/element-instances/1/variables', body: {} },
      { name: 'set variables unknown', method: 'PUT', path: '/v2/element-instances/1/variables', body: { variables: { a: 1 }, rfNope: 1 } },
      { name: 'set variables not a map', method: 'PUT', path: '/v2/element-instances/1/variables', body: { variables: [1] } },
    ],
  },
  {
    id: 'instance-operations',
    description: 'Suspend, resume, set variables, assign a business id, resolve incidents, cancel and delete a running instance.',
    requires: ['engine', 'store'],
    steps: [
      deploy('deploy', 'rf-ops.bpmn', serviceTaskProcess('rf-ops', 'rf-ops-work'), {}),
      {
        name: 'create instance',
        method: 'POST',
        path: '/v2/process-instances',
        body: { processDefinitionId: 'rf-ops', variables: { n: 1 } },
        capture: { processInstanceKey: '/processInstanceKey' },
      },
      { name: 'resume while active', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/resumption' },
      { name: 'suspend', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/suspension' },
      { name: 'suspend again', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/suspension' },
      { name: 'suspended state', method: 'GET', path: '/v2/process-instances/{{processInstanceKey}}', until: { pointer: '/state', equals: 'SUSPENDED' } },
      { name: 'resume', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/resumption' },
      { name: 'active state', method: 'GET', path: '/v2/process-instances/{{processInstanceKey}}', until: { pointer: '/state', equals: 'ACTIVE' } },
      { name: 'delete while active', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/deletion' },
      { name: 'set variables', method: 'PUT', path: '/v2/element-instances/{{processInstanceKey}}/variables', body: { variables: { n: 2, m: 'x' } } },
      { name: 'set variables local', method: 'PUT', path: '/v2/element-instances/{{processInstanceKey}}/variables', body: { variables: { l: 1 }, local: true } },
      { name: 'set variables reference', method: 'PUT', path: '/v2/element-instances/{{processInstanceKey}}/variables', body: { variables: { r: 1 }, operationReference: 1 } },
      { name: 'resolve incidents malformed body', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/incident-resolution', rawBody: 'not json' },
      {
        name: 'variables after set',
        method: 'POST',
        path: '/v2/variables/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' }, sort: [{ field: 'name' }] },
        until: { pointer: '/items', minItems: 5 },
      },
      { name: 'assign business id', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/business-id-assignment', body: { businessId: 'rf-b-1' } },
      { name: 'assign same business id', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/business-id-assignment', body: { businessId: 'rf-b-1' } },
      { name: 'assign other business id', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/business-id-assignment', body: { businessId: 'rf-b-2' } },
      { name: 'resolve incidents', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/incident-resolution', capture: { batchOperationKey: '/batchOperationKey' } },
      { name: 'cancel', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/cancellation' },
      { name: 'terminated state', method: 'GET', path: '/v2/process-instances/{{processInstanceKey}}', until: { pointer: '/state', equals: 'TERMINATED' } },
      { name: 'delete', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/deletion' },
      { name: 'delete again', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/deletion' },
    ],
  },
  {
    id: 'cluster-status',
    description: 'The physical tenant status and the cluster topology of a healthy single-broker cluster.',
    requires: ['cluster'],
    steps: [
      { name: 'status', method: 'GET', path: '/v2/status' },
      { name: 'topology', method: 'GET', path: '/v2/topology' },
    ],
  },
  {
    id: 'expression-evaluation',
    description: 'FEEL expression evaluation: result types, variables, errors and request properties.',
    requires: ['feel'],
    steps: [
      ...(
        [
          ['number', '=1+1'],
          ['without equals sign', '1+1'],
          ['string', '="a" + "b"'],
          ['decimal', '=0.1 + 0.2'],
          ['list', '=[1, 2, 3]'],
          ['context', '={a: 1, b: "x"}'],
          ['null', '=null'],
          ['boolean', '=1 < 2'],
          ['date', '=date("2020-01-31")'],
          ['date time', '=date and time("2020-01-31T10:00:00Z")'],
          ['duration', '=duration("P1DT2H")'],
          ['unknown variable', '=x'],
          ['syntax error', '=1 +'],
          ['function error', '=substring("abc", "x")'],
          ['empty expression', ''],
        ] as const
      ).map(([name, expression]) => ({ name, method: 'POST' as const, path: '/v2/expression/evaluation', body: { expression } })),
      { name: 'missing expression', method: 'POST', path: '/v2/expression/evaluation', body: {} },
      { name: 'variables property', method: 'POST', path: '/v2/expression/evaluation', body: { expression: '=x * 2', variables: { x: 21 } } },
      { name: 'tenant id property', method: 'POST', path: '/v2/expression/evaluation', body: { expression: '=1', tenantId: '<default>' } },
      { name: 'scope key of a missing instance', method: 'POST', path: '/v2/expression/evaluation', body: { expression: '=1', scopeKey: '1' } },
      { name: 'unknown property', method: 'POST', path: '/v2/expression/evaluation', body: { expression: '=1', rfNope: 1 } },
    ],
  },
  {
    id: 'expression-scope',
    description: 'Expression evaluation in the variable scope of a running process instance.',
    requires: ['engine', 'feel', 'store'],
    steps: [
      deploy('deploy', 'rf-expr.bpmn', serviceTaskProcess('rf-expr', 'rf-expr-work'), {}),
      {
        name: 'create instance',
        method: 'POST',
        path: '/v2/process-instances',
        body: { processDefinitionId: 'rf-expr', variables: { n: 20, s: 'hi' } },
        capture: { processInstanceKey: '/processInstanceKey' },
      },
      { name: 'instance visible', method: 'GET', path: '/v2/process-instances/{{processInstanceKey}}', until: { pointer: '/state', equals: 'ACTIVE' } },
      { name: 'scoped evaluation', method: 'POST', path: '/v2/expression/evaluation', body: { expression: '=n + 1', scopeKey: '{{processInstanceKey}}' } },
      { name: 'scoped string', method: 'POST', path: '/v2/expression/evaluation', body: { expression: '=s + "!"', scopeKey: '{{processInstanceKey}}' } },
      { name: 'cancel', method: 'POST', path: '/v2/process-instances/{{processInstanceKey}}/cancellation' },
    ],
  },
  {
    id: 'conditional-evaluation',
    description: 'Root level conditional start events: binding, no match, and a match that starts an instance.',
    requires: ['engine', 'feel', 'store'],
    steps: [
      { name: 'empty body', method: 'POST', path: '/v2/conditionals/evaluation', body: {} },
      { name: 'variables only, nothing deployed', method: 'POST', path: '/v2/conditionals/evaluation', body: { variables: { go: true } } },
      { name: 'unknown property', method: 'POST', path: '/v2/conditionals/evaluation', body: { variables: { go: true }, rfNope: 1 } },
      { name: 'missing definition key', method: 'POST', path: '/v2/conditionals/evaluation', body: { variables: { go: true }, processDefinitionKey: '1' } },
      deploy('deploy', 'rf-cond.bpmn', conditionalStartProcess('rf-cond'), { processDefinitionKey: '/deployments/0/processDefinition/processDefinitionKey' }),
      { name: 'no match', method: 'POST', path: '/v2/conditionals/evaluation', body: { variables: { go: false } } },
      { name: 'match', method: 'POST', path: '/v2/conditionals/evaluation', body: { variables: { go: true }, tenantId: '<default>' } },
      { name: 'match by definition key', method: 'POST', path: '/v2/conditionals/evaluation', body: { variables: { go: true }, processDefinitionKey: '{{processDefinitionKey}}' } },
    ],
  },
  {
    id: 'engine-rejections',
    description: 'Engine rejections of commands on entities that do not exist.',
    requires: ['engine'],
    steps: [
      { name: 'unknown definition id', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-missing-process' } },
      { name: 'complete missing job', method: 'POST', path: '/v2/jobs/1/completion', body: {} },
      { name: 'fail missing job', method: 'POST', path: '/v2/jobs/1/failure', body: { retries: 0 } },
      { name: 'throw error on missing job', method: 'POST', path: '/v2/jobs/1/error', body: { errorCode: 'E1' } },
    ],
  },
  {
    id: 'job-activation-empty',
    description: 'Activation of a type nobody created answers no jobs after the request timeout.',
    requires: ['engine'],
    steps: [{ name: 'activate', method: 'POST', path: '/v2/jobs/activation', body: { type: 'rf-nobody', timeout: 1000, maxJobsToActivate: 1, requestTimeout: 200 } }],
  },
  {
    id: 'message-correlation',
    description: 'Publish buffers, correlate delivers to a waiting instance, correlate without a subscriber is rejected.',
    requires: ['engine', 'store'],
    steps: [
      deploy('deploy', 'rf-msg.bpmn', messageProcess('rf-msg', 'rf-order-paid'), {}),
      {
        name: 'create instance',
        method: 'POST',
        path: '/v2/process-instances',
        body: { processDefinitionId: 'rf-msg', variables: { orderId: 'o-7' } },
        capture: { processInstanceKey: '/processInstanceKey' },
      },
      {
        name: 'subscription',
        method: 'POST',
        path: '/v2/message-subscriptions/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' } },
        until: { pointer: '/items', minItems: 1 },
      },
      {
        name: 'correlate',
        method: 'POST',
        path: '/v2/messages/correlation',
        body: { name: 'rf-order-paid', correlationKey: 'o-7', variables: { paid: true } },
        capture: { messageKey: '/messageKey' },
      },
      { name: 'correlate without subscriber', method: 'POST', path: '/v2/messages/correlation', body: { name: 'rf-order-paid', correlationKey: 'o-none' } },
      {
        name: 'publish',
        method: 'POST',
        path: '/v2/messages/publication',
        body: { name: 'rf-order-paid', correlationKey: 'o-8', timeToLive: 60000, messageId: 'rf-m-1' },
        capture: { publishedKey: '/messageKey' },
      },
      {
        name: 'publish duplicate id',
        method: 'POST',
        path: '/v2/messages/publication',
        body: { name: 'rf-order-paid', correlationKey: 'o-8', timeToLive: 60000, messageId: 'rf-m-1' },
      },
      { name: 'publish without name', method: 'POST', path: '/v2/messages/publication', body: { correlationKey: 'o-8' } },
      { name: 'instance completed', method: 'GET', path: '/v2/process-instances/{{processInstanceKey}}', until: { pointer: '/state', equals: 'COMPLETED' } },
    ],
  },
  {
    id: 'signal-broadcast',
    description: 'Broadcast a signal nobody waits for, and the validation error without a name.',
    requires: ['engine'],
    steps: [
      { name: 'broadcast', method: 'POST', path: '/v2/signals/broadcast', body: { signalName: 'rf-nobody', variables: { a: 1 } }, capture: { signalKey: '/signalKey' } },
      { name: 'broadcast without name', method: 'POST', path: '/v2/signals/broadcast', body: {} },
    ],
  },
  {
    id: 'user-task-lifecycle',
    description: 'A user task is searched, assigned, unassigned, completed.',
    requires: ['engine', 'store'],
    steps: [
      deploy('deploy', 'rf-user.bpmn', userTaskProcess('rf-user'), {}),
      { name: 'create instance', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-user' }, capture: { processInstanceKey: '/processInstanceKey' } },
      {
        name: 'search task',
        method: 'POST',
        path: '/v2/user-tasks/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}' } },
        capture: { userTaskKey: '/items/0/userTaskKey' },
        until: { pointer: '/items', minItems: 1 },
      },
      { name: 'get task', method: 'GET', path: '/v2/user-tasks/{{userTaskKey}}' },
      { name: 'assign', method: 'POST', path: '/v2/user-tasks/{{userTaskKey}}/assignment', body: { assignee: 'demo' } },
      { name: 'unassign', method: 'DELETE', path: '/v2/user-tasks/{{userTaskKey}}/assignee' },
      { name: 'complete', method: 'POST', path: '/v2/user-tasks/{{userTaskKey}}/completion', body: { variables: { approved: true } } },
      { name: 'complete again', method: 'POST', path: '/v2/user-tasks/{{userTaskKey}}/completion', body: {} },
      { name: 'instance completed', method: 'GET', path: '/v2/process-instances/{{processInstanceKey}}', until: { pointer: '/state', equals: 'COMPLETED' } },
    ],
  },
  {
    id: 'decision-evaluation',
    description: 'Deploy a decision table and evaluate it by id, then evaluate a missing decision.',
    requires: ['engine', 'decisions', 'store'],
    steps: [
      deploy('deploy', 'rf-tier.dmn', decisionTable('rf-tier'), { decisionDefinitionKey: '/deployments/0/decisionDefinition/decisionDefinitionKey' }),
      { name: 'evaluate', method: 'POST', path: '/v2/decision-definitions/evaluation', body: { decisionDefinitionId: 'rf-tier', variables: { amount: 150 } } },
      { name: 'evaluate missing', method: 'POST', path: '/v2/decision-definitions/evaluation', body: { decisionDefinitionId: 'rf-missing-decision', variables: {} } },
      { name: 'evaluate without decision', method: 'POST', path: '/v2/decision-definitions/evaluation', body: { variables: {} } },
      { name: 'decision definition', method: 'GET', path: '/v2/decision-definitions/{{decisionDefinitionKey}}', until: { pointer: '/decisionDefinitionId', equals: 'rf-tier' } },
    ],
  },
  {
    id: 'deployment-validation',
    description: 'Deployment errors: no resources and an unparsable BPMN file.',
    requires: ['engine'],
    steps: [
      { name: 'no resources', method: 'POST', path: '/v2/deployments', multipart: [{ name: 'tenantId', content: '<default>' }] },
      { name: 'broken bpmn', method: 'POST', path: '/v2/deployments', multipart: [{ name: 'resources', filename: 'broken.bpmn', content: '<definitions>' }] },
    ],
  },
  // Scenarios of the U10/U12 endpoints (statistics, call hierarchy, forms, resources, definition deletion).
  ...STATISTICS_SCENARIOS,
  ...RESOURCE_SCENARIOS,
];
