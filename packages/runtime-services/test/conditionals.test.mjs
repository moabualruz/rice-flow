import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bpmnLanguages } from '@moabualruz/rice-flow-bpmn-temporal';
import { isStoreError } from '@moabualruz/rice-flow-store';
import { createConditionalEvaluationService } from '../src/conditionals.ts';
import { makeHarness } from './support.mjs';

const languages = bpmnLanguages();
const realHarness = () => makeHarness({ feel: languages.feel });

const CONDITIONAL_BPMN = (id, expr = '=go = true', filterAttr = '') => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="defs-${id}" targetNamespace="http://rice-flow.test">
  <bpmn:process id="${id}" isExecutable="true">
    <bpmn:startEvent id="start">${filterAttr ? `<bpmn:extensionElements>${filterAttr}</bpmn:extensionElements>` : ''}<bpmn:outgoing>f1</bpmn:outgoing>
      <bpmn:conditionalEventDefinition id="condDef"><bpmn:condition xsi:type="bpmn:tFormalExpression">${expr}</bpmn:condition></bpmn:conditionalEventDefinition>
    </bpmn:startEvent>
    <bpmn:endEvent id="end"><bpmn:incoming>f1</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>`;

test('evaluate returns empty instances when nothing matches and starts an instance on match', async () => {
  const h = realHarness();
  const empty = await h.conditionals.evaluate({ variables: { go: true } });
  assert.equal(empty.tenantId, '<default>');
  assert.deepEqual(empty.processInstances, []);
  assert.ok(empty.conditionalEvaluationKey);

  const deployed = await h.deployments.deploy({
    resources: [{ name: 'cond.bpmn', content: CONDITIONAL_BPMN('cond') }],
    tenantId: '<default>',
  });
  const defKey = deployed.deployments[0].processDefinition.processDefinitionKey;

  const noMatch = await h.conditionals.evaluate({ variables: { go: false } });
  assert.deepEqual(noMatch.processInstances, []);
  assert.equal(h.calls.starts.length, 0);

  const match = await h.conditionals.evaluate({ variables: { go: true } });
  assert.equal(match.processInstances.length, 1);
  assert.equal(match.processInstances[0].processDefinitionKey, defKey);
  assert.equal(h.calls.starts.length, 1);
  assert.deepEqual(h.calls.starts[0].start.startEvent, 'start');
  assert.deepEqual(h.calls.starts[0].start.variables, { go: true });
  assert.equal(h.calls.starts[0].start.keyBlock.start, match.processInstances[0].processInstanceKey);
});

test('evaluate respects processDefinitionKey, tenant scoping, and not-found / draining errors', async () => {
  const h = realHarness();
  await assert.rejects(
    () => h.conditionals.evaluate({ variables: { go: true }, processDefinitionKey: '1' }),
    (err) => isStoreError(err, 'not-found'),
  );

  const d1 = await h.deployments.deploy({
    resources: [{ name: 'p1.bpmn', content: CONDITIONAL_BPMN('p1') }],
    tenantId: 't1',
  });
  const d1Key = d1.deployments[0].processDefinition.processDefinitionKey;
  await h.deployments.deploy({
    resources: [{ name: 'p2.bpmn', content: CONDITIONAL_BPMN('p2') }],
    tenantId: 't1',
  });

  // Wrong tenant rejects with not-found.
  await assert.rejects(
    () => h.conditionals.evaluate({ variables: { go: true }, processDefinitionKey: d1Key, tenantId: '<default>' }),
    (err) => isStoreError(err, 'not-found'),
  );

  // Explicit processDefinitionKey evaluates only that definition.
  const targeted = await h.conditionals.evaluate({ variables: { go: true }, processDefinitionKey: d1Key, tenantId: 't1' });
  assert.equal(targeted.processInstances.length, 1);
  assert.equal(targeted.processInstances[0].processDefinitionKey, d1Key);

  // Draining definition rejects with invalid-state when active instances keep it draining, and not-found once deleted.
  await h.store.seedRows([
    {
      entity: 'processInstance',
      row: {
        processDefinitionId: 'p1',
        processDefinitionName: null,
        processDefinitionVersion: 1,
        processDefinitionVersionTag: null,
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: null,
        state: 'ACTIVE',
        suspendedDate: null,
        hasIncident: false,
        tenantId: 't1',
        processInstanceKey: '9999',
        processDefinitionKey: d1Key,
        parentProcessInstanceKey: null,
        parentElementInstanceKey: null,
        rootProcessInstanceKey: '9999',
        tags: [],
        businessId: null,
      },
    },
  ]);
  await h.resources.deleteResource(d1Key);
  await assert.rejects(
    () => h.conditionals.evaluate({ variables: { go: true }, processDefinitionKey: d1Key, tenantId: 't1' }),
    (err) => isStoreError(err, 'invalid-state'),
  );
  const broadcast = await h.conditionals.evaluate({ variables: { go: true }, tenantId: 't1' });
  assert.equal(broadcast.processInstances.length, 1);
  assert.notEqual(broadcast.processInstances[0].processDefinitionKey, d1Key);
});

test('evaluate uses only the latest active version of a definition and honors variableNames filters', async () => {
  const h = realHarness();
  await h.deployments.deploy({
    resources: [{ name: 'v.bpmn', content: CONDITIONAL_BPMN('v', '=go = true') }],
  });
  const v2 = await h.deployments.deploy({
    resources: [{ name: 'v.bpmn', content: CONDITIONAL_BPMN('v', '=count > 5', '<zeebe:conditionalFilter variableNames="count" />') }],
  });
  const v2Key = v2.deployments[0].processDefinition.processDefinitionKey;

  // v1 condition (`go = true`) is superseded by v2; variable `go` also does not pass `variableNames="count"`.
  const skipped = await h.conditionals.evaluate({ variables: { go: true, count: 10 } });
  assert.equal(skipped.processInstances.length, 1);
  assert.equal(skipped.processInstances[0].processDefinitionKey, v2Key);

  // Even if `count` wouldn't trigger without `count` present in variables:
  const filteredOut = await h.conditionals.evaluate({ variables: { other: 1 } });
  assert.deepEqual(filteredOut.processInstances, []);
});

test('a conditional FEEL error identifies the definition and event before any match starts', async () => {
  const h = realHarness();
  await h.deployments.deploy({ resources: [{ name: 'first.bpmn', content: CONDITIONAL_BPMN('first') }] });
  const d = await h.deployments.deploy({ resources: [{ name: 'later.bpmn', content: CONDITIONAL_BPMN('later', '=amount + 1 > 10') }] });
  const key = d.deployments[0].processDefinition.processDefinitionKey;
  await assert.rejects(h.conditionals.evaluate({ variables: { go: true, amount: 'oops' } }), new RegExp(`${key}.*start.*feel\\.invalid-type`));
  assert.equal(h.calls.starts.length, 0);
});

test('an explicit conditional evaluator failure is distinct from false', async () => {
  const h = realHarness();
  await h.deployments.deploy({ resources: [{ name: 'first.bpmn', content: CONDITIONAL_BPMN('first') }] });
  const evaluator = { evaluate: () => ({ ok: false, message: 'limit exceeded' }) };
  const service = createConditionalEvaluationService({ store: h.store, gateway: {}, evaluator });
  await assert.rejects(service.evaluate({ variables: {} }), /start.*limit exceeded/);
});

test('without an operation id a missing definition consumes no evaluation key', async () => {
  const h = realHarness();
  const before = await h.store.projections.allocateKeys(1);
  await assert.rejects(h.conditionals.evaluate({ variables: {}, processDefinitionKey: '1' }), (err) => isStoreError(err, 'not-found'));
  assert.equal((await h.conditionals.evaluate({ variables: {} })).conditionalEvaluationKey, before.end);
});

test('evaluate with operationId reuses keys deterministically', async () => {
  const h = realHarness();
  await h.deployments.deploy({
    resources: [{ name: 'idem.bpmn', content: CONDITIONAL_BPMN('idem') }],
  });
  const first = await h.conditionals.evaluate({ variables: { go: true }, operationId: 'op-1' });
  await h.deployments.deploy({ resources: [{ name: 'idem.bpmn', content: CONDITIONAL_BPMN('idem', '=go') }] });
  const second = await h.conditionals.evaluate({ variables: { go: true }, operationId: 'op-1' });
  assert.equal(first.conditionalEvaluationKey, second.conditionalEvaluationKey);
  assert.deepEqual(first.processInstances, second.processInstances);
  assert.equal(new Set(h.calls.starts.map(({ start }) => start.keyBlock.start)).size, 1);
});

test('a partial conditional start retries the original plan after redeployment', async () => {
  const h = realHarness();
  for (const id of ['first', 'second']) await h.deployments.deploy({ resources: [{ name: `${id}.bpmn`, content: CONDITIONAL_BPMN(id) }] });
  const sent = [];
  const gateway = {
    async startInstance(start) {
      if (!sent.length) {
        const plan = await h.store.projections.conditionalPlan('partial/conditional');
        assert.deepEqual(
          plan.map((entry) => entry.startEvent),
          ['start', 'start'],
        );
        assert.deepEqual(plan[0].keyBlock, start.keyBlock);
        assert.ok(plan[1].keyBlock.start);
      }
      sent.push(start);
      if (sent.length === 2) throw new Error('interrupted');
    },
  };
  const request = { variables: { go: true }, operationId: 'partial' };
  await assert.rejects(createConditionalEvaluationService({ store: h.store, gateway }).evaluate(request), /interrupted/);
  await h.deployments.deploy({ resources: [{ name: 'second.bpmn', content: CONDITIONAL_BPMN('second', '=false') }] });
  await createConditionalEvaluationService({ store: h.store, gateway }).evaluate(request);
  assert.deepEqual(sent.slice(2), sent.slice(0, 2));
});

for (const count of [9999, 10000, 10001]) {
  test(`conditional evaluation reads all ${count} definitions within the search window`, async () => {
    const { store } = realHarness();
    const seen = new Set();
    store.projections.search = async (_, { page: { from = 0, limit, after } }) => {
      assert.ok(from + limit <= 10000, `search window exceeded at ${from} + ${limit}`);
      const offset = after ? Number(after) : from;
      const items = Array.from({ length: Math.min(count - offset, limit) }, (_, i) => {
        const key = String(offset + i + 1);
        return { processDefinitionId: key, processDefinitionKey: key, version: 1 };
      });
      return { items, page: { endCursor: items.at(-1)?.processDefinitionKey ?? null } };
    };
    store.projections.get = async (_, key) => {
      seen.add(key);
      return { state: 'ACTIVE' };
    };
    await createConditionalEvaluationService({ store, gateway: {} }).evaluate({ variables: {} });
    assert.equal(seen.size, count);
  });
}

test('a condition on a variable that the request does not carry is not met and stops no other start', async () => {
  const h = realHarness();
  await h.deployments.deploy({ resources: [{ name: 'met.bpmn', content: CONDITIONAL_BPMN('met') }] });
  const others = ['=amount &gt; 10', '=amount + 1 &gt; 10', '=order.total &gt; 10', '=list contains(tags, "a")'];
  for (const [i, expr] of others.entries()) await h.deployments.deploy({ resources: [{ name: `o${i}.bpmn`, content: CONDITIONAL_BPMN(`other${i}`, expr) }] });
  const juel = CONDITIONAL_BPMN('juel', `\${amount &gt; 10}`).replace('xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"', 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"');
  await h.deployments.deploy({ resources: [{ name: 'juel.bpmn', content: juel }] });
  const result = await h.conditionals.evaluate({ variables: { go: true } });
  assert.equal(result.processInstances.length, 1);
});

test('a condition can ask for the absence of a variable', async () => {
  const h = realHarness();
  await h.deployments.deploy({ resources: [{ name: 'absent.bpmn', content: CONDITIONAL_BPMN('absent', '=amount = null') }] });
  assert.equal((await h.conditionals.evaluate({ variables: { go: true } })).processInstances.length, 1);
});
