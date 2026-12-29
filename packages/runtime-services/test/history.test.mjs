// The call hierarchy of a process instance, from its projected parent links.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness } from './support.mjs';

const CTX = (definitionKey, bpmnProcessId, parent) => ({
  at: '2026-01-01T00:00:00.000Z',
  tenantId: '<default>',
  processDefinitionKey: definitionKey,
  processDefinitionId: bpmnProcessId,
  processDefinitionVersion: 1,
  processDefinitionName: bpmnProcessId === 'root' ? 'Root process' : null,
  ...(parent ? { parentProcessInstanceKey: parent, rootProcessInstanceKey: '100' } : {}),
});
const started = (pik, bpmnProcessId) => [{ processInstanceKey: pik, sequence: 1, valueType: 'processInstance', intent: 'activated', key: pik, value: { bpmnProcessId } }];

test('the call hierarchy runs from the root instance to the instance', async () => {
  const h = makeHarness();
  await h.project({ records: started('100', 'root'), context: CTX('10', 'root') });
  await h.project({ records: started('200', 'middle'), context: CTX('20', 'middle', '100') });
  await h.project({ records: started('300', 'leaf'), context: CTX('30', 'leaf', '200') });
  assert.deepEqual(await h.history.callHierarchy('300'), [
    { processInstanceKey: '100', processDefinitionKey: '10', processDefinitionName: 'Root process' },
    { processInstanceKey: '200', processDefinitionKey: '20', processDefinitionName: 'middle' },
    { processInstanceKey: '300', processDefinitionKey: '30', processDefinitionName: 'leaf' },
  ]);
  assert.deepEqual(await h.history.callHierarchy('100'), []);
  await assert.rejects(h.history.callHierarchy('1'), (e) => e.code === 'not-found');
});

test('sequence flows list every taken flow in the order taken, from real engine output', async () => {
  const h = makeHarness();
  const { initialState, step } = await import('../../bpmn-runtime/src/index.ts');
  const { testEvaluator } = await import('../../bpmn-runtime/test/support/feel.mjs');
  const { chain, end, process, serviceTask, start } = await import('../../bpmn-runtime/test/support/ir.mjs');
  const model = process({ id: 'flows', elements: [start('s'), serviceTask('w', 'pay'), end('e')], flows: chain('s', 'w', 'e') });
  const keys = { start: '2251799813690000', end: '2251799813691000' };
  const env = { now: '2026-01-01T00:00:00.000Z', feel: testEvaluator };
  const first = step(model, initialState(), { type: 'start', variables: {}, key: keys }, env);
  const jobKey = Object.keys(first.state.jobs)[0];
  const second = step(model, first.state, { type: 'jobCompleted', jobKey, payload: {} }, env);
  const records = [...first.commands, ...second.commands].filter((c) => c.type === 'project').flatMap((c) => c.records);
  const context = { at: env.now, tenantId: '<default>', processDefinitionKey: '40', processDefinitionId: 'flows', processDefinitionVersion: 1 };
  await h.project({ records, context });
  const flows = await h.history.sequenceFlows(keys.start);
  assert.deepEqual(Object.keys(flows.items[0]), [
    'sequenceFlowId',
    'processInstanceKey',
    'rootProcessInstanceKey',
    'processDefinitionKey',
    'processDefinitionId',
    'elementId',
    'tenantId',
  ]);
  const expected = model.flows.map((f) => f.id);
  assert.deepEqual(
    flows.items.map((f) => f.sequenceFlowId),
    expected,
    'the flows in the order taken (s to w, then w to e)',
  );
  assert.ok(flows.items.every((f) => f.elementId === f.sequenceFlowId));
  assert.ok(flows.items.every((f) => f.processInstanceKey === keys.start && f.processDefinitionKey === '40'));
  await assert.rejects(h.history.sequenceFlows('1'), (e) => e.code === 'not-found');
});

test('deleteProcessInstance and deleteDecisionInstance remove history rows', async () => {
  const h = makeHarness();
  await h.project({
    records: [
      { processInstanceKey: '500', sequence: 1, valueType: 'processInstance', intent: 'activated', key: '500', value: { bpmnProcessId: 'root' } },
      { processInstanceKey: '500', sequence: 2, valueType: 'processInstance', intent: 'completed', key: '500' },
    ],
    context: CTX('10', 'root'),
  });
  assert.equal(await h.history.deleteProcessInstance('500'), true);
  assert.equal(await h.store.projections.get('processInstance', '500'), undefined);
  assert.equal(await h.history.deleteProcessInstance('500'), false);

  await h.store.projections.write([
    {
      entity: 'decisionInstance',
      row: {
        businessId: null,
        decisionDefinitionId: 'd1',
        decisionDefinitionKey: '71',
        decisionDefinitionName: 'D1',
        decisionDefinitionType: 'DECISION_TABLE',
        decisionDefinitionVersion: 1,
        decisionEvaluationInstanceKey: '910-1',
        decisionEvaluationKey: '910',
        elementInstanceKey: null,
        evaluationDate: '2026-01-01T00:00:00.000Z',
        evaluationFailure: null,
        processDefinitionKey: null,
        processInstanceKey: null,
        result: '"ok"',
        rootDecisionDefinitionKey: '71',
        rootProcessInstanceKey: null,
        state: 'EVALUATED',
        tenantId: '<default>',
      },
    },
  ]);
  assert.equal(await h.history.deleteDecisionInstance('910'), 1);
  assert.equal(await h.store.projections.get('decisionInstance', '910-1'), undefined);
});

test('sequence flows continue in key order beyond the first page', async () => {
  const h = makeHarness();
  await h.project({ records: started('100', 'root'), context: CTX('10', 'root') });
  await h.store.projections.apply(
    Array.from({ length: 10_001 }, (_, i) => ({
      processInstanceKey: '100',
      sequence: i + 2,
      valueType: 'sequenceFlow',
      intent: 'taken',
      key: String(10001 - i),
      elementId: String(i),
    })),
    CTX('10', 'root'),
  );
  const { items } = await h.history.sequenceFlows('100');
  assert.equal(items.length, 10_001);
  assert.deepEqual(
    items.map((item) => item.sequenceFlowId),
    Array.from({ length: 10_001 }, (_, i) => String(10000 - i)),
  );
});
