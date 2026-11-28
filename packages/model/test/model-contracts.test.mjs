import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as root from '../dist/index.js';
import { checkBaseRevision, MODEL_PROFILE, MODEL_SCHEMAS, validateDecisionModel, validateWorkflowModel } from '../dist/model/index.js';

const { isIanaZone, isLocalDate, SUPPORTED_CURRENCIES, CURRENCY_MINOR_UNITS, toMinorUnitMoney } = root;

import * as fixtures from './fixtures/models.mjs';

const patch = (value, mutate) => {
  const copy = fixtures.clone(value);
  mutate(copy);
  return copy;
};
const invalid = (result) => {
  assert.equal(result.status, 'invalid');
  return result.diagnostics;
};
const e5 = fixtures.workflowModel.edges.findIndex((edge) => edge.id === 'e5');
const has = (diagnostics, expected) => diagnostics.some((d) => Object.entries(expected).every(([key, value]) => JSON.stringify(d[key]) === JSON.stringify(value)));

test('canonical workflow and decision models validate through generated standalone validators', () => {
  assert.equal(validateWorkflowModel(fixtures.workflowModel).status, 'valid', JSON.stringify(validateWorkflowModel(fixtures.workflowModel).diagnostics));
  assert.equal(validateDecisionModel(fixtures.decisionModel).status, 'valid', JSON.stringify(validateDecisionModel(fixtures.decisionModel).diagnostics));
  assert.equal(root.validateWorkflowModel, validateWorkflowModel, 'portable root export is the model authority');
  assert.equal(MODEL_SCHEMAS.workflow.schema, fixtures.workflowModel.schema);
  assert.equal(MODEL_SCHEMAS.decision.schema, fixtures.decisionModel.schema);
  assert.equal(MODEL_SCHEMAS.workflow.profile, 'rice-flow-bounded-v1');
  assert.equal(MODEL_PROFILE.id, fixtures.workflowModel.profile.id);
});

test('model diagnostics carry stable field paths plus node, edge, decision and rule identities', () => {
  const badOperation = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[2].operation.version = 'latest';
      }),
    ),
  );
  assert.ok(has(badOperation, { path: ['nodes', 2, 'operation', 'version'], code: 'schema.pattern', nodeId: 'reroute' }), JSON.stringify(badOperation));
  const script = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[2].script = 'fetch(url)';
      }),
    ),
  );
  assert.ok(has(script, { path: ['nodes', 2, 'script'], code: 'schema.unexpected-field', nodeId: 'reroute' }), JSON.stringify(script));
  const missingZone = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        delete m.nodes[3].deadline.sourceZone;
      }),
    ),
  );
  assert.ok(has(missingZone, { path: ['nodes', 3, 'deadline', 'sourceZone'], code: 'schema.required', nodeId: 'await-handover' }), JSON.stringify(missingZone));
  const duplicate = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[5].id = 'done';
      }),
    ),
  );
  assert.ok(has(duplicate, { path: ['nodes', 5, 'id'], code: 'identity.duplicate-node', nodeId: 'done' }), JSON.stringify(duplicate));
  const dangling = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.edges[1].to = 'nowhere';
      }),
    ),
  );
  assert.ok(has(dangling, { path: ['edges', 1, 'to'], code: 'identity.unknown-node', edgeId: 'e2' }), JSON.stringify(dangling));
  const outcomeSource = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.edges[e5] = { id: 'e5', from: 'reroute', to: 'await-handover', kind: 'outcome', outcome: 'permit' };
      }),
    ),
  );
  assert.ok(has(outcomeSource, { path: ['edges', e5, 'kind'], code: 'identity.edge-source-kind', edgeId: 'e5' }), JSON.stringify(outcomeSource));
  const unpinned = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.dependencies.decisionReleases = [];
      }),
    ),
  );
  assert.ok(has(unpinned, { path: ['nodes', 1, 'decision'], code: 'identity.unpinned-decision', nodeId: 'eligibility' }), JSON.stringify(unpinned));
  const deadlineType = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.inputs[3].type = 'string';
      }),
    ),
  );
  assert.ok(has(deadlineType, { path: ['nodes', 3, 'deadline', 'binding'], code: 'identity.binding-type' }), JSON.stringify(deadlineType));
  const join = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes.push({ id: 'join-1', kind: 'join', parallel: 'reroute' });
      }),
    ),
  );
  assert.ok(has(join, { path: ['nodes', 6, 'parallel'], code: 'identity.join-parallel', nodeId: 'join-1' }), JSON.stringify(join));
  const ruleRef = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].rules[1].when[0].input = 'serviceDate';
      }),
    ),
  );
  assert.ok(
    has(ruleRef, { path: ['decisions', 0, 'rules', 1, 'when', 0, 'input'], code: 'identity.unknown-input', decisionId: 'reroute-allowed', ruleId: 'r2' }),
    JSON.stringify(ruleRef),
  );
  const cycle = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].requires = ['service-window'];
      }),
    ),
  );
  assert.ok(has(cycle, { code: 'identity.dependency-cycle' }), JSON.stringify(cycle));
});

test('model null, exact money, timezone and revision contracts', () => {
  for (const minorUnits of [1250.5, '125000', -1, 2 ** 53]) {
    const diagnostics = invalid(
      validateDecisionModel(
        patch(fixtures.decisionModel, (m) => {
          m.decisions[0].rules[0].when[0].test.value.value.minorUnits = minorUnits;
        }),
      ),
    );
    assert.ok(
      diagnostics.some((d) => d.path.join('/') === 'decisions/0/rules/0/when/0/test/value/value/minorUnits'),
      JSON.stringify(diagnostics),
    );
  }
  const nullLiteral = patch(fixtures.decisionModel, (m) => {
    m.decisions[0].rules[0].then[0].value = { type: 'null' };
  });
  assert.equal(validateDecisionModel(nullLiteral).status, 'valid');
  invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].rules[0].then[0].value = null;
      }),
    ),
  );
  invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].rules[0].then[0].value = { type: 'null', value: null };
      }),
    ),
  );
  invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.inputs[1].nullable = 'true';
      }),
    ),
  );
  const calendar = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[1].rules[0].when[0].test.max.value = '2026-02-29';
      }),
    ),
  );
  assert.ok(has(calendar, { path: ['decisions', 1, 'rules', 0, 'when', 0, 'test', 'max', 'value'], code: 'value.calendar-date', ruleId: 'w1' }), JSON.stringify(calendar));
  for (const zone of ['EST', 'America/', '+03:00']) {
    invalid(
      validateDecisionModel(
        patch(fixtures.decisionModel, (m) => {
          m.context.zone = zone;
        }),
      ),
    );
  }
  invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        delete m.context.zone;
      }),
    ),
  );
  for (const revision of [-1, 1.5, '2']) invalid(validateDecisionModel({ ...fixtures.decisionModel, revision }));
  assert.deepEqual(checkBaseRevision(fixtures.workflowModel, 3), { status: 'current' });
  assert.deepEqual(checkBaseRevision(fixtures.workflowModel, 4), { status: 'stale', expected: 3, current: 4 });
  assert.deepEqual(checkBaseRevision(fixtures.decisionModel, null), { status: 'current' });
  assert.deepEqual(checkBaseRevision(fixtures.decisionModel, 1), { status: 'stale', expected: null, current: 1 });
});

test('profile bounds: over-bound models are rejected with field paths', () => {
  const endNodes = (count) => Array.from({ length: count }, (_, index) => ({ id: `end-${index}`, kind: 'end', disposition: 'held' }));
  const tooMany = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes.push(...endNodes(151 - m.nodes.length));
      }),
    ),
  );
  assert.ok(has(tooMany, { path: ['nodes'], code: 'schema.maxItems' }), JSON.stringify(tooMany.slice(0, 3)));
  assert.equal(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes.push(...endNodes(150 - m.nodes.length));
      }),
    ).status,
    'valid',
    'exactly 150 nodes is within the profile',
  );
  const repeat = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes.push({
          id: 'retry',
          kind: 'repeat',
          body: 'reroute',
          maxIterations: 26,
          exitWhen: { binding: 'caseId', op: 'eq', value: { type: 'string', value: 'x' } },
          deadline: { kind: 'duration', duration: 'PT1H' },
        });
      }),
    ),
  );
  assert.ok(has(repeat, { path: ['nodes', 6, 'maxIterations'], code: 'schema.maximum', nodeId: 'retry' }), JSON.stringify(repeat));
  const horizon = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[3].deadline = { kind: 'duration', duration: 'P30DT1S' };
      }),
    ),
  );
  assert.ok(has(horizon, { path: ['nodes', 3, 'deadline', 'duration'], code: 'bounds.timer-horizon', nodeId: 'await-handover' }), JSON.stringify(horizon));
  assert.equal(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[3].deadline = { kind: 'duration', duration: 'P30D' };
      }),
    ).status,
    'valid',
  );
  const longId = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.modelId = 'a'.repeat(129);
      }),
    ),
  );
  assert.ok(has(longId, { path: ['modelId'], code: 'schema.pattern' }), JSON.stringify(longId));
  assert.equal(validateWorkflowModel({ ...fixtures.workflowModel, modelId: 'a'.repeat(128) }).status, 'valid');
  const rules = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].rules = Array.from({ length: 201 }, (_, index) => ({ id: `r${index}`, when: [], then: [{ output: 'permit', value: { type: 'boolean', value: true } }] }));
      }),
    ),
  );
  assert.ok(has(rules, { path: ['decisions', 0, 'rules'], code: 'schema.maxItems', decisionId: 'reroute-allowed' }), JSON.stringify(rules));
  const list = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].rules[1].when[0].test = { op: 'in', values: Array.from({ length: 65 }, (_, index) => ({ type: 'integer', value: index })) };
      }),
    ),
  );
  assert.ok(has(list, { path: ['decisions', 0, 'rules', 1, 'when', 0, 'test', 'values'], code: 'schema.maxItems', ruleId: 'r2' }), JSON.stringify(list));
  const depth = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        const chain = Array.from({ length: 7 }, (_, index) => ({ ...fixtures.clone(m.decisions[0]), id: `d${index}`, requires: index === 0 ? [] : [`d${index - 1}`] }));
        m.decisions = chain;
      }),
    ),
  );
  assert.ok(has(depth, { path: ['decisions', 6, 'requires'], code: 'bounds.dependency-depth', decisionId: 'd6' }), JSON.stringify(depth));
  const nested = (levels) =>
    patch(fixtures.workflowModel, (m) => {
      for (let level = 0; level < levels; level++) m.nodes.push({ id: `seq-${level}`, kind: 'sequence', steps: [level + 1 < levels ? `seq-${level + 1}` : 'reroute'] });
    });
  assert.equal(validateWorkflowModel(nested(8)).status, 'valid', 'eight containers nest the action eight levels deep');
  const tooDeep = invalid(validateWorkflowModel(nested(9)));
  assert.ok(has(tooDeep, { path: ['nodes', 2], code: 'bounds.nesting-depth', nodeId: 'reroute' }), JSON.stringify(tooDeep));
  const recursive = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes.push({ id: 'loop-a', kind: 'sequence', steps: ['loop-b'] }, { id: 'loop-b', kind: 'sequence', steps: ['loop-a'] });
      }),
    ),
  );
  assert.ok(has(recursive, { code: 'identity.containment-cycle' }), JSON.stringify(recursive));
  const bulky = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        const bindings = Array.from({ length: 64 }, (_, index) => ({
          name: `value${index}`,
          type: 'string',
          source: { kind: 'literal', value: { type: 'string', value: 'x'.repeat(64) } },
        }));
        for (let index = 0; index < 140; index++)
          m.nodes.push({ id: `bulk-${index}`, kind: 'action', operation: { id: 'demo.noop', version: '1.0.0' }, inputs: bindings, idempotencyBinding: 'value0' });
      }),
    ),
  );
  assert.ok(has(bulky, { path: [], code: 'bounds.semantic-bytes' }), JSON.stringify(bulky.slice(0, 2)));
  const wait = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes.push({
          id: 'await-ack',
          kind: 'event-wait',
          event: { id: 'custody.ack', version: '1.0.0' },
          correlationBinding: 'caseId',
          deadline: { kind: 'duration', duration: 'P31D' },
        });
      }),
    ),
  );
  assert.ok(has(wait, { path: ['nodes', 6, 'deadline', 'duration'], code: 'bounds.wait-deadline', nodeId: 'await-ack' }), JSON.stringify(wait));
});

test('profile exclusions: excluded constructs and superseded terminology are rejected with field paths', () => {
  const unknownKind = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[1].kind = 'script';
      }),
    ),
  );
  assert.ok(has(unknownKind, { path: ['nodes', 1, 'kind'], nodeId: 'eligibility' }), JSON.stringify(unknownKind));
  const race = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.edges[e5].kind = 'race-winner';
      }),
    ),
  );
  assert.ok(has(race, { path: ['edges', e5, 'kind'], edgeId: 'e5' }), JSON.stringify(race));
  const hitPolicy = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[0].hitPolicy = 'COLLECT';
      }),
    ),
  );
  assert.ok(has(hitPolicy, { path: ['decisions', 0, 'hitPolicy'], code: 'schema.enum', decisionId: 'reroute-allowed' }), JSON.stringify(hitPolicy));
  const succeeded = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.nodes[4].disposition = 'succeeded';
      }),
    ),
  );
  assert.ok(has(succeeded, { path: ['nodes', 4, 'disposition'], code: 'schema.enum', nodeId: 'done' }), JSON.stringify(succeeded));
  const oldProfile = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.profile = { id: 'rice-flow-workflow-bounded', configurationVersion: 1 };
      }),
    ),
  );
  assert.ok(has(oldProfile, { path: ['profile', 'id'], code: 'schema.const' }), JSON.stringify(oldProfile));
  const idType = invalid(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.inputs[0].type = 'id';
      }),
    ),
  );
  assert.ok(has(idType, { path: ['inputs', 0, 'type'], code: 'schema.enum' }), JSON.stringify(idType));
  const evaluator = invalid(
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.evaluator.id = 'feelin';
      }),
    ),
  );
  assert.ok(has(evaluator, { path: ['evaluator', 'id'], code: 'schema.discriminator' }), JSON.stringify(evaluator));
  for (const outcome of ['require-evidence', 'hold', 'conflict', 'error']) {
    assert.equal(
      validateWorkflowModel(
        patch(fixtures.workflowModel, (m) => {
          m.edges.push({ id: `o-${outcome}`, from: 'eligibility', to: 'held', kind: 'outcome', outcome });
        }),
      ).status,
      'valid',
      outcome,
    );
  }
  for (const kind of ['late', 'expiry', 'compensate', 'exhausted', 'cancel', 'timeout']) {
    assert.equal(
      validateWorkflowModel(
        patch(fixtures.workflowModel, (m) => {
          m.edges.push({ id: `k-${kind}`, from: 'reroute', to: 'held', kind });
        }),
      ).status,
      'valid',
      kind,
    );
  }
});

test('portable value helpers and canonical JSON Schema agree on shared value shapes (explicit equivalence)', async () => {
  const common = JSON.parse(await readFile(new URL('../schema/model/common.schema.json', import.meta.url), 'utf8')).definitions;
  assert.deepEqual([...common.CurrencyCode.enum].sort(), [...SUPPORTED_CURRENCIES].sort());
  const withZone = (zone) =>
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.context.zone = zone;
      }),
    ).status === 'valid';
  const apiZone = (zone) => isIanaZone(zone);
  for (const zone of [
    'America/Toronto',
    'America/Argentina/Buenos_Aires',
    'UTC',
    'Etc/UTC',
    'Etc/GMT-14',
    'Asia/Amman',
    'EST',
    'utc',
    'Etc/GMT+15',
    'America/',
    'Europe/A',
    'Pacific/Port_Moresby',
  ]) {
    assert.equal(withZone(zone), apiZone(zone), `zone equivalence for ${zone}`);
  }
  const withDate = (value) =>
    validateDecisionModel(
      patch(fixtures.decisionModel, (m) => {
        m.decisions[1].rules[0].when[0].test.min.value = value;
      }),
    ).status === 'valid';
  const apiDate = (value) => isLocalDate(value);
  for (const value of ['2028-02-29', '2026-02-29', '2026-04-31', '2026-12-31', '2026-00-10', '2026-1-01', '0000-01-01']) {
    assert.equal(withDate(value), apiDate(value), `local date equivalence for ${value}`);
  }
  for (const currency of SUPPORTED_CURRENCIES) {
    const units = CURRENCY_MINOR_UNITS[currency];
    const api = { amount: units === 0 ? '7' : `7.${'0'.repeat(units - 1)}1`, currency };
    const minor = toMinorUnitMoney(api);
    const model = patch(fixtures.decisionModel, (m) => {
      for (const rule of m.decisions[0].rules) rule.when[0].test.value.value = minor;
    });
    assert.equal(validateDecisionModel(model).status, 'valid', currency);
  }
});
