import assert from 'node:assert/strict';
import test from 'node:test';
import { createDmnDecisionEvaluator } from '../src/decision.ts';
import { fixture, makeHarness, T0 } from './support.mjs';

const request = { requestId: 'req', tenantId: '<default>', decisionId: 'discount', now: new Date(T0).toISOString() };

test('decision history keeps an input supplied by a decision named __proto__', async () => {
  const decisionRequirementsXml = fixture('rules.dmn')
    .content.replace('<decision id="discount"', '<decision id="base" name="__proto__"><literalExpression><text>150</text></literalExpression></decision><decision id="discount"')
    .replace('<decisionTable ', '<informationRequirement><requiredDecision href="#base"/></informationRequirement><decisionTable ')
    .replace('<text>amount</text>', '<text>__proto__</text>');
  const result = await createDmnDecisionEvaluator().evaluate({ ...request, decisionRequirementsXml, input: {} });
  assert.equal(result.decisions.find((d) => d.id === 'discount').inputs[0].inputValue, '150');
});

test('a deployed decision ID wins over another decision name', async () => {
  const h = makeHarness({ evaluator: createDmnDecisionEvaluator() });
  const content = `<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="pricing" name="Pricing" namespace="urn:pricing">
    <decision id="discount" name="Standard"><literalExpression><text>10</text></literalExpression></decision>
    <decision id="special" name="discount"><literalExpression><text>90</text></literalExpression></decision>
  </definitions>`;
  await h.deployments.deploy({ resources: [{ name: 'pricing.dmn', content }] });
  const result = await h.decide({ ...request, variables: {} });
  assert.equal(result.output, 10);
  const rows = await h.store.projections.search('decisionInstance', {});
  assert.equal(rows.items[0].decisionDefinitionId, 'discount');
});

test('an existing variable cannot replace the requested decision or its history', async () => {
  const h = makeHarness({ evaluator: createDmnDecisionEvaluator() });
  await h.deployments.deploy({ resources: [fixture('rules.dmn')] });
  const result = await h.decide({ ...request, variables: { amount: 150, Discount: 0 } });
  assert.equal(result.output, 0.1);
  const rows = await h.store.projections.search('decisionInstance', {});
  assert.equal(rows.items.length, 1);
  assert.equal(rows.items[0].result, '0.1');
});

test('FIRST history keeps all matches and evaluates only the selected output', async () => {
  const evaluator = createDmnDecisionEvaluator();
  const result = await evaluator.evaluate({ ...request, decisionRequirementsXml: fixture('rules.dmn').content, input: { amount: 150 } });
  const { matchedRules } = result.decisions[0];
  assert.deepEqual(
    matchedRules.map((r) => [r.ruleId, r.evaluatedOutputs.length]),
    [
      ['r1', 1],
      ['r2', 0],
    ],
  );
});
