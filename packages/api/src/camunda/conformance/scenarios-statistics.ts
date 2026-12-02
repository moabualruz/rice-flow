// Golden scenarios for the statistics endpoints (U10 item 1) and the call hierarchy (item 2, part 1), in the U15 harness
// format (packages/api/src/camunda/conformance/scenario.ts). For the U15/U16 agent to add to SCENARIOS and record
// against Camunda 8.10 once Docker is back. The PROVISIONAL choices in runtime-services/src/statistics.ts and
// history.ts are each settled by a step here (named in the comments).
import type { Scenario } from './scenario.js';

const ns = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"';

const JOBS = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${ns} id="d" targetNamespace="http://example.org/rice-flow">
  <bpmn:process id="rf-stats" name="Stats" isExecutable="true">
    <bpmn:startEvent id="s"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="work"><bpmn:extensionElements><zeebe:taskDefinition type="rf-stats-work" retries="1" /></bpmn:extensionElements><bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:intermediateCatchEvent id="wait"><bpmn:incoming>f2</bpmn:incoming><bpmn:outgoing>f3</bpmn:outgoing><bpmn:messageEventDefinition messageRef="m" /></bpmn:intermediateCatchEvent>
    <bpmn:endEvent id="e"><bpmn:incoming>f3</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="work" />
    <bpmn:sequenceFlow id="f2" sourceRef="work" targetRef="wait" />
    <bpmn:sequenceFlow id="f3" sourceRef="wait" targetRef="e" />
  </bpmn:process>
  <bpmn:message id="m" name="rf-stats-go"><bpmn:extensionElements><zeebe:subscription correlationKey="=&quot;k&quot;" /></bpmn:extensionElements></bpmn:message>
</bpmn:definitions>`;

const CHILD = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${ns} id="d" targetNamespace="http://example.org/rice-flow">
  <bpmn:process id="rf-child" name="Child" isExecutable="true">
    <bpmn:startEvent id="s"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="hold"><bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements><bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing></bpmn:userTask>
    <bpmn:endEvent id="e"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="hold" />
    <bpmn:sequenceFlow id="f2" sourceRef="hold" targetRef="e" />
  </bpmn:process>
  <bpmn:process id="rf-parent" name="Parent" isExecutable="true">
    <bpmn:startEvent id="ps"><bpmn:outgoing>p1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:callActivity id="call"><bpmn:extensionElements><zeebe:calledElement processId="rf-child" /></bpmn:extensionElements><bpmn:incoming>p1</bpmn:incoming><bpmn:outgoing>p2</bpmn:outgoing></bpmn:callActivity>
    <bpmn:endEvent id="pe"><bpmn:incoming>p2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="p1" sourceRef="ps" targetRef="call" />
    <bpmn:sequenceFlow id="p2" sourceRef="call" targetRef="pe" />
  </bpmn:process>
</bpmn:definitions>`;

const range = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };

export const STATISTICS_SCENARIOS: readonly Scenario[] = [
  {
    id: 'statistics',
    description: 'Element, wait state, definition, version, subscription, incident and job statistics over two instances.',
    requires: ['engine', 'store'],
    steps: [
      {
        name: 'deploy',
        method: 'POST',
        path: '/v2/deployments',
        multipart: [{ name: 'resources', filename: 'rf-stats.bpmn', content: JOBS }],
        capture: { processDefinitionKey: '/deployments/0/processDefinition/processDefinitionKey' },
      },
      { name: 'instance a', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-stats' }, capture: { a: '/processInstanceKey' } },
      { name: 'instance b', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-stats' }, capture: { b: '/processInstanceKey' } },
      {
        name: 'activate one',
        method: 'POST',
        path: '/v2/jobs/activation',
        body: { type: 'rf-stats-work', worker: 'w1', timeout: 60000, maxJobsToActivate: 1 },
        capture: { job1: '/jobs/0/jobKey' },
      },
      { name: 'complete it', method: 'POST', path: '/v2/jobs/{{job1}}/completion', body: {} },
      {
        name: 'activate the other',
        method: 'POST',
        path: '/v2/jobs/activation',
        body: { type: 'rf-stats-work', worker: 'w2', timeout: 60000, maxJobsToActivate: 1 },
        capture: { job2: '/jobs/0/jobKey' },
      },
      // Settles how a failure without retries shows in job error statistics and as an incident.
      { name: 'fail it', method: 'POST', path: '/v2/jobs/{{job2}}/failure', body: { retries: 0, errorMessage: 'rf-stats boom' } },
      {
        name: 'wait for the incident',
        method: 'POST',
        path: '/v2/incidents/search',
        body: { filter: { processDefinitionKey: '{{processDefinitionKey}}' } },
        until: { pointer: '/items', minItems: 1 },
      },
      // Settles the element statistics shape, which elements are listed (the process itself?), and active vs incidents.
      { name: 'definition element statistics', method: 'POST', path: '/v2/process-definitions/{{processDefinitionKey}}/statistics/element-instances', body: {} },
      { name: 'instance a element statistics', method: 'GET', path: '/v2/process-instances/{{a}}/statistics/element-instances' },
      { name: 'instance b element statistics', method: 'GET', path: '/v2/process-instances/{{b}}/statistics/element-instances' },
      // Settles which element types count as wait states.
      { name: 'wait states a', method: 'GET', path: '/v2/process-instances/{{a}}/statistics/wait-states' },
      { name: 'wait states b', method: 'GET', path: '/v2/process-instances/{{b}}/statistics/wait-states' },
      // Settles the page object of offset-paged statistics (cursors present?) and default sort.
      { name: 'per definition', method: 'POST', path: '/v2/process-definitions/statistics/process-instances', body: {} },
      { name: 'per version', method: 'POST', path: '/v2/process-definitions/statistics/process-instances-by-version', body: { filter: { processDefinitionId: 'rf-stats' } } },
      { name: 'per version without filter', method: 'POST', path: '/v2/process-definitions/statistics/process-instances-by-version', body: {} },
      // Settles the cursor format of cursor-paged statistics.
      { name: 'message subscriptions', method: 'POST', path: '/v2/process-definitions/statistics/message-subscriptions', body: {} },
      { name: 'incidents by error', method: 'POST', path: '/v2/incidents/statistics/process-instances-by-error', body: {}, capture: { hash: '/items/0/errorHashCode' } },
      { name: 'incidents by definition', method: 'POST', path: '/v2/incidents/statistics/process-instances-by-definition', body: { filter: { errorHashCode: '{{hash}}' } } },
      { name: 'jobs global', method: 'GET', path: `/v2/jobs/statistics/global?from=${range.from}&to=${range.to}&jobType=rf-stats-work` },
      { name: 'jobs by types', method: 'POST', path: '/v2/jobs/statistics/by-types', body: { filter: { ...range, jobType: 'rf-stats-work' } } },
      { name: 'jobs by types paged', method: 'POST', path: '/v2/jobs/statistics/by-types', body: { filter: range, page: { limit: 1 } } },
      { name: 'jobs by workers', method: 'POST', path: '/v2/jobs/statistics/by-workers', body: { filter: { ...range, jobType: 'rf-stats-work' } } },
      // Settles the resolution format and default.
      { name: 'jobs time series', method: 'POST', path: '/v2/jobs/statistics/time-series', body: { filter: { ...range, jobType: 'rf-stats-work' } } },
      { name: 'jobs time series hourly', method: 'POST', path: '/v2/jobs/statistics/time-series', body: { filter: { ...range, jobType: 'rf-stats-work', resolution: 'PT1H' } } },
      { name: 'jobs errors', method: 'POST', path: '/v2/jobs/statistics/errors', body: { filter: { ...range, jobType: 'rf-stats-work' } } },
      { name: 'statistics validation', method: 'POST', path: '/v2/jobs/statistics/by-workers', body: { filter: range } },
    ],
  },
  {
    id: 'call-hierarchy',
    description: 'A parent starts a child through a call activity; the hierarchy of each, and of a missing instance.',
    requires: ['engine', 'store'],
    steps: [
      { name: 'deploy', method: 'POST', path: '/v2/deployments', multipart: [{ name: 'resources', filename: 'rf-call.bpmn', content: CHILD }] },
      { name: 'parent', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-parent' }, capture: { parent: '/processInstanceKey' } },
      {
        name: 'find the child',
        method: 'POST',
        path: '/v2/process-instances/search',
        body: { filter: { parentProcessInstanceKey: '{{parent}}' } },
        capture: { child: '/items/0/processInstanceKey' },
        until: { pointer: '/items', minItems: 1 },
      },
      // Settles the item order (root first?) and whether the instance itself is listed.
      { name: 'child hierarchy', method: 'GET', path: '/v2/process-instances/{{child}}/call-hierarchy' },
      { name: 'parent hierarchy', method: 'GET', path: '/v2/process-instances/{{parent}}/call-hierarchy' },
      { name: 'missing instance', method: 'GET', path: '/v2/process-instances/1/call-hierarchy' },
    ],
  },
];
