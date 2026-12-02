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
  assert.deepEqual(await h.history.callHierarchy('100'), [{ processInstanceKey: '100', processDefinitionKey: '10', processDefinitionName: 'Root process' }]);
  await assert.rejects(h.history.callHierarchy('1'), (e) => e.code === 'not-found');
});
