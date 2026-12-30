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

test('matched rule indexes keep the first duplicate and read rule ids linearly', async (t) => {
  const size = 64;
  const ids = Array.from({ length: size }, (_, i) => `rule${i}`);
  const rules = ids.map((id, i) => `<rule id="${id}"><inputEntry><text>-</text></inputEntry><outputEntry><text>${i}</text></outputEntry></rule>`);
  const decisionRequirementsXml = fixture('rules.dmn').content.replace(/<rule id="r1">[\s\S]*<\/rule>/, rules.join(''));
  let reads = 0;
  // Count accesses to the compiled table as the evaluator builds the history.
  const entries = Object.entries;
  t.mock.method(Object, 'entries', (object) => {
    const table = object?.discount?.logic;
    if (table?.kind === 'decisionTable' && table.rules.length === size) {
      table.rules.push({ ...table.rules[0] });
      for (const rule of table.rules) {
        const id = rule.id;
        Object.defineProperty(rule, 'id', {
          get() {
            reads++;
            return id;
          },
        });
      }
    }
    return entries(object);
  });
  const result = await createDmnDecisionEvaluator().evaluate({ ...request, decisionRequirementsXml, input: { amount: 1 } });
  assert.equal(result.output, 0);
  assert.deepEqual(
    result.decisions[0].matchedRules.map((r) => [r.ruleId, r.ruleIndex]),
    ids.map((id, i) => [id, i + 1]),
  );
  assert.ok(reads > 0 && reads <= size * 4, `${reads} id reads for ${size} rules`);
});

test('a late evaluation returns the first committed answer and keeps its version', async () => {
  const evaluator = createDmnDecisionEvaluator();
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let attempts = 0;
  const h = makeHarness({
    evaluator: {
      async evaluate(input) {
        const result = await evaluator.evaluate(input);
        if (++attempts === 1) {
          ready.resolve();
          await resume.promise;
        }
        return result;
      },
    },
  });
  const rules = fixture('rules.dmn');
  await h.deployments.deploy({ resources: [rules] });
  const evaluate = () => h.decide({ ...request, variables: { amount: 150 } });
  const late = evaluate();
  await ready.promise;
  await h.deployments.deploy({ resources: [{ ...rules, content: rules.content.replace('0.1', '0.2') }] });
  const winner = await evaluate();
  resume.resolve();
  assert.equal(winner.output, 0.2);
  assert.deepEqual(await late, winner);
  assert.deepEqual(await evaluate(), winner);
  assert.equal(attempts, 2);
  const rows = await h.store.projections.search('decisionInstance', {});
  assert.deepEqual(
    rows.items.map((r) => [r.decisionDefinitionVersion, r.result]),
    [[2, '0.2']],
  );
});

test('identical redeployment replans when deletion wins after the requirements lookup', async (t) => {
  const h = makeHarness({ evaluator: createDmnDecisionEvaluator() });
  const resources = [fixture('rules.dmn')];
  await h.deployments.deploy({ resources });
  const p = h.store.projections;
  const latest = p.latestVersion;
  let deleted = false;
  t.mock.method(p, 'latestVersion', async (...args) => {
    const row = await latest(...args);
    if (!deleted && args[0] === 'decisionRequirements') {
      deleted = true;
      assert.equal(await p.deleteDecisionRequirements(row.decisionRequirementsKey), 1);
    }
    return row;
  });
  const { deployments } = await h.deployments.deploy({ resources });
  assert.ok(deleted);
  const { decisionDefinitionKey } = deployments[0].decisionDefinition;
  const result = await h.decide({ ...request, decisionDefinitionKey, variables: { amount: 150 } });
  assert.equal(result.output, 0.1);
});
