// Golden scenarios for the forms and generic resources work (U10 item 4), in the U15 harness format
// (packages/api/src/camunda/conformance/scenario.ts). For the U15/U16 agent to add to SCENARIOS and record against
// Camunda 8.10 once Docker is back. Each settles a question the public docs leave open; the questions are listed per step.
import type { Scenario } from './scenario.js';

const FORM = JSON.stringify({ id: 'rf-approve', type: 'default', components: [{ type: 'textfield', key: 'reason', label: 'Reason' }] });

const APPROVAL = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d" targetNamespace="http://example.org/rice-flow">
  <bpmn:process id="rf-approval" isExecutable="true">
    <bpmn:startEvent id="requested"><bpmn:extensionElements><zeebe:formDefinition formId="rf-approve" /></bpmn:extensionElements><bpmn:outgoing>a1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="decide"><bpmn:extensionElements><zeebe:userTask /><zeebe:formDefinition formId="rf-approve" bindingType="deployment" /></bpmn:extensionElements><bpmn:incoming>a1</bpmn:incoming><bpmn:outgoing>a2</bpmn:outgoing></bpmn:userTask>
    <bpmn:userTask id="plain"><bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements><bpmn:incoming>a2</bpmn:incoming><bpmn:outgoing>a3</bpmn:outgoing></bpmn:userTask>
    <bpmn:endEvent id="decided"><bpmn:incoming>a3</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a1" sourceRef="requested" targetRef="decide" />
    <bpmn:sequenceFlow id="a2" sourceRef="decide" targetRef="plain" />
    <bpmn:sequenceFlow id="a3" sourceRef="plain" targetRef="decided" />
  </bpmn:process>
</bpmn:definitions>`;

const NO_FORM = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="http://example.org/rice-flow">
  <bpmn:process id="rf-noform" isExecutable="true"><bpmn:startEvent id="s"><bpmn:outgoing>f</bpmn:outgoing></bpmn:startEvent><bpmn:endEvent id="e"><bpmn:incoming>f</bpmn:incoming></bpmn:endEvent><bpmn:sequenceFlow id="f" sourceRef="s" targetRef="e" /></bpmn:process>
</bpmn:definitions>`;

const RPA = JSON.stringify({ id: 'rf-bot', name: 'Bot', script: '*** Tasks ***\nRun\n    Log    hi' });

export const RESOURCE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'forms',
    description: 'A linked start form and user task form, a process and a task without a form, and a missing form key.',
    requires: ['engine', 'store'],
    steps: [
      {
        name: 'deploy process and form',
        method: 'POST',
        path: '/v2/deployments',
        multipart: [
          { name: 'resources', filename: 'rf-approval.bpmn', contentType: 'application/xml', content: APPROVAL },
          { name: 'resources', filename: 'rf-approve.form', contentType: 'application/json', content: FORM },
        ],
        capture: { processDefinitionKey: '/deployments/0/processDefinition/processDefinitionKey', formKey: '/deployments/1/form/formKey' },
      },
      {
        name: 'deploy process without form',
        method: 'POST',
        path: '/v2/deployments',
        multipart: [{ name: 'resources', filename: 'rf-noform.bpmn', content: NO_FORM }],
        capture: { noFormKey: '/deployments/0/processDefinition/processDefinitionKey' },
      },
      // Settles the FormResult shape and field order.
      { name: 'form by key', method: 'GET', path: '/v2/forms/{{formKey}}' },
      { name: 'form not found', method: 'GET', path: '/v2/forms/1' },
      // Settles hasStartForm on the definition.
      { name: 'process definition', method: 'GET', path: '/v2/process-definitions/{{processDefinitionKey}}' },
      { name: 'start form', method: 'GET', path: '/v2/process-definitions/{{processDefinitionKey}}/form' },
      // Settles 204 (and its body and content type) for a process without a start form.
      { name: 'no start form', method: 'GET', path: '/v2/process-definitions/{{noFormKey}}/form' },
      { name: 'start form of a missing process', method: 'GET', path: '/v2/process-definitions/1/form' },
      {
        name: 'create instance',
        method: 'POST',
        path: '/v2/process-instances',
        body: { processDefinitionId: 'rf-approval' },
        capture: { processInstanceKey: '/processInstanceKey' },
      },
      {
        name: 'search the form task',
        method: 'POST',
        path: '/v2/user-tasks/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}', elementId: 'decide' } },
        capture: { userTaskKey: '/items/0/userTaskKey' },
        until: { pointer: '/items', minItems: 1 },
      },
      // Settles that a deployment-bound form id resolves to formKey on the task.
      { name: 'form task', method: 'GET', path: '/v2/user-tasks/{{userTaskKey}}' },
      { name: 'user task form', method: 'GET', path: '/v2/user-tasks/{{userTaskKey}}/form' },
      { name: 'complete the form task', method: 'POST', path: '/v2/user-tasks/{{userTaskKey}}/completion', body: {} },
      {
        name: 'search the plain task',
        method: 'POST',
        path: '/v2/user-tasks/search',
        body: { filter: { processInstanceKey: '{{processInstanceKey}}', elementId: 'plain' } },
        capture: { plainTaskKey: '/items/0/userTaskKey' },
        until: { pointer: '/items', minItems: 1 },
      },
      // Settles 204 for a task without a form.
      { name: 'no user task form', method: 'GET', path: '/v2/user-tasks/{{plainTaskKey}}/form' },
      { name: 'form of a missing task', method: 'GET', path: '/v2/user-tasks/1/form' },
    ],
  },
  {
    id: 'resources',
    description: 'Generic (RPA) resources: deploy, version, read, content, search, delete; an unsupported file type.',
    requires: ['engine', 'store'],
    steps: [
      {
        name: 'deploy rpa',
        method: 'POST',
        path: '/v2/deployments',
        multipart: [{ name: 'resources', filename: 'rf-bot.rpa', content: RPA }],
        capture: { resourceKey: '/deployments/0/resource/resourceKey' },
      },
      // Settles whether an identical redeploy keeps version and key for resources.
      { name: 'redeploy identical', method: 'POST', path: '/v2/deployments', multipart: [{ name: 'resources', filename: 'rf-bot.rpa', content: RPA }] },
      { name: 'get resource', method: 'GET', path: '/v2/resources/{{resourceKey}}' },
      // Settles the content type and body of both content endpoints.
      { name: 'content', method: 'GET', path: '/v2/resources/{{resourceKey}}/content' },
      { name: 'binary content', method: 'GET', path: '/v2/resources/{{resourceKey}}/content/binary' },
      { name: 'search', method: 'POST', path: '/v2/resources/search', body: { filter: { resourceId: 'rf-bot' } }, until: { pointer: '/items', minItems: 1 } },
      { name: 'missing resource', method: 'GET', path: '/v2/resources/1' },
      // Settles which non-BPMN, non-DMN, non-form files a deployment accepts (a .txt file here).
      { name: 'deploy unsupported file', method: 'POST', path: '/v2/deployments', multipart: [{ name: 'resources', filename: 'notes.txt', content: 'plain text' }] },
      { name: 'delete', method: 'POST', path: '/v2/resources/{{resourceKey}}/deletion', body: {} },
      { name: 'get deleted', method: 'GET', path: '/v2/resources/{{resourceKey}}', until: { pointer: '/status', equals: 404 } },
      { name: 'delete again', method: 'POST', path: '/v2/resources/{{resourceKey}}/deletion', body: {} },
    ],
  },
  {
    id: 'process-definition-deletion',
    description: 'Deleting a process definition with a running instance (DRAINING), repeated deletion, deleteHistory while draining.',
    requires: ['engine', 'store'],
    steps: [
      {
        name: 'deploy',
        method: 'POST',
        path: '/v2/deployments',
        // The process links its user task form by id, so the form must be in the same deployment (recorded 400 otherwise).
        multipart: [
          { name: 'resources', filename: 'rf-approval.bpmn', content: APPROVAL },
          { name: 'resources', filename: 'rf-approve.form', content: FORM },
        ],
        capture: { processDefinitionKey: '/deployments/0/processDefinition/processDefinitionKey' },
      },
      { name: 'create instance', method: 'POST', path: '/v2/process-instances', body: { processDefinitionId: 'rf-approval' } },
      { name: 'delete', method: 'POST', path: '/v2/resources/{{processDefinitionKey}}/deletion', body: {} },
      // Settles the DRAINING state on the definition and whether it is still returned.
      { name: 'definition while draining', method: 'GET', path: '/v2/process-definitions/{{processDefinitionKey}}', until: { pointer: '/state', equals: 'DRAINING' } },
      { name: 'delete again', method: 'POST', path: '/v2/resources/{{processDefinitionKey}}/deletion', body: {} },
      { name: 'delete history while draining', method: 'POST', path: '/v2/resources/{{processDefinitionKey}}/deletion', body: { deleteHistory: true } },
      // Settles whether a new instance can start on a draining definition.
      { name: 'create on draining', method: 'POST', path: '/v2/process-instances', body: { processDefinitionKey: '{{processDefinitionKey}}' } },
    ],
  },
];
