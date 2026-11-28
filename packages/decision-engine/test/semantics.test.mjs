// Focused semantics tests for the owned bounded evaluator, the FEEL-subset reader, import/export,
// canonical compilation and release identity (SP05-07, rice-flow-bounded-v1).

import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson, sha256Hex } from '@moabualruz/rice-flow-model';
import { evaluateRelease, OWNED_CORE, semantics } from '../dist/evaluate.js';
import { parseUnaryTests } from '../dist/feel.js';
import { compileDecisionModel, DecisionReleaseRegistry, exportDmnXml, importDmnXml, OWNED_EVALUATOR, sanitizeFacts, semanticHashOf } from '../dist/index.js';

const identity = { ...OWNED_EVALUATOR, implementationDigest: 'test' };
const run = (release, decision, facts) => {
  const sanitized = sanitizeFacts(facts);
  assert.equal(sanitized.ok, true);
  return evaluateRelease({ release, decision, facts: sanitized.facts }, OWNED_CORE, identity);
};

const lit = {
  int: (value) => ({ type: 'integer', value }),
  money: (currency, minorUnits) => ({ type: 'money-exact-decimal', value: { currency, minorUnits } }),
  enum: (value) => ({ type: 'enum', value }),
  bool: (value) => ({ type: 'boolean', value }),
  str: (value) => ({ type: 'string', value }),
};
const canonical = (overrides = {}) => ({
  schema: 'rice-flow.decision-model/1',
  modelId: 'sem-model',
  revision: 1,
  baseRevision: null,
  profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
  evaluator: { ...OWNED_EVALUATOR },
  context: { clock: 'recorded-decision-instant', zone: 'America/Toronto' },
  inputs: [
    { name: 'amount', type: 'money-exact-decimal', factPath: 'order.amount', required: true, nullable: false, unknown: 'deny' },
    { name: 'verified', type: 'boolean', factPath: 'verified', required: true, nullable: true, unknown: 'hold' },
  ],
  decisions: [
    {
      id: 'spend',
      name: 'Spend',
      hitPolicy: 'UNIQUE',
      inputs: ['amount', 'verified'],
      outputs: [
        { id: 'outcome', type: 'enum', values: ['permit', 'require-evidence'] },
        { id: 'reason', type: 'enum', values: ['small', 'verified', 'verify'] },
      ],
      rules: [
        {
          id: 'small',
          when: [
            { input: 'amount', test: { op: 'lt', value: lit.money('CAD', 10000) } },
            { input: 'verified', test: { op: 'any' } },
          ],
          then: [
            { output: 'outcome', value: lit.enum('permit') },
            { output: 'reason', value: lit.enum('small') },
          ],
        },
        {
          id: 'large-verified',
          when: [
            { input: 'amount', test: { op: 'ge', value: lit.money('CAD', 10000) } },
            { input: 'verified', test: { op: 'eq', value: lit.bool(true) } },
          ],
          then: [
            { output: 'outcome', value: lit.enum('permit') },
            { output: 'reason', value: lit.enum('verified') },
          ],
        },
        {
          id: 'large-unverified',
          when: [
            { input: 'amount', test: { op: 'ge', value: lit.money('CAD', 10000) } },
            { input: 'verified', test: { op: 'ne', value: lit.bool(true) } },
          ],
          then: [
            { output: 'outcome', value: lit.enum('require-evidence') },
            { output: 'reason', value: lit.enum('verify') },
          ],
        },
      ],
      noMatch: { kind: 'hold' },
      requires: [],
    },
  ],
  ...overrides,
});

test('exact comparisons: bigint integers and money, calendar dates, UTC instants; currencies never mix', () => {
  const { compare, equals, order } = semantics;
  assert.equal(compare({ t: 'integer', v: 9007199254740991n }, { t: 'integer', v: 9007199254740990n }), 1);
  assert.equal(compare({ t: 'money', currency: 'CAD', minor: 50000n }, { t: 'money', currency: 'CAD', minor: 50001n }), -1);
  assert.throws(() => compare({ t: 'money', currency: 'CAD', minor: 1n }, { t: 'money', currency: 'USD', minor: 1n }), /different currencies/);
  assert.equal(compare({ t: 'local-date', v: '2026-02-28' }, { t: 'local-date', v: '2026-03-01' }), -1);
  assert.equal(equals({ t: 'null' }, { t: 'null' }), true);
  assert.equal(equals({ t: 'null' }, { t: 'string', v: 'A' }), false);
  assert.equal(order('gt', { t: 'null' }, { t: 'integer', v: 10n }), null);
  assert.equal(order('le', { t: 'integer', v: 10n }, { t: 'null' }), null);
});

test('canonical model: money exactness at the boundary, nested fact paths, explicit null and unknown routes', () => {
  const compiled = compileDecisionModel(canonical(), OWNED_EVALUATOR);
  assert.equal(compiled.status, 'valid');
  assert.deepEqual(compiled.notices, []);
  const release = compiled.release;
  assert.deepEqual(run(release, 'spend', { order: { amount: { amount: '99.99', currency: 'CAD' } }, verified: false }).value, { outcome: 'permit', reason: 'small' });
  assert.equal(run(release, 'spend', { order: { amount: { amount: '100.00', currency: 'CAD' } }, verified: false }).outcome, 'require-evidence');
  // Explicit null on a nullable boolean: ne(true) is FEEL not(null = true) = true; eq(true) is false.
  assert.equal(run(release, 'spend', { order: { amount: { amount: '100.00', currency: 'CAD' } }, verified: null }).outcome, 'require-evidence');
  // Missing amount: declared unknown route deny; verified missing: hold. The strictest declared route wins.
  const missing = run(release, 'spend', {});
  assert.deepEqual([missing.status, missing.outcome], ['unknown', 'deny']);
  assert.deepEqual(missing.trace[0].unknownInputs, ['amount', 'verified']);
  const usd = run(release, 'spend', { order: { amount: { amount: '1.00', currency: 'USD' } }, verified: true });
  assert.deepEqual([usd.outcome, usd.diagnostics[0].code], ['error', 'money.currency-mismatch']);
});

test('canonical model pinned to another evaluator is rejected: no silent substitution', () => {
  const result = compileDecisionModel(canonical({ evaluator: { id: '@floken-io/dmn', kind: 'floken-guarded', version: '0.0.3' } }), OWNED_EVALUATOR);
  assert.equal(result.status, 'rejected');
  assert.equal(result.diagnostics[0].code, 'release.evaluator-mismatch');
});

test('release identity: semantic hash equals contracts sha256 over canonical JSON; releases are immutable', () => {
  const model = canonical();
  assert.equal(semanticHashOf(model), sha256Hex(canonicalJson(model)));
  assert.equal(semanticHashOf({ ...model, semanticHash: 'f'.repeat(64) }), semanticHashOf(model));
  const registry = new DecisionReleaseRegistry(OWNED_EVALUATOR);
  const first = registry.registerCanonical(model, '1.0.0');
  assert.equal(first.status, 'registered');
  assert.equal(registry.registerCanonical(model, '1.0.0').status, 'registered');
  const changed = registry.registerCanonical({ ...model, revision: 2, baseRevision: 1 }, '1.0.0');
  assert.equal(changed.diagnostics[0].code, 'release.immutable');
  assert.equal(registry.registerCanonical(model, 'latest').diagnostics[0].code, 'release.version');
  const ref = { modelId: first.modelId, release: '1.0.0', semanticHash: first.semanticHash, decisionId: 'spend' };
  assert.equal(registry.resolve(ref).status, 'resolved');
  assert.equal(registry.resolve({ ...ref, semanticHash: '0'.repeat(64) }).diagnostics[0].code, 'release.hash-mismatch');
  assert.equal(registry.resolve({ ...ref, decisionId: 'other' }).diagnostics[0].code, 'decision.unknown');
});

test('FEEL subset reader accepts exactly the profile unary tests', () => {
  assert.deepEqual(parseUnaryTests('-', []), { kind: 'any' });
  assert.equal(parseUnaryTests('not("A","B")', []).negated, true);
  assert.deepEqual(parseUnaryTests('[1..10)', []).tests[0], {
    op: 'range',
    low: { kind: 'integer', v: 1n },
    high: { kind: 'integer', v: 10n },
    lowClosed: true,
    highClosed: false,
  });
  assert.deepEqual(parseUnaryTests('< -5', []).tests[0], { op: 'lt', endpoint: { kind: 'integer', v: -5n } });
  assert.deepEqual(parseUnaryTests('>= Another number', ['Another number']).tests[0], { op: 'ge', endpoint: { kind: 'path', segments: ['Another number'] } });
  assert.deepEqual(parseUnaryTests('date("2028-02-29")', []).tests[0].endpoint, { kind: 'date', v: '2028-02-29' });
  const rejected = (text) => {
    try {
      parseUnaryTests(text, []);
      return null;
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(rejected(''), 'feel.empty-entry');
  assert.equal(rejected('? > 5'), 'feel.unsupported-construct');
  assert.equal(rejected('= 5'), 'feel.unsupported-construct');
  assert.equal(rejected('[1,2]'), 'feel.unsupported-construct');
  assert.equal(rejected('{a: 1}'), 'feel.unsupported-construct');
  assert.equal(rejected('1.5'), 'feel.non-integer-number');
  assert.equal(rejected('1e3'), 'feel.non-integer-number');
  assert.equal(rejected('"unterminated'), 'feel.syntax');
  assert.equal(rejected('day of week(x)'), 'feel.function-call');
  assert.equal(rejected('x'.repeat(4097)), 'feel.too-long');
});

test('import/export round trip preserves semantics (rules, order, defaults, references)', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="rt" name="rt" namespace="https://rice-flow.invalid/rt">
<inputData id="i_a" name="age"><variable name="age" typeRef="number"/></inputData>
<inputData id="i_l" name="limit"><variable name="limit" typeRef="number"/></inputData>
<decision id="band" name="Band"><variable name="Band" typeRef="string"/><informationRequirement><requiredInput href="#i_a"/></informationRequirement><informationRequirement><requiredInput href="#i_l"/></informationRequirement>
<decisionTable id="t1" hitPolicy="FIRST"><input id="c1"><inputExpression typeRef="number"><text>age</text></inputExpression></input><output id="o1" name="Band" typeRef="string"><defaultOutputEntry><text>"none"</text></defaultOutputEntry></output>
<rule id="over"><inputEntry><text>&gt;= 65</text></inputEntry><outputEntry><text>"over"</text></outputEntry></rule>
<rule id="range"><inputEntry><text>[18..65)</text></inputEntry><outputEntry><text>"adult"</text></outputEntry></rule>
<rule id="not-child"><inputEntry><text>not(0, 1, 2)</text></inputEntry><outputEntry><text>"other"</text></outputEntry></rule></decisionTable></decision>
<decision id="allowed" name="Allowed"><variable name="Allowed" typeRef="boolean"/><informationRequirement><requiredDecision href="#band"/></informationRequirement>
<decisionTable id="t2"><input id="c2"><inputExpression typeRef="string"><text>Band</text></inputExpression></input><output id="o2" name="Allowed" typeRef="boolean"/>
<rule id="yes"><inputEntry><text>"adult","over"</text></inputEntry><outputEntry><text>true</text></outputEntry></rule>
<rule id="no"><inputEntry><text>not("adult","over")</text></inputEntry><outputEntry><text>false</text></outputEntry></rule></decisionTable></decision></definitions>`;
  const first = importDmnXml(xml);
  assert.equal(first.status, 'valid');
  // Order and range tests take literals only; facts are compared by equality (feel.test.order, feel.test.equality).
  const factOrder = importDmnXml(xml.replace('&gt;= 65', '&gt; limit'));
  assert.deepEqual([factOrder.status, factOrder.diagnostics?.[0]?.code], ['rejected', 'feel.order-fact-operand']);
  const second = importDmnXml(exportDmnXml(first.release).xml);
  assert.equal(second.status, 'valid');
  const strip = (release) =>
    JSON.stringify(
      release.decisions.map((d) => ({
        hit: d.hitPolicy,
        rules: d.rules.map((r) => ({ id: r.id, cells: r.cells, outputs: r.outputs })),
        defaults: d.defaults,
        columns: d.columns.map((c) => c.type),
      })),
      (_k, v) => (typeof v === 'bigint' ? `${v.toString()}n` : v),
    );
  assert.equal(strip(second.release).replace(/decision_\d/g, 'D'), strip(first.release).replace(/"band"|"allowed"/g, '"D"'));
  for (const [age, limit, band, allowed] of [
    [70, 60, 'over', true],
    [30, 60, 'adult', true],
    [1, 60, 'none', false],
    [10, 60, 'other', false],
  ]) {
    for (const release of [first.release, second.release]) {
      assert.equal(run(release, release.decisions[0].id, { age, limit }).value, band);
      assert.equal(run(release, release.decisions[1].id, { age, limit }).value, allowed);
    }
  }
});

test('evaluation request for an unknown decision and invalid facts fail closed', () => {
  const release = compileDecisionModel(canonical(), OWNED_EVALUATOR).release;
  assert.equal(run(release, 'nope', {}).diagnostics[0].code, 'decision.unknown');
  const bad = run(release, 'spend', { order: { amount: { amount: '1.00', currency: 'CAD' }, extra: 1 }, verified: true });
  assert.deepEqual([bad.outcome, bad.diagnostics[0].code], ['error', 'fact.undeclared']);
});

test('export keeps closed value sets (allowedValues, inputValues, outputValues) instead of dropping them', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="vs" name="vs" namespace="https://rice-flow.invalid/vs">
<itemDefinition name="tRisk"><typeRef>string</typeRef><allowedValues><text>"High","Low","Medium"</text></allowedValues></itemDefinition>
<inputData id="i_r" name="risk"><variable name="risk" typeRef="tRisk"/></inputData>
<inputData id="i_c" name="channel"><variable name="channel" typeRef="string"/></inputData>
<decision id="d" name="D"><variable name="D" typeRef="string"/><informationRequirement><requiredInput href="#i_r"/></informationRequirement><informationRequirement><requiredInput href="#i_c"/></informationRequirement>
<decisionTable id="t"><input id="c1"><inputExpression typeRef="string"><text>risk</text></inputExpression></input>
<input id="c2"><inputExpression typeRef="string"><text>channel</text></inputExpression><inputValues><text>"web","native"</text></inputValues></input>
<output id="o" name="D" typeRef="string"><outputValues><text>"ok","review"</text></outputValues></output>
<rule id="r1"><inputEntry><text>"High"</text></inputEntry><inputEntry><text>-</text></inputEntry><outputEntry><text>"review"</text></outputEntry></rule>
<rule id="r2"><inputEntry><text>not("High")</text></inputEntry><inputEntry><text>-</text></inputEntry><outputEntry><text>"ok"</text></outputEntry></rule></decisionTable></decision></definitions>`;
  const first = importDmnXml(xml);
  assert.equal(first.status, 'valid');
  const second = importDmnXml(exportDmnXml(first.release).xml);
  assert.equal(second.status, 'valid');
  for (const release of [first.release, second.release]) {
    assert.deepEqual(release.inputs.find((i) => i.name === 'risk').type.allowed, ['High', 'Low', 'Medium']);
    assert.deepEqual(
      release.decisions[0].columns.map((c) => c.type.allowed ?? null),
      [
        ['High', 'Low', 'Medium'],
        ['web', 'native'],
      ],
    );
    assert.deepEqual(release.decisions[0].outputs[0].type.allowed, ['ok', 'review']);
    const id = release.decisions[0].id;
    assert.equal(run(release, id, { risk: 'High', channel: 'web' }).value, 'review');
    assert.equal(run(release, id, { risk: 'Unknown', channel: 'web' }).diagnostics[0].code, 'fact.not-allowed');
    assert.equal(run(release, id, { risk: 'Low', channel: 'email' }).diagnostics[0].code, 'input.not-allowed');
  }
});

// Defense in depth below validation: hand-built releases (never produced by a validated import or
// compile) prove the evaluator fails closed when an outcome or an output value is not well formed.
const handBuilt = (outputs, outputType = { kind: 'enum', allowed: ['permit', 'deny'] }, outputName = 'outcome') => ({
  format: 'rice-flow-bounded-release/1',
  profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
  source: 'canonical',
  modelId: 'hand',
  evaluator: null,
  inputs: [{ name: 'b', path: ['b'], type: { kind: 'boolean' }, required: true, nullable: false, unknown: 'hold' }],
  decisions: [
    {
      id: 'd',
      name: 'd',
      hitPolicy: 'UNIQUE',
      columns: [{ id: 'b', ref: { kind: 'input', input: 'b' }, type: { kind: 'boolean' } }],
      outputs: [{ id: outputName, name: outputName, type: outputType }],
      scalarResult: false,
      rules: [{ id: 'r', cells: [{ kind: 'any' }], outputs }],
      defaults: null,
      requires: [],
    },
  ],
  order: ['d'],
});

test('an outcome that is not an authored disposition is an error outcome with error status (review mutant t)', () => {
  for (const value of [{ t: 'null' }, { t: 'string', v: 'approve' }]) {
    const result = run(handBuilt([{ kind: 'literal', value }], { kind: 'enum' }), 'd', { b: true });
    assert.deepEqual([result.outcome, result.status, result.value], ['error', 'error', null]);
    assert.equal(
      result.diagnostics.some((d) => d.code === 'outcome.invalid'),
      true,
    );
  }
});

test('runtime rejects ambiguous or repeated outcome columns below model validation', () => {
  for (const outputs of [
    [{ id: 'outcome', name: 'result', type: { kind: 'enum' } }],
    [{ id: 'result', name: 'outcome', type: { kind: 'enum' } }],
    [
      { id: 'outcome', name: 'outcome', type: { kind: 'enum' } },
      { id: 'outcome', name: 'outcome', type: { kind: 'enum' } },
    ],
  ]) {
    const release = handBuilt(outputs.map(() => ({ kind: 'literal', value: { t: 'string', v: 'permit' } })));
    release.decisions[0].outputs = outputs;
    const result = run(release, 'd', { b: true });
    assert.deepEqual([result.outcome, result.status, result.value], ['error', 'error', null]);
    assert.match(result.diagnostics[0].code, /^outcome\.(ambiguous|duplicate)-column$/);
  }
});

test('an output value outside its declared type or set fails closed (review mutant w; unreachable after validation)', () => {
  const wrongSet = run(handBuilt([{ kind: 'literal', value: { t: 'string', v: 'maybe' } }], { kind: 'enum', allowed: ['yes', 'no'] }, 'answer'), 'd', { b: true });
  assert.deepEqual([wrongSet.outcome, wrongSet.status, wrongSet.diagnostics[0].code], ['error', 'error', 'output.type']);
  const wrongKind = run(handBuilt([{ kind: 'literal', value: { t: 'integer', v: 3n } }], { kind: 'string' }, 'answer'), 'd', { b: true });
  assert.deepEqual([wrongKind.outcome, wrongKind.diagnostics[0].code], ['error', 'output.type']);
});

test('a blocked decision takes the strictest blocker disposition regardless of requires order (review Minor 4)', () => {
  const OUT = { id: 'outcome', type: 'enum', values: ['permit', 'deny'] };
  const lit = (value) => ({ type: 'enum', value });
  const mk = (requires) => ({
    schema: 'rice-flow.decision-model/1',
    modelId: 'prop',
    revision: 1,
    baseRevision: null,
    profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
    evaluator: { ...OWNED_EVALUATOR },
    context: { clock: 'recorded-decision-instant', zone: 'UTC' },
    inputs: [
      { name: 'a', type: 'integer', factPath: 'a', required: true, nullable: false, unknown: 'hold' },
      { name: 'e', type: 'boolean', factPath: 'e', required: true, nullable: false, unknown: 'error' },
      { name: 'd', type: 'boolean', factPath: 'd', required: true, nullable: false, unknown: 'deny' },
    ],
    decisions: [
      {
        id: 'held',
        name: 'held',
        hitPolicy: 'UNIQUE',
        inputs: ['a'],
        outputs: [OUT],
        rules: [{ id: 'r', when: [{ input: 'a', test: { op: 'gt', value: { type: 'integer', value: 100 } } }], then: [{ output: 'outcome', value: lit('deny') }] }],
        noMatch: { kind: 'hold' },
        requires: [],
      },
      {
        id: 'errs',
        name: 'errs',
        hitPolicy: 'UNIQUE',
        inputs: ['e'],
        outputs: [OUT],
        rules: [{ id: 'r', when: [{ input: 'e', test: { op: 'any' } }], then: [{ output: 'outcome', value: lit('deny') }] }],
        noMatch: { kind: 'hold' },
        requires: [],
      },
      {
        id: 'denies',
        name: 'denies',
        hitPolicy: 'UNIQUE',
        inputs: ['d'],
        outputs: [OUT],
        rules: [{ id: 'r', when: [{ input: 'd', test: { op: 'any' } }], then: [{ output: 'outcome', value: lit('deny') }] }],
        noMatch: { kind: 'hold' },
        requires: [],
      },
      {
        id: 'top',
        name: 'top',
        hitPolicy: 'UNIQUE',
        inputs: ['a'],
        outputs: [OUT],
        rules: [{ id: 'r', when: [{ input: 'a', test: { op: 'any' } }], then: [{ output: 'outcome', value: lit('permit') }] }],
        noMatch: { kind: 'hold' },
        requires,
      },
    ],
  });
  for (const [requires, facts, expected] of [
    [['held', 'errs'], { a: 1 }, 'error'],
    [['errs', 'held'], { a: 1 }, 'error'],
    [['held', 'denies'], { a: 1, e: true }, 'deny'],
    [['denies', 'held'], { a: 1, e: true }, 'deny'],
  ]) {
    const release = compileDecisionModel(mk(requires), OWNED_EVALUATOR).release;
    const result = run(release, 'top', facts);
    assert.deepEqual([result.status, result.outcome], ['blocked', expected], JSON.stringify(requires));
  }
});

test('D3: optional inputs have no unknown route; an explicit null they do not admit is a fact error', () => {
  const optional = canonical();
  optional.inputs = [...optional.inputs, { name: 'note', type: 'string', factPath: 'note', required: false, nullable: false }];
  const compiled = compileDecisionModel(optional, OWNED_EVALUATOR);
  assert.equal(compiled.status, 'valid', JSON.stringify(compiled.diagnostics));
  const release = compiled.release;
  assert.equal(release.inputs.find((i) => i.name === 'note').unknown, null);
  const facts = { order: { amount: { amount: '1.00', currency: 'CAD' } }, verified: true };
  assert.equal(run(release, 'spend', facts).outcome, 'permit');
  const withNull = run(release, 'spend', { ...facts, note: null });
  assert.deepEqual([withNull.outcome, withNull.status, withNull.diagnostics[0].code], ['error', 'error', 'fact.null-not-allowed']);
});
