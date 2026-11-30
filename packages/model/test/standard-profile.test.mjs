// The standards engine family profile (ADR 0001): rice-flow-standard-v1 lives beside rice-flow-bounded-v1 in the same
// profile format and checker, and never changes what the bounded profile export exposes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { boundedProfile, checkProfileConsistency, isConstructSupported, modelProfile } from '../dist/profile.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '../..');
const standardPath = join(packageRoot, 'profile/rice-flow-standard-v1.json');
const standard = JSON.parse(readFileSync(standardPath, 'utf8'));
const bounded = JSON.parse(readFileSync(join(packageRoot, 'profile/rice-flow-bounded-v1.json'), 'utf8'));
const supported = new Set(standard.constructs.filter((construct) => construct.status === 'supported').map((construct) => construct.id));

test('the standard profile has its own id and passes the shared profile checker with the default conventions', () => {
  assert.equal(standard.profileId, 'rice-flow-standard-v1');
  assert.equal(standard.format, bounded.format);
  assert.notEqual(standard.profileId, bounded.profileId);
  assert.deepEqual(checkProfileConsistency(standard), []);
});

test('the package exports the standard profile document beside the generated bounded view', () => {
  const resolved = fileURLToPath(import.meta.resolve('@moabualruz/rice-flow-model/profile/rice-flow-standard-v1.json'));
  assert.equal(resolved, standardPath);
  // The generated profile view stays the bounded profile: adding the standard document changes no bounded export.
  assert.equal(modelProfile.id, 'rice-flow-bounded-v1');
  assert.equal(boundedProfile.profileId, 'rice-flow-bounded-v1');
  assert.equal(isConstructSupported('bpmn.gateway.inclusive'), false);
});

test('repository sources resolve to files containing their verbatim anchor', () => {
  for (const source of standard.sources.filter((entry) => entry.kind === 'repository')) {
    assert.ok(readFileSync(join(repoRoot, source.path), 'utf8').includes(source.anchor), `${source.id}: anchor not found in ${source.path}`);
  }
});

test('the Temporal source pin is the same digest the bounded profile records', () => {
  const pin = (doc) => doc.sources.find((source) => source.id === 'UP-temporal-constants');
  assert.equal(pin(standard).url, pin(bounded).url);
  assert.equal(pin(standard).sha256, pin(bounded).sha256);
});

test('the profile covers the full BPMN 2.0.2 scope of ADR 0001', () => {
  const required = [
    'bpmn.process',
    'bpmn.collaboration',
    ...['none', 'service', 'send', 'receive', 'user', 'manual', 'script', 'businessRule'].map((kind) => `bpmn.task.${kind}`),
    'bpmn.subprocess.embedded',
    'bpmn.subprocess.event',
    'bpmn.subprocess.transaction',
    'bpmn.call-activity',
    ...['exclusive', 'parallel', 'inclusive', 'complex', 'event-based'].map((kind) => `bpmn.gateway.${kind}`),
    ...['start', 'intermediate-catch', 'intermediate-throw', 'boundary', 'end'].map((kind) => `bpmn.event.${kind}`),
    ...['message', 'signal', 'timer', 'error', 'escalation', 'compensation', 'conditional', 'link', 'cancel', 'terminate', 'multiple', 'parallel-multiple'].map(
      (kind) => `bpmn.eventdef.${kind}`,
    ),
    'bpmn.sem.boundary-interrupting',
    'bpmn.sem.boundary-non-interrupting',
    'bpmn.sem.loop-standard',
    'bpmn.sem.multi-instance',
    'bpmn.sem.data',
    'bpmn.sem.token',
    'bpmn.sem.standard-interchange',
    'bpmn.sem.camunda7',
    'bpmn.sem.camunda8',
  ];
  for (const id of required) assert.ok(supported.has(id), id);
});

test('the profile covers the full DMN 1.5 and FEEL scope of ADR 0001', () => {
  const required = [
    ...['UNIQUE', 'FIRST', 'PRIORITY', 'ANY', 'COLLECT', 'RULE_ORDER', 'OUTPUT_ORDER'].map((policy) => `dmn.hit.${policy}`),
    ...['SUM', 'MIN', 'MAX', 'COUNT'].map((agg) => `dmn.hit.COLLECT.${agg}`),
    ...['decision-table', 'literal-expression', 'context', 'list', 'relation', 'invocation', 'function-definition', 'conditional', 'filter', 'iterator'].map(
      (kind) => `dmn.boxed.${kind}`,
    ),
    'dmn.bkm',
    'dmn.decision-service',
    'dmn.item-definition',
    'dmn.import',
    'feel.full',
    'feel.decimal',
    'feel.temporal',
    'feel.range',
    'feel.external-java',
  ];
  for (const id of required) assert.ok(supported.has(id), id);
});

test('safety exclusions carry over: no in-process model code and no host time', () => {
  for (const id of ['bpmn.x.embedded-code', 'bpmn.x.ambient-time', 'feel.x.ambient-time']) {
    const construct = standard.constructs.find((entry) => entry.id === id);
    assert.equal(construct?.status, 'excluded', id);
  }
});

test('continue-as-new and fan-out bounds sit under the pinned Temporal limits', () => {
  const value = (id) => standard.bounds.find((bound) => bound.id === id).value;
  assert.ok(value('bpmn.execution.continueAsNewAtUpdates') < value('temporal.maxTotalUpdates'));
  assert.ok(value('bpmn.multiInstance.maxInlineWidth') < value('temporal.maxPendingActivities'));
  const broken = structuredClone(standard);
  broken.bounds.find((bound) => bound.id === 'bpmn.execution.continueAsNewAtUpdates').value = 2000;
  assert.ok(checkProfileConsistency(broken).some((problem) => /inv.updates-under-limit fails/.test(problem)));
});

test('the bounded profile keeps its standard interchange exclusion', () => {
  const exclusion = bounded.constructs.find((construct) => construct.id === 'wf.x.standard-interchange');
  assert.equal(exclusion.status, 'excluded');
  assert.equal(isConstructSupported('wf.x.standard-interchange'), false);
});
