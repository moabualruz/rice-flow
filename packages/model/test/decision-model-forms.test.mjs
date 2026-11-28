// PR17 decision-model forms: pinned evaluator identity with activation role, constant-or-fact outputs, closed
// enum sets, DRG data flow from required decisions, and local-date/instant order and range tests.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as root from '../dist/index.js';
import { evaluatorRole, isActivatableEvaluator, MODEL_BOUNDS, MODEL_EVALUATORS, validateDecisionModel, validateWorkflowModel } from '../dist/model/index.js';
import * as fixtures from './fixtures/models.mjs';

const patch = (value, mutate) => {
  const copy = fixtures.clone(value);
  mutate(copy);
  return copy;
};
const diagnosticsOf = (model) => {
  const result = validateDecisionModel(model);
  assert.equal(result.status, 'invalid', 'expected invalid');
  return result.diagnostics;
};
const has = (diagnostics, expected) => diagnostics.some((d) => Object.entries(expected).every(([key, value]) => JSON.stringify(d[key]) === JSON.stringify(value)));
const expectDiagnostic = (model, expected) => {
  const diagnostics = diagnosticsOf(model);
  assert.ok(has(diagnostics, expected), JSON.stringify(diagnostics));
};
const valid = (model) => {
  const result = validateDecisionModel(model);
  assert.equal(result.status, 'valid', JSON.stringify(result.diagnostics));
};
const profile = JSON.parse(await readFile(new URL('../profile/rice-flow-bounded-v1.json', import.meta.url), 'utf8'));
const base = fixtures.decisionModel;
const route = base.decisions.findIndex((decision) => decision.id === 'recovery-route');
const OWNED = { id: '@moabualruz/rice-flow-decision-engine', kind: 'bounded-table', version: '1.0.0' };
const ORACLE = { id: '@floken-io/dmn', kind: 'floken-guarded', version: '0.0.3' };
const ruleWhen = (m, rule, input) => m.decisions[route].rules[rule].when.find((entry) => entry.input === input);
const at = (rule, input) => base.decisions[route].rules[rule].when.findIndex((entry) => entry.input === input);

test('every new form validates: owned evaluator, enum sets, decision-output column, fact output, instant and local-date tests', () => {
  valid(base);
  assert.deepEqual(base.evaluator, OWNED);
  assert.equal(route, 2);
  // The same cutoff written with an offset and in UTC is one instant; both encodings are accepted.
  valid(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test.value.value = '2026-11-01T22:00:00.000Z';
    }),
  );
  // Local-date and instant range tests, exclusive and inclusive.
  valid(
    patch(base, (m) => {
      ruleWhen(m, 1, 'handoverAt').test = {
        op: 'between',
        min: { type: 'instant', value: '2026-11-01T22:00:00Z' },
        max: { type: 'instant', value: '2026-11-02T08:00:00+05:30' },
        inclusive: false,
      };
    }),
  );
  for (const op of ['lt', 'le', 'gt', 'ge'])
    valid(
      patch(base, (m) => {
        ruleWhen(m, 0, 'serviceDate').test = { op, value: { type: 'local-date', value: '2026-11-01' } };
      }),
    );
  // Equality and literal-list tests on instants and local dates.
  valid(
    patch(base, (m) => {
      ruleWhen(m, 1, 'handoverAt').test = { op: 'in', values: [{ type: 'instant', value: '2026-11-01T22:00:00Z' }, { type: 'null' }] };
    }),
  );
  valid(
    patch(base, (m) => {
      ruleWhen(m, 1, 'serviceDate').test = { op: 'ne', value: { type: 'local-date', value: '2026-11-01' } };
    }),
  );
  // A fact output on a non-enum type, and the default branch with constant-or-fact outputs.
  valid(
    patch(base, (m) => {
      m.decisions[route].outputs.push({ id: 'limit', type: 'money-exact-decimal' });
      m.decisions[route].rules[0].then.push({ output: 'limit', value: { type: 'fact', input: 'declaredValue' } });
      m.decisions[route].rules[1].then.push({ output: 'limit', value: { type: 'null' } });
      m.decisions[route].noMatch = {
        kind: 'default',
        then: [
          { output: 'outcome', value: { type: 'enum', value: 'deny' } },
          { output: 'review', value: { type: 'fact', input: 'reviewTier' } },
          { output: 'cutoff', value: { type: 'fact', input: 'handoverAt' } },
          { output: 'limit', value: { type: 'fact', input: 'insuredValue' } },
        ],
      };
    }),
  );
  // An enum fact output into an output whose closed set is a superset, and an enum decision-output column.
  valid(
    patch(base, (m) => {
      m.decisions.push({
        id: 'review-gate',
        name: 'Review gate',
        hitPolicy: 'FIRST',
        inputs: [{ name: 'routeOutcome', decision: 'recovery-route', output: 'outcome' }],
        outputs: [{ id: 'gate', type: 'enum', values: ['open', 'closed'] }],
        rules: [
          {
            id: 'g1',
            when: [{ input: 'routeOutcome', test: { op: 'in', values: [{ type: 'enum', value: 'permit' }] } }],
            then: [{ output: 'gate', value: { type: 'enum', value: 'open' } }],
          },
        ],
        noMatch: { kind: 'default', then: [{ output: 'gate', value: { type: 'enum', value: 'closed' } }] },
        requires: ['recovery-route'],
      });
    }),
  );
});

test('evaluator identity: owned and differential-oracle pins validate; only the owned identity is activatable', () => {
  assert.deepEqual(
    MODEL_EVALUATORS.map(({ id, kind, version, role }) => ({ id, kind, version, role })),
    profile.constructs.find((entry) => entry.id === 'dmn.evaluator-identity').evaluators,
  );
  assert.equal(root.MODEL_EVALUATORS, MODEL_EVALUATORS);
  valid(
    patch(base, (m) => {
      m.evaluator = { ...ORACLE };
    }),
  );
  assert.equal(evaluatorRole(OWNED), 'activatable');
  assert.equal(evaluatorRole(ORACLE), 'differential-oracle');
  assert.equal(isActivatableEvaluator(OWNED), true);
  assert.equal(isActivatableEvaluator(ORACLE), false);
  assert.equal(evaluatorRole({ ...OWNED, version: '1.0.1' }), undefined);
  assert.equal(Object.isFrozen(MODEL_EVALUATORS) && Object.isFrozen(MODEL_EVALUATORS[0]), true);
  expectDiagnostic(
    patch(base, (m) => {
      m.evaluator = { id: '@moabualruz/rice-flow-decision-engine', version: '1.0.0' };
    }),
    { path: ['evaluator', 'kind'], code: 'schema.required' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.evaluator.version = '1.0.1';
    }),
    { path: ['evaluator', 'version'], code: 'schema.const' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.evaluator.kind = 'floken-guarded';
    }),
    { path: ['evaluator', 'kind'], code: 'schema.const' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.evaluator = { ...ORACLE, kind: 'floken-raw' };
    }),
    { path: ['evaluator', 'kind'], code: 'schema.const' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.evaluator.id = 'feelin';
    }),
    { path: ['evaluator', 'id'], code: 'schema.discriminator' },
  );
});

test('D3: an unknown route is required on required inputs and forbidden on optional inputs (decision and workflow)', () => {
  const required = base.inputs.findIndex((input) => input.required);
  const optional = base.inputs.findIndex((input) => !input.required);
  assert.ok(required >= 0 && optional >= 0);
  valid(base);
  expectDiagnostic(
    patch(base, (m) => {
      delete m.inputs[required].unknown;
    }),
    { path: ['inputs', required, 'unknown'], code: 'schema.required' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.inputs[optional].unknown = 'hold';
    }),
    { path: ['inputs', optional], code: 'schema.not' },
  );
  valid(
    patch(base, (m) => {
      m.inputs[optional].required = true;
      m.inputs[optional].unknown = 'deny';
    }),
  );
  valid(
    patch(base, (m) => {
      m.inputs[required].required = false;
      delete m.inputs[required].unknown;
    }),
  );
  const workflowInput = fixtures.workflowModel.inputs.findIndex((input) => input.required);
  assert.equal(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        delete m.inputs[workflowInput].unknown;
      }),
    ).status,
    'invalid',
  );
  assert.equal(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.inputs.push({ name: 'note', type: 'string', factPath: 'case.note', required: false, nullable: false, unknown: 'hold' });
      }),
    ).status,
    'invalid',
  );
  assert.equal(
    validateWorkflowModel(
      patch(fixtures.workflowModel, (m) => {
        m.inputs.push({ name: 'note', type: 'string', factPath: 'case.note', required: false, nullable: false });
      }),
    ).status,
    'valid',
  );
});

test('closed enum sets: required on enum inputs and outputs, forbidden elsewhere, unique, bounded, and literals must be members', () => {
  const riskBand = base.inputs.findIndex((input) => input.name === 'riskBand');
  expectDiagnostic(
    patch(base, (m) => {
      delete m.inputs[riskBand].values;
    }),
    { path: ['inputs', riskBand, 'values'], code: 'schema.required' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.inputs[0].values = ['cad'];
    }),
    { path: ['inputs', 0], code: 'schema.not' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.inputs[riskBand].values = ['low', 'low'];
    }),
    { path: ['inputs', riskBand, 'values'], code: 'schema.uniqueItems' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.inputs[riskBand].values = [];
    }),
    { path: ['inputs', riskBand, 'values'], code: 'schema.minItems' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.inputs[riskBand].values = Array.from({ length: MODEL_BOUNDS['model.maxEnumValues'] + 1 }, (_, index) => `v${index}`);
    }),
    { path: ['inputs', riskBand, 'values'], code: 'schema.maxItems' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      delete m.decisions[route].outputs[0].values;
    }),
    { path: ['decisions', route, 'outputs', 0, 'values'], code: 'schema.required', decisionId: 'recovery-route' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].outputs[2].values = ['x'];
    }),
    { path: ['decisions', route, 'outputs', 2], code: 'schema.not' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].outputs[0].values = ['permit', 'permit'];
    }),
    { path: ['decisions', route, 'outputs', 0, 'values'], code: 'schema.uniqueItems' },
  );
  // Invalid enum member in a test literal (input set) and in an output literal (output set).
  const riskAt = at(0, 'riskBand');
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test.values[1].value = 'extreme';
    }),
    { path: ['decisions', route, 'rules', 0, 'when', riskAt, 'test', 'values', 1, 'value'], code: 'type.enum-member', ruleId: 'before-cutoff' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].rules[1].then[0].value.value = 'require-evidence';
    }),
    { path: ['decisions', route, 'rules', 1, 'then', 0, 'value', 'value'], code: 'type.enum-member', ruleId: 'after-cutoff' },
  );
  // Enum workflow inputs carry the same closed-set rule (shared InputDeclaration).
  const workflow = patch(fixtures.workflowModel, (m) => {
    m.inputs.push({ name: 'tier', type: 'enum', factPath: 'policy.tier', required: true, nullable: false, unknown: 'hold' });
  });
  assert.equal(validateWorkflowModel(workflow).status, 'invalid');
  assert.equal(
    validateWorkflowModel(
      patch(workflow, (m) => {
        m.inputs.at(-1).values = ['standard'];
      }),
    ).status,
    'valid',
  );
});

test('outputs are typed constants or declared fact references, type-checked against the output', () => {
  const review = ['decisions', route, 'rules', 0, 'then', 1, 'value', 'input'];
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].rules[0].then[1].value.input = 'reviewLevel';
    }),
    { path: review, code: 'identity.unknown-input', ruleId: 'before-cutoff' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].rules[0].then[1].value.input = 'handoverAt';
    }),
    { path: review, code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].outputs[1].values = ['standard', 'none'];
    }),
    { path: review, code: 'type.enum-subset' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].rules[0].then[2].value = { type: 'local-date', value: '2026-11-01' };
    }),
    { path: ['decisions', route, 'rules', 0, 'then', 2, 'value'], code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].rules[0].then[1].value = { type: 'fact', input: 'reviewTier', path: 'policy.reviewTier' };
    }),
    { path: ['decisions', route, 'rules', 0, 'then', 1, 'value', 'path'], code: 'schema.unexpected-field' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].rules[0].then[1].value = { type: 'fact', input: 'policy.reviewTier' };
    }),
    { path: ['decisions', route, 'rules', 0, 'then', 1, 'value', 'input'], code: 'schema.pattern' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].noMatch = {
        kind: 'default',
        then: [
          { output: 'outcome', value: { type: 'fact', input: 'missingFact' } },
          { output: 'review', value: { type: 'null' } },
          { output: 'cutoff', value: { type: 'null' } },
        ],
      };
    }),
    { path: ['decisions', route, 'noMatch', 'then', 0, 'value', 'input'], code: 'identity.unknown-input' },
  );
});

test('DRG data flow: a column binds only an output of a required decision, without cycles or shadowing', () => {
  const column = ['decisions', route, 'inputs', 0];
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].requires = [];
    }),
    { path: [...column, 'decision'], code: 'identity.binding-not-required', decisionId: 'recovery-route' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].inputs[0].decision = 'service-window';
    }),
    { path: [...column, 'decision'], code: 'identity.binding-not-required' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].inputs[0].output = 'deny';
    }),
    { path: [...column, 'output'], code: 'identity.unknown-output' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].inputs[0].name = 'riskBand';
    }),
    { path: [...column, 'name'], code: 'identity.column-shadows-input' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].inputs.push('riskBand');
    }),
    { path: ['decisions', route, 'inputs', 4], code: 'identity.duplicate-column' },
  );
  // InputColumn is string | object without a discriminator: a malformed object column reports the real missing field
  // plus the string-branch type error and the oneOf summary (known, documented diagnostic set).
  const malformed = diagnosticsOf(
    patch(base, (m) => {
      delete m.decisions[route].inputs[0].output;
    }),
  );
  assert.deepEqual(
    malformed.map((d) => `${d.path.join('/')} ${d.code}`).sort(),
    [`${column.join('/')} schema.oneOf`, `${column.join('/')} schema.type`, `${[...column, 'output'].join('/')} schema.required`].sort(),
  );
  // Self binding and cycles through requires are rejected; the binding graph is a subset of requires.
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[route].requires.push('recovery-route');
      m.decisions[route].inputs[0].decision = 'recovery-route';
      m.decisions[route].inputs[0].output = 'outcome';
    }),
    { path: ['decisions', route, 'requires', 1], code: 'identity.unknown-dependency' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[0].requires = ['recovery-route'];
      m.decisions[0].inputs.push({ name: 'routeOutcome', decision: 'recovery-route', output: 'outcome' });
    }),
    { path: ['decisions', route, 'requires'], code: 'identity.dependency-cycle', decisionId: 'recovery-route' },
  );
  // A decision-output column is typed by the output: wrong literal kind and enum membership are checked against it.
  const allowedAt = at(0, 'rerouteAllowed');
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'rerouteAllowed').test.value = { type: 'string', value: 'yes' };
    }),
    { path: ['decisions', route, 'rules', 0, 'when', allowedAt, 'test', 'value'], code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'rerouteAllowed').test = { op: 'gt', value: { type: 'boolean', value: false } };
    }),
    { path: ['decisions', route, 'rules', 0, 'when', allowedAt, 'test', 'op'], code: 'feel.order-unsupported-type' },
  );
});

test('order and range tests: one kind only, non-null operands, orderable types, one currency, valid instants', () => {
  const handover = ['decisions', route, 'rules', 0, 'when', at(0, 'handoverAt'), 'test'];
  const service = ['decisions', route, 'rules', 0, 'when', at(0, 'serviceDate'), 'test'];
  // Cross-kind comparisons are rejected in both directions.
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test.value = { type: 'local-date', value: '2026-11-01' };
    }),
    { path: [...handover, 'value'], code: 'type.mismatch', ruleId: 'before-cutoff' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'serviceDate').test.max = { type: 'instant', value: '2026-12-31T23:59:59Z' };
    }),
    { path: [...service, 'max'], code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test.value = { type: 'integer', value: 1793570400 };
    }),
    { path: [...handover, 'value'], code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test.value = { type: 'null' };
    }),
    { path: [...handover, 'value'], code: 'feel.null-endpoint' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'serviceDate').test.min = { type: 'null' };
    }),
    { path: [...service, 'min'], code: 'feel.null-endpoint' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'ge', value: { type: 'enum', value: 'medium' } };
    }),
    { path: ['decisions', route, 'rules', 0, 'when', at(0, 'riskBand'), 'test', 'op'], code: 'feel.order-unsupported-type' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      m.decisions[0].rules[1].when[0].test.value.value.currency = 'USD';
    }),
    { path: ['decisions', 0, 'rules', 1, 'when', 0, 'test', 'value', 'value', 'currency'], code: 'money.mixed-currency-column', ruleId: 'r2' },
  );
  // Instant literal validity: calendar, offset range, RFC 3339 unknown offset, precision and zone-less forms.
  for (const [value, code] of [
    ['2026-02-30T10:00:00Z', 'value.instant'],
    ['2026-11-01T10:00:00+14:30', 'value.instant'],
    ['2026-11-01T10:00:00-12:30', 'value.instant'],
    ['2026-11-01T10:00:00-00:00', 'value.instant'],
    ['2026-11-01T10:00:00.1234Z', 'schema.pattern'],
    ['2026-11-01T10:00:00', 'schema.pattern'],
    ['2026-11-01 10:00:00Z', 'schema.pattern'],
  ]) {
    expectDiagnostic(
      patch(base, (m) => {
        ruleWhen(m, 0, 'handoverAt').test.value.value = value;
      }),
      { path: [...handover, 'value', 'value'], code },
    );
  }
});

test('model Instant literal and the portable isInstant helper agree on accepted text (explicit equivalence)', async () => {
  const common = JSON.parse(await readFile(new URL('../schema/model/common.schema.json', import.meta.url), 'utf8')).definitions;
  assert.equal(common.LiteralValue.oneOf.length, profile.constructs.filter((entry) => entry.category === 'data-type' && entry.status === 'supported').length + 1);
  const model = (value) =>
    validateDecisionModel(
      patch(base, (m) => {
        ruleWhen(m, 0, 'handoverAt').test.value.value = value;
      }),
    ).status === 'valid';
  const api = (value) => root.isInstant(value);
  for (const value of [
    '2026-11-01T22:00:00Z',
    '2026-11-01T17:00:00-05:00',
    '2026-11-01T22:00:00.250Z',
    '2028-02-29T00:00:00+14:00',
    '2026-11-01T00:00:00-12:00',
    '2026-02-29T00:00:00Z',
    '2026-11-01T24:00:00Z',
    '2026-11-01T22:00:60Z',
    '2026-11-01T22:00:00+15:00',
    '2026-11-01T22:00:00-00:00',
    '2026-11-01T22:00:00.5Z',
    '2026-11-01T22:00Z',
    '2026-11-01',
    '0000-01-01T00:00:00Z',
    '2026-11-01T22:00:00z',
  ])
    assert.equal(model(value), api(value), `instant equivalence for ${value}`);
});

test('equality takes a literal or a declared fact of the column type; not-in and not-between are reviewed negations', () => {
  const withPromised = (mutate) =>
    patch(base, (m) => {
      m.inputs.push({ name: 'promisedDate', type: 'local-date', factPath: 'trip.promisedDate', required: false, nullable: true });
      mutate(m);
    });
  const service = ['decisions', route, 'rules', 0, 'when', at(0, 'serviceDate'), 'test'];
  const risk = ['decisions', route, 'rules', 0, 'when', at(0, 'riskBand'), 'test'];
  const handover = ['decisions', route, 'rules', 0, 'when', at(0, 'handoverAt'), 'test'];
  // eq and ne against a declared fact (feel.test.equality), including a decision-output column compared with a fact.
  for (const op of ['eq', 'ne'])
    valid(
      withPromised((m) => {
        ruleWhen(m, 0, 'serviceDate').test = { op, value: { type: 'fact', input: 'promisedDate' } };
      }),
    );
  valid(
    patch(base, (m) => {
      m.inputs.push({ name: 'gatePermit', type: 'boolean', factPath: 'policy.gatePermit', required: true, nullable: false, unknown: 'hold' });
      ruleWhen(m, 0, 'rerouteAllowed').test = { op: 'eq', value: { type: 'fact', input: 'gatePermit' } };
    }),
  );
  expectDiagnostic(
    withPromised((m) => {
      ruleWhen(m, 0, 'serviceDate').test = { op: 'eq', value: { type: 'fact', input: 'promisedAt' } };
    }),
    { path: [...service, 'value', 'input'], code: 'identity.unknown-input', ruleId: 'before-cutoff' },
  );
  expectDiagnostic(
    withPromised((m) => {
      ruleWhen(m, 0, 'serviceDate').test = { op: 'ne', value: { type: 'fact', input: 'handoverAt' } };
    }),
    { path: [...service, 'value', 'input'], code: 'type.mismatch' },
  );
  // Fact operands stay out of order, range and list tests (literal-only by the profile).
  expectDiagnostic(
    withPromised((m) => {
      ruleWhen(m, 0, 'serviceDate').test = { op: 'lt', value: { type: 'fact', input: 'promisedDate' } };
    }),
    { path: [...service, 'value', 'type'], code: 'schema.discriminator' },
  );
  expectDiagnostic(
    withPromised((m) => {
      ruleWhen(m, 0, 'serviceDate').test = { op: 'in', values: [{ type: 'fact', input: 'promisedDate' }] };
    }),
    { path: [...service, 'values', 0, 'type'], code: 'schema.discriminator' },
  );
  expectDiagnostic(
    withPromised((m) => {
      ruleWhen(m, 0, 'serviceDate').test = { op: 'not-between', min: { type: 'fact', input: 'promisedDate' }, max: { type: 'local-date', value: '2026-12-31' }, inclusive: true };
    }),
    { path: [...service, 'min', 'type'], code: 'schema.discriminator' },
  );
  // not-in: same typing as in (enum membership, null member allowed, bounded list).
  valid(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not-in', values: [{ type: 'enum', value: 'high' }, { type: 'null' }] };
    }),
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not-in', values: [{ type: 'enum', value: 'extreme' }] };
    }),
    { path: [...risk, 'values', 0, 'value'], code: 'type.enum-member' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not-in', values: [{ type: 'string', value: 'high' }] };
    }),
    { path: [...risk, 'values', 0], code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not-in', values: Array.from({ length: MODEL_BOUNDS['feel.list.maxLiteralItems'] + 1 }, () => ({ type: 'enum', value: 'low' })) };
    }),
    { path: [...risk, 'values'], code: 'schema.maxItems' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not-in', values: [] };
    }),
    { path: [...risk, 'values'], code: 'schema.minItems' },
  );
  // not-between: same typing as between (orderable kinds, one kind, non-null endpoints).
  valid(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test = {
        op: 'not-between',
        min: { type: 'instant', value: '2026-11-01T00:00:00-04:00' },
        max: { type: 'instant', value: '2026-11-01T22:00:00Z' },
        inclusive: true,
      };
    }),
  );
  valid(
    patch(base, (m) => {
      ruleWhen(m, 0, 'serviceDate').test.op = 'not-between';
    }),
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test = {
        op: 'not-between',
        min: { type: 'local-date', value: '2026-11-01' },
        max: { type: 'instant', value: '2026-11-01T22:00:00Z' },
        inclusive: false,
      };
    }),
    { path: [...handover, 'min'], code: 'type.mismatch' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'handoverAt').test = { op: 'not-between', min: { type: 'null' }, max: { type: 'instant', value: '2026-11-01T22:00:00Z' }, inclusive: false };
    }),
    { path: [...handover, 'min'], code: 'feel.null-endpoint' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not-between', min: { type: 'enum', value: 'low' }, max: { type: 'enum', value: 'high' }, inclusive: true };
    }),
    { path: [...risk, 'op'], code: 'feel.order-unsupported-type' },
  );
  expectDiagnostic(
    patch(base, (m) => {
      ruleWhen(m, 0, 'riskBand').test = { op: 'not' };
    }),
    { path: [...risk, 'op'], code: 'schema.discriminator' },
  );
});
