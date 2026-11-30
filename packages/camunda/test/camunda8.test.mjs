// U13 acceptance: every zeebe extension element and attribute is read (each has a test against the owned fixture), FEEL
// `=` expressions precompile, lossy constructs report, and export then re-ingest gives the same fragments.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { CAMUNDA8_COVERAGE, exportCamunda8, ingestCamunda8 } from '../dist/index.js';
import { feel, strip } from './feel-compiler.mjs';

const require = createRequire(import.meta.url);
const descriptor = require('zeebe-bpmn-moddle/resources/zeebe.json');
const owned = readFileSync(new URL('./fixtures/owned/camunda8-all-extensions.bpmn', import.meta.url), 'utf8');
const result = await ingestCamunda8(owned, { feel });
const f = (id) => strip(result.fragments.get(id));
const codes = (id) => result.diagnostics.filter((d) => d.element === id).map((d) => d.code);

const wrap = (body, rootExtras = '') => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="d" targetNamespace="urn:t">${rootExtras}
<bpmn:process id="p" isExecutable="true">${body}</bpmn:process></bpmn:definitions>`;

// One check per descriptor type, against the owned fixture.
const checks = {
  ZeebeServiceTask: () => assert.equal(f('notify').extensions.retryCounter, 'attempt'),
  IoMapping: () => assert.equal(f('charge').io.inputs.length, 3),
  InputOutputParameter: () => assert.deepEqual(f('charge').io.inputs[2], { target: 'nothing' }),
  Input: () =>
    assert.deepEqual(f('charge').io.inputs.slice(0, 2), [
      { target: 'amount', source: { feel: 'order.total' } },
      { target: 'currency', source: 'EUR' },
    ]),
  Output: () => assert.deepEqual(f('end').io.outputs, [{ target: 'final', source: { feel: 'receipt' } }]),
  Subscription: () => assert.deepEqual(f('msg').correlationKey, { feel: 'order.id' }),
  TaskHeaders: () => assert.deepEqual(f('approve').binding.headers, { ui: 'compact' }),
  Header: () => assert.deepEqual(f('charge').binding.headers, { tier: 'gold', mode: 'sync' }),
  TaskDefinition: () => assert.deepEqual(f('charge').binding.type, { feel: '"charge-" + region' }) && assert.deepEqual(f('charge').binding.retries, { feel: 'maxRetries' }),
  LoopCharacteristics: () =>
    assert.deepEqual(f('each').loop, {
      kind: 'multiInstance',
      sequential: true,
      body: 'each#body',
      behavior: 'all',
      completionCondition: { feel: 'count(results) >= 3' },
      inputCollection: { feel: 'items' },
      inputElement: 'item',
      outputCollection: 'results',
      outputElement: { feel: 'result' },
    }),
  CalledElement: () =>
    assert.deepEqual(f('child').called, {
      element: { feel: 'childProcess' },
      binding: { mode: 'versionTag', versionTag: 'v7' },
      propagate: { toChild: true, toParent: false },
    }),
  UserTaskForm: () => assert.deepEqual(f('all-extensions').extensions.userTaskForms, { embeddedForm: '{"components":[]}' }),
  FormDefinition: () => {
    assert.deepEqual(f('approve').binding.form, { kind: 'formId', value: 'approval-form', binding: { mode: 'versionTag', versionTag: '2026.11' } });
    assert.deepEqual(f('legacyTask').binding.form, { kind: 'formKey', value: 'camunda-forms:bpmn:embeddedForm' });
    assert.deepEqual(f('externalTask').binding.form, { kind: 'externalReference', value: { feel: '"https://forms.example/" + id' } });
  },
  LinkedResources: () => assert.equal(f('charge').extensions.linkedResources.length, 1),
  LinkedResource: () =>
    assert.deepEqual(f('charge').extensions.linkedResources[0], { resourceId: 'rpa-1', resourceType: 'RPA', linkName: 'script', bindingType: 'versionTag', versionTag: 'v3' }),
  UserTask: () => {
    assert.equal(f('approve').extensions, undefined);
    assert.equal(f('legacyTask').extensions.userTaskImplementation, 'jobWorker');
    assert.ok(codes('legacyTask').includes('camunda8.job-worker-user-task'));
  },
  CalledDecision: () => assert.deepEqual(f('decide').binding, { kind: 'decision', decisionId: 'risk', resultVariable: 'risk', binding: { mode: 'deployment' } }),
  AssignmentDefinition: () => {
    const b = f('approve').binding;
    assert.deepEqual([b.assignee, b.candidateGroups, b.candidateUsers], [{ feel: 'initiator' }, 'managers, finance', { feel: '["ann"]' }]);
  },
  PriorityDefinition: () => assert.equal(f('approve').binding.priority, '75'),
  JobPriorityDefinition: () => {
    assert.equal(f('charge').extensions.jobPriority, '=50');
    assert.ok(result.diagnostics.some((d) => d.code === 'camunda8.job-priority' && d.lossy));
  },
  TaskSchedule: () => assert.deepEqual([f('approve').binding.dueDate, f('approve').binding.followUpDate], [{ feel: 'now() + duration("P2D")' }, '2026-12-01T10:00:00Z']),
  Properties: () => assert.deepEqual(f('all-extensions').extensions.properties, { owner: 'ops' }),
  Property: () => assert.equal(f('all-extensions').extensions.properties.owner, 'ops'),
  TemplateSupported: () => assert.deepEqual(f('charge').extensions.modeler, { modelerTemplate: 'io.example.charge', modelerTemplateVersion: 3 }),
  ConfigurationSupported: () => assert.ok(codes('charge').includes('camunda8.modeler-configuration')),
  TemplatedRootElement: () => assert.deepEqual(f('msg').extensions.modeler, { modelerTemplate: 'io.example.msg' }),
  Script: () => assert.deepEqual(f('compute').binding, { kind: 'feelScript', expression: { feel: 'a + b' }, resultVariable: 'sum' }),
  ExecutionListeners: () => assert.equal(f('charge').listeners.length, 2),
  ExecutionListener: () => assert.deepEqual(f('all-extensions').listeners, [{ event: 'start', job: { kind: 'job', mode: 'job', type: 'audit', retries: 2, headers: {} } }]),
  TaskListeners: () => assert.equal(f('approve').listeners.length, 2),
  TaskListener: () =>
    assert.deepEqual(
      f('approve').listeners.map((l) => [l.event, l.job.type, l.job.retries]),
      [
        ['creating', 'notify', 3],
        ['completing', 'validate', { feel: '1 + 1' }],
      ],
    ),
  VersionTag: () => assert.equal(f('all-extensions').extensions.versionTag, 'v1.2'),
  BindingTypeSupported: () => assert.deepEqual(f('decide').binding.binding, { mode: 'deployment' }),
  AdHoc: () => {
    assert.deepEqual(f('adhoc').adHoc, { ordering: 'parallel', cancelRemainingInstances: true, activeElements: { feel: 'toolCalls' } });
    assert.deepEqual(f('adhoc').extensions.adHocOutput, { outputCollection: 'results', outputElement: '=result' });
    assert.ok(codes('adhoc').includes('camunda8.ad-hoc-output'));
  },
  ConditionalFilter: () => assert.deepEqual(f('cond').conditionalFilter, { variables: ['total', 'status'], events: ['create', 'update'] }),
  AgentDefinition: () => assert.equal(f('adhoc').extensions.agentDefinition.agentType, 'llm'),
};

test('the coverage table lists exactly the descriptor types', () => {
  assert.deepEqual(Object.keys(CAMUNDA8_COVERAGE).sort(), descriptor.types.map((t) => t.name).sort());
});

for (const type of descriptor.types.map((t) => t.name)) {
  test(`zeebe:${type} is read (${CAMUNDA8_COVERAGE[type]?.target})`, () => {
    assert.ok(checks[type], `no check for zeebe:${type}`);
    checks[type]();
  });
}

test('the owned fixture ingests without errors', () => {
  assert.deepEqual(
    result.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
});

test('base BPMN expressions read FEEL with a leading = and keep static text', () => {
  assert.deepEqual(f('toApprove').expressions, { condition: { feel: 'amount > 1000' } });
  assert.deepEqual(f('wait').expressions, { timeDuration: { feel: 'duration(delay)' } });
  assert.deepEqual(f('waitStatic').expressions, { timeCycle: 'R3/PT10M' });
  assert.deepEqual(f('cond').expressions, { condition: { feel: 'total > 100' } });
  assert.deepEqual(f('msgDyn').expressions, { name: { feel: '"dyn-" + kind' } });
  assert.deepEqual(f('sig').expressions, { name: { feel: 'signalName' } });
  assert.deepEqual(f('err').expressions, { errorCode: { feel: 'errorCode' } });
  assert.equal(result.fragments.get('esc'), undefined);
});

test('a message throw event with a task definition is a job', () => {
  assert.deepEqual(f('notify').binding, { kind: 'job', mode: 'job', type: 'send-mail', retries: 1, headers: {} });
});

test('export then re-ingest gives the same fragments, and the output declares Camunda 8.10', async () => {
  const exported = await exportCamunda8(result.definitions, 'camunda8', result.fragments);
  assert.deepEqual(exported.diagnostics, []);
  assert.match(exported.xml, /modeler:executionPlatform="Camunda Cloud"/);
  assert.match(exported.xml, /modeler:executionPlatformVersion="8\.10\.0"/);
  const again = await ingestCamunda8(exported.xml, { feel });
  assert.deepEqual(strip(again.fragments), strip(result.fragments));
  // Modeler configuration metadata is the one documented loss.
  assert.deepEqual(
    again.diagnostics,
    result.diagnostics.filter((d) => d.code !== 'camunda8.modeler-configuration'),
  );
});

test('export writes only the fragments: stale zeebe extensions are removed', async () => {
  const fragments = new Map(result.fragments);
  fragments.delete('charge');
  const exported = await exportCamunda8(result.definitions, 'camunda8', fragments);
  const again = await ingestCamunda8(exported.xml, { feel });
  assert.equal(again.fragments.get('charge'), undefined);
});

test('export reports what Camunda 8 cannot carry', async () => {
  const fragments = new Map([
    [
      't',
      {
        element: 't',
        bpmnType: 'bpmn:ServiceTask',
        binding: { kind: 'job', mode: 'native', type: 'x', retries: 1, headers: {}, taskQueue: 'q' },
        async: { before: true, after: false },
        extensions: { camunda7Only: true },
      },
    ],
    ['c', { element: 'c', bpmnType: 'bpmn:CallActivity', called: { element: 'child', binding: { mode: 'version', version: 3 }, propagate: { toChild: true, toParent: true } } }],
  ]);
  const base = await ingestCamunda8(wrap('<bpmn:serviceTask id="t" /><bpmn:callActivity id="c" />'), { feel });
  const exported = await exportCamunda8(base.definitions, 'camunda8', fragments);
  assert.deepEqual(exported.diagnostics.map((d) => d.code).sort(), [
    'camunda8.export-async',
    'camunda8.export-extension-dropped',
    'camunda8.export-native-job',
    'camunda8.export-task-queue',
    'camunda8.export-version-binding',
  ]);
  assert.ok(exported.diagnostics.every((d) => d.lossy));
});

test('invalid and misplaced extensions are errors with stable codes', async () => {
  const cases = [
    ['<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:taskDefinition type="=a +" /></bpmn:extensionElements></bpmn:serviceTask>', 'camunda8.feel-invalid'],
    ['<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:taskDefinition /></bpmn:extensionElements></bpmn:serviceTask>', 'camunda8.job-type-missing'],
    ['<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:taskDefinition type="x" retries="two" /></bpmn:extensionElements></bpmn:serviceTask>', 'camunda8.retries-invalid'],
    ['<bpmn:receiveTask id="t"><bpmn:extensionElements><zeebe:taskDefinition type="x" /></bpmn:extensionElements></bpmn:receiveTask>', 'camunda8.extension-misplaced'],
    [
      '<bpmn:userTask id="t"><bpmn:extensionElements><zeebe:userTask /><zeebe:formDefinition formId="a" formKey="b" /></bpmn:extensionElements></bpmn:userTask>',
      'camunda8.form-ambiguous',
    ],
    [
      '<bpmn:businessRuleTask id="t"><bpmn:extensionElements><zeebe:calledDecision decisionId="d" /></bpmn:extensionElements></bpmn:businessRuleTask>',
      'camunda8.decision-result-missing',
    ],
    [
      '<bpmn:businessRuleTask id="t"><bpmn:extensionElements><zeebe:calledDecision decisionId="d" resultVariable="r" bindingType="pinned" /></bpmn:extensionElements></bpmn:businessRuleTask>',
      'camunda8.binding-type-invalid',
    ],
    [
      '<bpmn:businessRuleTask id="t"><bpmn:extensionElements><zeebe:calledDecision decisionId="d" resultVariable="r" bindingType="versionTag" /></bpmn:extensionElements></bpmn:businessRuleTask>',
      'camunda8.version-tag-missing',
    ],
    [
      '<bpmn:scriptTask id="t"><bpmn:extensionElements><zeebe:script expression="=1" resultVariable="r" /><zeebe:taskDefinition type="x" /></bpmn:extensionElements></bpmn:scriptTask>',
      'camunda8.ambiguous-implementation',
    ],
    ['<bpmn:scriptTask id="t"><bpmn:extensionElements><zeebe:script expression="=1" /></bpmn:extensionElements></bpmn:scriptTask>', 'camunda8.script-result-missing'],
    ['<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements></bpmn:serviceTask>', 'camunda8.extension-misplaced'],
    [
      '<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:ioMapping><zeebe:input source="=a" /></zeebe:ioMapping></bpmn:extensionElements></bpmn:serviceTask>',
      'camunda8.io-target-missing',
    ],
    [
      '<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:taskDefinition type="x" /><zeebe:taskHeaders><zeebe:header value="v" /></zeebe:taskHeaders></bpmn:extensionElements></bpmn:serviceTask>',
      'camunda8.header-key-missing',
    ],
    [
      '<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:executionListeners><zeebe:executionListener eventType="cancel" type="x" /></zeebe:executionListeners></bpmn:extensionElements></bpmn:serviceTask>',
      'camunda8.listener-event-invalid',
    ],
    ['<bpmn:callActivity id="t"><bpmn:extensionElements><zeebe:calledElement /></bpmn:extensionElements></bpmn:callActivity>', 'camunda8.called-element-missing'],
    ['<bpmn:serviceTask id="t"><bpmn:multiInstanceLoopCharacteristics /></bpmn:serviceTask>', 'camunda8.multi-instance-input-missing'],
    [
      '<bpmn:serviceTask id="t"><bpmn:multiInstanceLoopCharacteristics><bpmn:extensionElements><zeebe:loopCharacteristics inputCollection="=xs" outputCollection="ys" /></bpmn:extensionElements></bpmn:multiInstanceLoopCharacteristics></bpmn:serviceTask>',
      'camunda8.output-element-missing',
    ],
  ];
  for (const [body, code] of cases) {
    const r = await ingestCamunda8(wrap(body), { feel });
    assert.ok(
      r.diagnostics.some((d) => d.code === code && d.severity === 'error' && d.element === 't'),
      `${code}: ${JSON.stringify(r.diagnostics)}`,
    );
  }
});

test('duplicate, foreign and orphan extensions are reported, not dropped silently', async () => {
  const r = await ingestCamunda8(
    wrap(
      '<bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:taskDefinition type="a" /><zeebe:taskDefinition type="b" /><x:thing xmlns:x="urn:x" /></bpmn:extensionElements></bpmn:serviceTask>' +
        '<bpmn:task id="u"><bpmn:extensionElements><zeebe:taskHeaders><zeebe:header key="k" value="v" /></zeebe:taskHeaders></bpmn:extensionElements></bpmn:task>',
    ),
    { feel },
  );
  const by = (code) => r.diagnostics.find((d) => d.code === code);
  assert.equal(by('camunda8.duplicate-extension').element, 't');
  assert.equal(by('camunda8.foreign-extension').lossy, true);
  assert.equal(strip(r.fragments.get('t')).binding.type, 'a');
  assert.deepEqual(strip(r.fragments.get('u')).extensions.taskHeaders, { k: 'v' });
  assert.equal(by('camunda8.headers-without-job').element, 'u');
});

test('legacy task listener event names read to the current events', async () => {
  const r = await ingestCamunda8(
    wrap(
      '<bpmn:userTask id="t"><bpmn:extensionElements><zeebe:userTask /><zeebe:taskListeners><zeebe:taskListener eventType="complete" type="a" /><zeebe:taskListener eventType="assignment" type="b" /></zeebe:taskListeners></bpmn:extensionElements></bpmn:userTask>',
    ),
    { feel },
  );
  assert.deepEqual(
    r.fragments.get('t').listeners.map((l) => l.event),
    ['completing', 'assigning'],
  );
});
