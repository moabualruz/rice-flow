// XPath runs in the token engine: an exclusive gateway routes on XPath conditions through `byLanguage`, and an unevaluable
// condition raises an incident instead of failing the step (ADR 0001 ruling 2026-12-01).
import assert from 'node:assert/strict';
import test from 'node:test';
import { sealIr } from '@moabualruz/rice-flow-bpmn';
import { byLanguage, start } from '@moabualruz/rice-flow-bpmn-runtime';
import { xpathCompiler, xpathLanguageEvaluator } from '../src/index.ts';

const KEY = { start: '2251799813685248', end: '2251799813785248' };
const NOW = '2026-01-01T00:00:00.000Z';
const noFeel = { evaluate: () => ({ ok: false, message: 'no FEEL in this test' }) };
const env = { now: NOW, feel: byLanguage({ feel: noFeel, xpath: xpathLanguageEvaluator }) };
const FEEL_ID = { id: 'test-feel', version: '0', implementationDigest: '0'.repeat(64) };

function gatewayIr(yes) {
  const condition = typeof yes === 'string' ? xpathCompiler.compile(yes, {}, 'boolean') : yes;
  const element = (kind, id, extra = {}) => ({ kind, id, scope: 'p', ...extra });
  return sealIr({
    schema: 'rice-flow.bpmn-ir/1',
    bpmnProcessId: 'p',
    feel: FEEL_ID,
    evaluators: { xpath: xpathCompiler.identity },
    elements: [
      element('endEvent', 'approved', { event: { type: 'none' } }),
      element('gateway', 'g', { gatewayType: 'exclusive', default: 'no' }),
      element('endEvent', 'rejected', { event: { type: 'none' } }),
      element('startEvent', 's', { event: { type: 'none' } }),
    ],
    flows: [
      { id: 'no', scope: 'p', source: 'g', target: 'rejected', isDefault: true },
      { id: 's-g', scope: 'p', source: 's', target: 'g', isDefault: false },
      { id: 'yes', scope: 'p', source: 'g', target: 'approved', isDefault: false, condition },
    ],
    scopes: [{ id: 'p', kind: 'process', elements: ['approved', 'g', 'rejected', 's'], startEvents: ['s'] }],
    messages: [],
    signals: [],
    errors: [],
    escalations: [],
    dataObjects: [],
    dataStores: [],
    source: { format: 'bpmn', resourceSha256: '0'.repeat(64) },
  });
}

const run = (ir, variables) => start(ir, { type: 'start', variables, key: KEY }, env);
const completedThrough = (commands) => commands.filter((c) => c.type === 'project').flatMap((c) => c.records ?? []);

test('an exclusive gateway follows the XPath condition over process variables', () => {
  const ir = gatewayIr("bpmn:getDataObject('clarified') = 'yes'");
  for (const [clarified, end] of [
    ['yes', 'approved'],
    ['no', 'rejected'],
  ]) {
    const { commands } = run(ir, { clarified });
    const complete = commands.find((c) => c.type === 'complete');
    assert.ok(complete, `the instance completes for ${clarified}`);
    const ended = JSON.stringify(completedThrough(commands));
    assert.ok(ended.includes(`"${end}"`), `${clarified} ends at ${end}`);
  }
});

test('an unevaluable condition raises an incident and the step still succeeds', () => {
  const ir = gatewayIr({ kind: 'unevaluable', source: "Service Level == 'Premium'", language: 'http://www.w3.org/1999/XPath', reason: 'XPath: syntax' });
  const { commands } = run(ir, {});
  assert.ok(commands.some((c) => c.type === 'raiseIncident'));
  assert.equal(
    commands.some((c) => c.type === 'complete'),
    false,
  );
});
