// Owned edge suite. Every experiment row of the PR17 preparation research
// (.scratch/platform-roadmap/evidence/pr17/preparation/research-notes.md, section 3 and section 5
// O1-O13/K1-K8) that is expressible in the bounded profile is a named case with the REQUIRED owned
// outcome (from SP05, the rice-flow-bounded-v1 profile and FEEL semantics), never an engine's output.
// Out-of-profile experiments are named rejection cases with the stable validator code.
import { bind, input, lit, model, table, test, xmlTable } from './fixtures.mjs';

const age = (extra = {}) => input('age', 'integer', extra);
const ageTable = (hit, ruleOrder = ['adult', 'senior', 'minor'], extra = {}) => {
  const rows = {
    adult: ['adult', { age: test.ge(lit.int(18)) }, { band: lit.enum('adult') }],
    senior: ['senior', { age: test.ge(lit.int(65)) }, { band: lit.enum('senior') }],
    minor: ['minor', { age: test.lt(lit.int(18)) }, { band: lit.enum('minor') }],
  };
  return model('edge-age', { inputs: [age(extra)], decisions: [table('d', { hit, inputs: ['age'], outputs: [['band', 'enum']], rules: ruleOrder.map((r) => rows[r]) })] });
};
const outcomeTable = (inputs, rules, options = {}) =>
  model(options.modelId ?? 'edge-outcome', { inputs, decisions: [table('d', { inputs: inputs.map((i) => i.name), outputs: [['outcome', 'enum']], rules, ...options })] });
const permit = { outcome: lit.enum('permit') };
const deny = { outcome: lit.enum('deny') };

const xAge = (
  hit = 'UNIQUE',
  rules = [
    { id: 'adult', in: ['>= 18'], out: ['"adult"'] },
    { id: 'senior', in: ['>= 65'], out: ['"senior"'] },
    { id: 'minor', in: ['< 18'], out: ['"minor"'] },
  ],
  extra = {},
) => xmlTable({ hit, inputs: [{ expr: 'age', typeRef: 'number' }], outputs: [{ name: 'o', typeRef: 'string' }], rules, inputData: [{ name: 'age', typeRef: 'number' }], ...extra });
const xOne = (entry, { typeRef = 'number', out = '"x"', outType = 'string', inputName = 'x' } = {}) =>
  xmlTable({
    inputs: [{ expr: inputName, typeRef }],
    outputs: [{ name: 'o', typeRef: outType }],
    rules: [{ id: 'r', in: [entry], out: [out] }],
    inputData: [{ name: inputName, typeRef }],
  });
const xOut = (out, outType = 'number') => xOne('-', { out, outType, typeRef: 'string' });

const DRG = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="defs" name="drg" namespace="https://rice-flow.invalid/drg">
<inputData id="i_age" name="age"><variable name="age" typeRef="number"/></inputData>
<decision id="d1" name="Band"><variable name="Band" typeRef="string"/><informationRequirement><requiredInput href="#i_age"/></informationRequirement>
<decisionTable id="t1" hitPolicy="UNIQUE"><input id="a"><inputExpression typeRef="number"><text>age</text></inputExpression></input><output id="o1" name="Band" typeRef="string"/>
<rule id="b1"><inputEntry><text>&lt; 18</text></inputEntry><outputEntry><text>"minor"</text></outputEntry></rule>
<rule id="b2"><inputEntry><text>&gt;= 18</text></inputEntry><outputEntry><text>"adult"</text></outputEntry></rule></decisionTable></decision>
<decision id="d2" name="Allowed"><variable name="Allowed" typeRef="boolean"/><informationRequirement><requiredDecision href="#d1"/></informationRequirement>
<decisionTable id="t2" hitPolicy="UNIQUE"><input id="b"><inputExpression typeRef="string"><text>Band</text></inputExpression></input><output id="o2" name="Allowed" typeRef="boolean"/>
<rule id="c1"><inputEntry><text>"adult"</text></inputEntry><outputEntry><text>true</text></outputEntry></rule>
<rule id="c2"><inputEntry><text>"minor"</text></inputEntry><outputEntry><text>false</text></outputEntry></rule></decisionTable></decision>
</definitions>`;
const drgConflict = DRG.replace('&gt;= 18', '&gt;= 10');

const xmlInstants = (entry) =>
  xmlTable({
    inputs: [{ expr: 'a', typeRef: 'date and time' }],
    outputs: [{ name: 'o', typeRef: 'string' }],
    rules: [{ id: 'r', in: [entry], out: ['"match"'] }],
    inputData: [
      { name: 'a', typeRef: 'date and time' },
      { name: 'b', typeRef: 'date and time' },
    ],
  });
const xmlBoolRef = xmlTable({
  inputs: [{ expr: 'a', typeRef: 'boolean' }],
  outputs: [{ name: 'o', typeRef: 'string' }],
  rules: [
    { id: 'same', in: ['b'], out: ['"same"'] },
    { id: 'different', in: ['not(b)'], out: ['"different"'] },
  ],
  inputData: [
    { name: 'a', typeRef: 'boolean' },
    { name: 'b', typeRef: 'boolean' },
  ],
});
const chain = (n) => {
  const decisions = Array.from(
    { length: n },
    (_, i) =>
      `<decision id="c${i}" name="C${i}"><variable name="C${i}" typeRef="number"/>${i === 0 ? '<informationRequirement><requiredInput href="#i_x"/></informationRequirement>' : `<informationRequirement><requiredDecision href="#c${i - 1}"/></informationRequirement>`}<decisionTable id="t${i}"><input id="in${i}"><inputExpression typeRef="number"><text>${i === 0 ? 'x' : `C${i - 1}`}</text></inputExpression></input><output id="o${i}" name="C${i}" typeRef="number"/><rule id="r${i}"><inputEntry><text>-</text></inputEntry><outputEntry><text>${i}</text></outputEntry></rule></decisionTable></decision>`,
  ).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?><definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="chain" name="chain" namespace="https://rice-flow.invalid/chain"><inputData id="i_x" name="x"><variable name="x" typeRef="number"/></inputData>${decisions}</definitions>`;
};
const manyRules = (n) =>
  xmlTable({
    inputs: [{ expr: 'x', typeRef: 'number' }],
    outputs: [{ name: 'o', typeRef: 'number' }],
    rules: Array.from({ length: n }, (_, i) => ({ id: `r${i}`, in: [`${i}`], out: [`${i}`] })),
    inputData: [{ name: 'x', typeRef: 'number' }],
  });

/** Maximum profile table: 200 rules x 12 integer columns, 6 outputs. */
export function maxProfileModel() {
  const columns = Array.from({ length: 12 }, (_, i) => `c${i}`);
  const outputs = [['outcome', 'enum'], ...Array.from({ length: 5 }, (_, i) => [`o${i}`, 'integer'])];
  const rules = Array.from({ length: 200 }, (_, r) => [
    `r${r}`,
    Object.fromEntries(columns.map((c, i) => [c, i === 0 ? test.eq(lit.int(r)) : test.between(lit.int(0), lit.int(1000 + i))])),
    { outcome: lit.enum(r % 2 ? 'deny' : 'permit'), ...Object.fromEntries(outputs.slice(1).map(([o], i) => [o, lit.int(r * 10 + i)])) },
  ]);
  return model('edge-max', { inputs: columns.map((c) => input(c, 'integer')), decisions: [table('d', { inputs: columns, outputs, rules })] });
}
const maxFacts = (first) => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, i === 0 ? first : 500]));

const moneyModel = (rules, extra = {}) =>
  model('edge-money', { inputs: [input('price', 'money-exact-decimal')], decisions: [table('d', { inputs: ['price'], outputs: [['outcome', 'enum']], rules, ...extra })] });
const capRules = [
  ['within', { price: test.le(lit.money('CAD', 50000)) }, permit],
  ['over', { price: test.gt(lit.money('CAD', 50000)) }, deny],
];
const boolNe = (literal) => outcomeTable([input('flag', 'boolean')], [['not-literal', { flag: test.ne(lit.bool(literal)) }, permit]]);

const BASE_CASES = [
  // ---- Numbers and arithmetic (research section 3 "Decimal and numbers"; O4) ----
  { id: 'EDGE-NUM-01-non-integer-literal', source: 'num: 0.1 + 0.2 = 0.3 / 1.005 * 100 (O4)', xml: xOne('0.3'), expect: { rejected: 'feel.non-integer-number' } },
  {
    id: 'EDGE-NUM-02-arithmetic-input',
    source: 'dt: input expression a + b (0.1, 0.2) vs 0.3',
    xml: xmlTable({
      inputs: [{ expr: 'a + b', typeRef: 'number' }],
      outputs: [{ name: 'o', typeRef: 'string' }],
      rules: [{ id: 'r', in: ['3'], out: ['"x"'] }],
      inputData: [
        { name: 'a', typeRef: 'number' },
        { name: 'b', typeRef: 'number' },
      ],
    }),
    expect: { rejected: 'feel.arithmetic' },
  },
  {
    id: 'EDGE-NUM-03-unsafe-integer-literal',
    source: 'num: 9007199254740993 (silent loss above 2^53)',
    xml: xOne('9007199254740993'),
    expect: { rejected: 'feel.unsafe-integer' },
  },
  { id: 'EDGE-NUM-04-power-overflow', source: 'num: 2 ** 2000 returns Infinity (O4)', xml: xOut('2 ** 2000'), expect: { rejected: 'feel.arithmetic' } },
  { id: 'EDGE-NUM-05-divide-by-zero', source: 'num: 1 / 0 returns null without diagnostic (O4)', xml: xOut('1 / 0'), expect: { rejected: 'feel.arithmetic' } },
  { id: 'EDGE-NUM-06-sum-binary64', source: 'num: sum([0.1, 0.2]) = 0.30000000000000004 (O4)', xml: xOut('sum([1, 2])'), expect: { rejected: 'feel.function-call' } },
  { id: 'EDGE-NUM-07-decimal-function', source: 'num: decimal(2.675, 2) half-even', xml: xOut('decimal(2, 2)'), expect: { rejected: 'feel.function-call' } },
  { id: 'EDGE-NUM-08-string-plus-number', source: 'num: 10 + "10"', xml: xOut('10 + "10"'), expect: { rejected: 'feel.arithmetic' } },
  {
    id: 'EDGE-FACT-01-nan',
    source: 'num: fact NaN (x > 1 false)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: Number.NaN },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.non-finite' },
  },
  {
    id: 'EDGE-FACT-02-infinity',
    source: 'num: fact Infinity (x > 1 true)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: Number.POSITIVE_INFINITY },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.non-finite' },
  },
  {
    id: 'EDGE-FACT-03-bigint',
    source: 'num: fact BigInt 10n + 1',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: 10n },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.not-json' },
  },
  {
    id: 'EDGE-FACT-04-numeric-string',
    source: 'dt: age "70" silently coerced to 70 (O5)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: '70' },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.type' },
  },
  {
    id: 'EDGE-FACT-05-singleton-list',
    source: 'dt: age [70] unwrapped (O5)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: [70] },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.list-unsupported' },
  },
  {
    id: 'EDGE-FACT-06-non-numeric-string',
    source: 'dt: age "abc" coerced to null, all FIRST rows match (O1/O5)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: 'abc' },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.type' },
  },
  {
    id: 'EDGE-FACT-07-unsafe-integer',
    source: 'num: integers above 2^53 lose precision (O4)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: 2 ** 53 + 2 },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.unsafe-integer' },
  },
  {
    id: 'EDGE-FACT-08-safe-boundary',
    source: 'type.integer safe range boundary',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: Number.MAX_SAFE_INTEGER },
    expect: { status: 'decided', selectedRule: 'adult', value: { band: 'adult' } },
  },

  // ---- Money (SP05-07; type.money-exact-decimal; research R4) ----
  {
    id: 'EDGE-MONEY-01-cap-boundary-equal',
    source: 'dt: money minor units 50000 within cap',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { amount: '500.00', currency: 'CAD' } },
    expect: { outcome: 'permit', selectedRule: 'within' },
  },
  {
    id: 'EDGE-MONEY-02-cap-boundary-over',
    source: 'dt: money minor units 50001 over cap',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { amount: '500.01', currency: 'CAD' } },
    expect: { outcome: 'deny', selectedRule: 'over' },
  },
  {
    id: 'EDGE-MONEY-03-minor-units-form',
    source: 'money as {currency, minorUnits}',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { currency: 'CAD', minorUnits: 49999 } },
    expect: { outcome: 'permit', selectedRule: 'within' },
  },
  {
    id: 'EDGE-MONEY-04-max-safe-exact',
    source: 'precision at Number.MAX_SAFE_INTEGER minor units',
    model: moneyModel([
      ['top', { price: test.gt(lit.money('CAD', 9007199254740990)) }, permit],
      ['below', { price: test.le(lit.money('CAD', 9007199254740990)) }, deny],
    ]),
    decision: 'd',
    facts: { price: { amount: '90071992547409.91', currency: 'CAD' } },
    expect: { outcome: 'permit', selectedRule: 'top' },
  },
  {
    id: 'EDGE-MONEY-05-unsafe-amount',
    source: 'money above the safe minor-unit bound',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { amount: '90071992547409.92', currency: 'CAD' } },
    expect: { outcome: 'error', diagnostic: 'fact.money-precision' },
  },
  {
    id: 'EDGE-MONEY-06-float-amount',
    source: 'money as binary float',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { amount: 500.1, currency: 'CAD' } },
    expect: { outcome: 'error', diagnostic: 'fact.money-precision' },
  },
  {
    id: 'EDGE-MONEY-07-wrong-scale',
    source: 'currency scale (CAD has 2 minor digits)',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { amount: '500.0', currency: 'CAD' } },
    expect: { outcome: 'error', diagnostic: 'fact.money-precision' },
  },
  {
    id: 'EDGE-MONEY-08-zero-scale-jpy',
    source: 'JPY has no minor digits',
    model: moneyModel([['ok', { price: test.le(lit.money('JPY', 500)) }, permit]]),
    decision: 'd',
    facts: { price: { amount: '500', currency: 'JPY' } },
    expect: { outcome: 'permit' },
  },
  {
    id: 'EDGE-MONEY-09-three-digit-bhd',
    source: 'BHD has three minor digits',
    model: moneyModel([['ok', { price: test.between(lit.money('BHD', 1234), lit.money('BHD', 1234)) }, permit]]),
    decision: 'd',
    facts: { price: { amount: '1.234', currency: 'BHD' } },
    expect: { outcome: 'permit' },
  },
  {
    id: 'EDGE-MONEY-10-currency-mismatch',
    source: 'feel.test.order: same currency only',
    model: moneyModel(capRules),
    decision: 'd',
    facts: { price: { amount: '1.00', currency: 'USD' } },
    expect: { outcome: 'error', status: 'error', diagnostic: 'money.currency-mismatch' },
  },
  {
    id: 'EDGE-MONEY-11-mixed-currency-column',
    source: 'one currency per money column',
    model: moneyModel([
      ['a', { price: test.le(lit.money('CAD', 1)) }, permit],
      ['b', { price: test.gt(lit.money('USD', 1)) }, deny],
    ]),
    expect: { rejected: 'money.mixed-currency-column' },
  },

  // ---- Null, missing and unknown (SP05-02; sem.missing-unknown-not-permission; O1, K2) ----
  {
    id: 'EDGE-NULL-01-missing-hold-not-default',
    source: 'dt: default output on missing fact (adult selected, default bypassed; O1)',
    model: model('edge-null', {
      inputs: [age()],
      decisions: [
        table('d', {
          inputs: ['age'],
          outputs: [['outcome', 'enum']],
          rules: [['adult', { age: test.ge(lit.int(18)) }, permit]],
          noMatch: { kind: 'default', then: { outcome: lit.enum('require-evidence') } },
        }),
      ],
    }),
    decision: 'd',
    facts: {},
    expect: { outcome: 'hold', status: 'unknown', diagnostic: 'fact.missing' },
  },
  {
    id: 'EDGE-NULL-02-missing-deny-route',
    source: 'InputDeclaration.unknown = deny',
    model: outcomeTable([age({ unknown: 'deny' })], [['adult', { age: test.ge(lit.int(18)) }, permit]]),
    decision: 'd',
    facts: {},
    expect: { outcome: 'deny', status: 'unknown' },
  },
  {
    id: 'EDGE-NULL-03-missing-error-route',
    source: 'InputDeclaration.unknown = error',
    model: outcomeTable([age({ unknown: 'error' })], [['adult', { age: test.ge(lit.int(18)) }, permit]]),
    decision: 'd',
    facts: {},
    expect: { outcome: 'error', status: 'unknown' },
  },
  {
    id: 'EDGE-NULL-04-null-not-declared-nullable',
    source: 'unary: > 10 with ?=null is true (O1)',
    model: outcomeTable([age()], [['adult', { age: test.gt(lit.int(10)) }, permit]]),
    decision: 'd',
    facts: { age: null },
    expect: { outcome: 'hold', status: 'unknown', diagnostic: 'fact.null-unknown' },
  },
  {
    id: 'EDGE-NULL-05-nullable-null-order',
    source: 'unary: > 10 / < 18 / >= 18 with ?=null all true (O1)',
    model: outcomeTable(
      [age({ nullable: true })],
      [
        ['over', { age: test.gt(lit.int(10)) }, permit],
        ['under', { age: test.le(lit.int(10)) }, deny],
      ],
    ),
    decision: 'd',
    facts: { age: null },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-NULL-06-nullable-null-is-null',
    source: 'sem.optional-null-explicit: is-null test',
    model: outcomeTable(
      [age({ nullable: true })],
      [
        ['isnull', { age: test.isNull() }, { outcome: lit.enum('require-evidence') }],
        ['adult', { age: test.ge(lit.int(18)) }, permit],
      ],
    ),
    decision: 'd',
    facts: { age: null },
    expect: { outcome: 'require-evidence', selectedRule: 'isnull' },
  },
  {
    id: 'EDGE-NULL-07-nullable-null-negated',
    source: 'not("A") matches null (FEEL-conformant; documented)',
    model: outcomeTable([input('region', 'string', { nullable: true })], [['not-a', { region: test.ne(lit.str('A')) }, { outcome: lit.enum('require-evidence') }]]),
    decision: 'd',
    facts: { region: null },
    expect: { outcome: 'require-evidence', selectedRule: 'not-a' },
  },
  {
    id: 'EDGE-NULL-08-nullable-null-list',
    source: 'unary: "A","B" with null is false',
    model: outcomeTable([input('region', 'string', { nullable: true })], [['ab', { region: test.in(lit.str('A'), lit.str('B')) }, permit]]),
    decision: 'd',
    facts: { region: null },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-NULL-09-nullable-null-range',
    source: 'unary: [1..10] with null is null',
    model: outcomeTable([age({ nullable: true })], [['range', { age: test.between(lit.int(1), lit.int(10)) }, permit]]),
    decision: 'd',
    facts: { age: null },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-NULL-10-optional-absent-any-only',
    source: 'feel.test.any distinct from omitted input',
    model: model('edge-opt', {
      inputs: [input('code', 'string', { required: false })],
      decisions: [
        table('d', {
          hit: 'FIRST',
          inputs: ['code'],
          outputs: [['outcome', 'enum']],
          rules: [
            ['not-x', { code: test.ne(lit.str('x')) }, deny],
            ['anything', {}, { outcome: lit.enum('require-evidence') }],
          ],
        }),
      ],
    }),
    decision: 'd',
    facts: {},
    expect: { outcome: 'require-evidence', selectedRule: 'anything' },
  },
  {
    id: 'EDGE-NULL-11-drg-missing-no-conflict',
    source: 'DRG < 18 / >= 18 UNIQUE with age absent throws HIT_POLICY (K2)',
    xml: DRG,
    decision: 'Allowed',
    facts: {},
    expect: { outcome: 'hold', status: 'blocked' },
  },
  {
    id: 'EDGE-NULL-12-missing-region-not-a',
    source: 'dt: "A"/not("A") with region absent matches not-A',
    xml: xmlTable({
      inputs: [{ expr: 'region', typeRef: 'string' }],
      outputs: [{ name: 'o', typeRef: 'string' }],
      rules: [
        { id: 'isA', in: ['"A"'], out: ['"rule-A"'] },
        { id: 'notA', in: ['not("A")'], out: ['"rule-not-A"'] },
      ],
      inputData: [{ name: 'region', typeRef: 'string' }],
    }),
    decision: 'D',
    facts: {},
    expect: { outcome: 'hold', status: 'unknown' },
  },
  {
    id: 'EDGE-NULL-13-missing-boolean-unique',
    source: 'dt: UNIQUE no match (fact absent)',
    xml: xmlTable({
      inputs: [{ expr: 'eligible', typeRef: 'boolean' }],
      outputs: [{ name: 'o', typeRef: 'string' }],
      rules: [
        { id: 'r1', in: ['true'], out: ['"yes"'] },
        { id: 'r2', in: ['false'], out: ['"no"'] },
      ],
      inputData: [{ name: 'eligible', typeRef: 'boolean' }],
    }),
    decision: 'D',
    facts: {},
    expect: { outcome: 'hold', status: 'unknown' },
  },
  {
    id: 'EDGE-NULL-14-optional-explicit-null',
    source: 'D3: an optional non-nullable input given explicit null is an invalid fact, not an unknown route',
    model: model('edge-opt-null', {
      inputs: [input('code', 'string', { required: false })],
      decisions: [table('d', { hit: 'FIRST', inputs: ['code'], outputs: [['outcome', 'enum']], rules: [['anything', {}, { outcome: lit.enum('require-evidence') }]] })],
    }),
    decision: 'd',
    facts: { code: null },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.null-not-allowed' },
  },
  {
    id: 'EDGE-NULL-15-optional-declares-route',
    source: 'D3: an unknown route on an optional input can never take effect and is rejected',
    model: model('edge-opt-route', {
      inputs: [{ ...input('code', 'string', { required: false }), unknown: 'deny' }],
      decisions: [table('d', { inputs: ['code'], outputs: [['outcome', 'enum']], rules: [['anything', {}, { outcome: lit.enum('require-evidence') }]] })],
    }),
    expect: { rejected: 'schema.not' },
  },
  {
    id: 'EDGE-NULL-16-required-without-route',
    source: 'D3: a required input declares its unknown route',
    model: model('edge-req-route', {
      inputs: [(({ unknown: _drop, ...rest }) => rest)(input('code', 'string'))],
      decisions: [table('d', { inputs: ['code'], outputs: [['outcome', 'enum']], rules: [['anything', {}, { outcome: lit.enum('require-evidence') }]] })],
    }),
    expect: { rejected: 'schema.required' },
  },

  // ---- Boolean not(...) (O2; TCK 0036 Compare Boolean shape) ----
  {
    id: 'EDGE-BOOL-01-not-true-input-false',
    source: 'unary: not(true) with ?=false (O2)',
    model: boolNe(true),
    decision: 'd',
    facts: { flag: false },
    expect: { outcome: 'permit', selectedRule: 'not-literal' },
  },
  {
    id: 'EDGE-BOOL-02-not-true-input-true',
    source: 'unary: not(true) with ?=true (O2)',
    model: boolNe(true),
    decision: 'd',
    facts: { flag: true },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-BOOL-03-not-false-input-false',
    source: 'unary: not(false) with ?=false returns true (O2)',
    model: boolNe(false),
    decision: 'd',
    facts: { flag: false },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-BOOL-04-not-false-input-true',
    source: 'unary: not(false) with ?=true (O2)',
    model: boolNe(false),
    decision: 'd',
    facts: { flag: true },
    expect: { outcome: 'permit', selectedRule: 'not-literal' },
  },
  {
    id: 'EDGE-BOOL-05-not-fact-ref-different',
    source: 'dbg0036: not(x) with x=true, ?=false (O2)',
    xml: xmlBoolRef,
    decision: 'D',
    facts: { a: false, b: true },
    expect: { status: 'decided', selectedRule: 'different', value: 'different' },
  },
  {
    id: 'EDGE-BOOL-06-not-fact-ref-same',
    source: 'dbg0036: both false, UNIQUE (O2)',
    xml: xmlBoolRef,
    decision: 'D',
    facts: { a: false, b: false },
    expect: { status: 'decided', selectedRule: 'same', value: 'same' },
  },

  // ---- Hit policies (dmn.hit.UNIQUE / dmn.hit.FIRST; sem.no-silent-translation) ----
  {
    id: 'EDGE-HIT-01-unique-overlap-conflict',
    source: 'dt: UNIQUE overlap (age 70)',
    model: ageTable('UNIQUE'),
    decision: 'd',
    facts: { age: 70 },
    expect: { outcome: 'conflict', status: 'conflict', matchedRules: ['adult', 'senior'] },
  },
  {
    id: 'EDGE-HIT-02-first-row-order',
    source: 'dt: FIRST overlap (age 70)',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: { age: 70 },
    expect: { status: 'decided', selectedRule: 'adult', value: { band: 'adult' } },
  },
  {
    id: 'EDGE-HIT-03-first-reordered',
    source: 'dt: FIRST reordered rows (age 70)',
    model: ageTable('FIRST', ['senior', 'adult', 'minor']),
    decision: 'd',
    facts: { age: 70 },
    expect: { status: 'decided', selectedRule: 'senior', value: { band: 'senior' } },
  },
  {
    id: 'EDGE-HIT-04-omitted-is-unique',
    source: 'dt: hitPolicy omitted defaults (age 70)',
    xml: xAge(null),
    decision: 'D',
    facts: { age: 70 },
    expect: { outcome: 'conflict', status: 'conflict' },
  },
  { id: 'EDGE-HIT-05-lowercase-rejected', source: 'dt: lowercase hitPolicy "unique"', xml: xAge('unique'), expect: { rejected: 'dmn.hit-policy-invalid' } },
  { id: 'EDGE-HIT-06-bogus-rejected', source: 'dt: bogus hitPolicy "WINNER"', xml: xAge('WINNER'), expect: { rejected: 'dmn.hit-policy-invalid' } },
  ...['ANY', 'PRIORITY', 'COLLECT', 'RULE ORDER', 'OUTPUT ORDER'].map((hp, i) => ({
    id: `EDGE-HIT-${String(7 + i).padStart(2, '0')}-${hp.toLowerCase().replace(' ', '-')}-rejected`,
    source: `profile dmn.hit.${hp.replace(' ', '_')} excluded`,
    xml: xAge(hp),
    expect: { rejected: 'dmn.hit-policy' },
  })),
  {
    id: 'EDGE-HIT-12-collect-sum-rejected',
    source: 'COLLECT SUM uses plain JS addition',
    xml: xAge('COLLECT').replace('hitPolicy="COLLECT"', 'hitPolicy="COLLECT" aggregation="SUM"'),
    expect: { rejected: 'dmn.hit-policy' },
  },

  // ---- Default output and no match (dmn.default-output; dmn.no-match) ----
  {
    id: 'EDGE-DEFAULT-01-no-match-default',
    source: 'dt: default output on no match (age 5)',
    xml: xAge('UNIQUE', [{ id: 'adult', in: ['>= 18'], out: ['"adult"'] }], { outputs: [{ name: 'o', typeRef: 'string', def: '"hold"' }] }),
    decision: 'D',
    facts: { age: 5 },
    expect: { status: 'default', value: 'hold' },
  },
  {
    id: 'EDGE-DEFAULT-02-rule-beats-default',
    source: 'dt: rule match (age 30) with default present',
    xml: xAge('UNIQUE', [{ id: 'adult', in: ['>= 18'], out: ['"adult"'] }], { outputs: [{ name: 'o', typeRef: 'string', def: '"hold"' }] }),
    decision: 'D',
    facts: { age: 30 },
    expect: { status: 'decided', selectedRule: 'adult', value: 'adult' },
  },
  {
    id: 'EDGE-DEFAULT-03-no-match-hold',
    source: 'dt: UNIQUE no match without default',
    model: outcomeTable([age()], [['adult', { age: test.ge(lit.int(18)) }, permit]]),
    decision: 'd',
    facts: { age: 5 },
    expect: { outcome: 'hold', status: 'no-match', diagnostic: 'decision.no-match' },
  },
  {
    id: 'EDGE-DEFAULT-04-partial-default',
    source: 'default must cover every output',
    xml: xmlTable({
      inputs: [{ expr: 'x', typeRef: 'number' }],
      outputs: [
        { name: 'a', typeRef: 'string', def: '"d"' },
        { name: 'b', typeRef: 'string' },
      ],
      rules: [{ id: 'r', in: ['1'], out: ['"x"', '"y"'] }],
      inputData: [{ name: 'x', typeRef: 'number' }],
    }),
    expect: { rejected: 'dmn.partial-default' },
  },

  // ---- Typing and structure (O5, O6, K1) ----
  {
    id: 'EDGE-TYPE-01-multi-output-scalar-variable',
    source: 'dt: multi-output, variable typeRef "string" collapses to null (K1)',
    xml: xmlTable({
      variableType: 'string',
      inputs: [{ expr: 'age', typeRef: 'number' }],
      outputs: [
        { name: 'label', typeRef: 'string' },
        { name: 'rank', typeRef: 'number' },
      ],
      rules: [{ id: 'adult', in: ['>= 18'], out: ['"adult"', '2'] }],
      inputData: [{ name: 'age', typeRef: 'number' }],
    }),
    expect: { rejected: 'dmn.variable-type-mismatch' },
  },
  {
    id: 'EDGE-TYPE-02-multi-output',
    source: 'dt: multi-output, variable typeRef unset',
    xml: xmlTable({
      inputs: [{ expr: 'age', typeRef: 'number' }],
      outputs: [
        { name: 'label', typeRef: 'string' },
        { name: 'rank', typeRef: 'number' },
      ],
      rules: [
        { id: 'adult', in: ['>= 18'], out: ['"adult"', '2'] },
        { id: 'minor', in: ['< 18'], out: ['"minor"', '1'] },
      ],
      inputData: [{ name: 'age', typeRef: 'number' }],
    }),
    decision: 'D',
    facts: { age: 30 },
    expect: { status: 'decided', value: { label: 'adult', rank: 2 } },
  },
  { id: 'EDGE-TYPE-03-string-output-number', source: 'dt: output typeRef string receives 42', xml: xOut('42', 'string'), expect: { rejected: 'type.mismatch' } },
  { id: 'EDGE-TYPE-04-number-output-string', source: 'dt: output typeRef number receives "42"', xml: xOut('"42"', 'number'), expect: { rejected: 'type.mismatch' } },
  {
    id: 'EDGE-TYPE-05-fewer-entries',
    source: 'dt: rule with fewer inputEntries than inputs becomes a wildcard (O6)',
    xml: xmlTable({
      inputs: [
        { expr: 'a', typeRef: 'number' },
        { expr: 'b', typeRef: 'number' },
      ],
      outputs: [{ name: 'o', typeRef: 'string' }],
      rules: [{ id: 'short', in: ['> 0'], out: ['"short-rule"'] }],
      inputData: [
        { name: 'a', typeRef: 'number' },
        { name: 'b', typeRef: 'number' },
      ],
    }),
    expect: { rejected: 'dmn.entry-count' },
  },
  {
    id: 'EDGE-TYPE-06-canonical-incomplete-row',
    source: 'canonical rule must test every column',
    model: (() => {
      const m = outcomeTable([age(), input('flag', 'boolean')], [['r', {}, permit]]);
      m.decisions[0].rules[0].when = m.decisions[0].rules[0].when.slice(0, 1);
      return m;
    })(),
    expect: { rejected: 'rule.entry-count' },
  },
  {
    id: 'EDGE-TYPE-07-order-on-string',
    source: 'feel.test.order on non-ordered type',
    xml: xOne('< "b"', { typeRef: 'string' }),
    expect: { rejected: 'feel.order-unsupported-type' },
  },
  { id: 'EDGE-TYPE-08-literal-type-mismatch', source: 'string literal tested against number input', xml: xOne('"18"'), expect: { rejected: 'type.mismatch' } },
  {
    id: 'EDGE-TYPE-09-input-values-closed',
    source: 'inputValues closed set violated by fact',
    xml: xmlTable({
      inputs: [{ expr: 'risk', typeRef: 'string' }],
      outputs: [{ name: 'o', typeRef: 'string' }],
      rules: [{ id: 'r', in: ['-'], out: ['"x"'] }],
      inputData: [{ name: 'risk', typeRef: 'string' }],
    }).replace('</inputExpression>', '</inputExpression><inputValues><text>"High","Low"</text></inputValues>'),
    decision: 'D',
    facts: { risk: 'Medium' },
    expect: { outcome: 'error', status: 'error', diagnostic: 'input.not-allowed' },
  },

  // ---- Decision requirement graphs (dmn.drg.acyclic; O10) ----
  {
    id: 'EDGE-DRG-01-two-level',
    source: 'drg: two-level dependency age 30',
    xml: DRG,
    decision: 'Allowed',
    facts: { age: 30 },
    expect: { status: 'decided', value: true, selectedRule: 'c1', trace: ['d1', 'd2'] },
  },
  {
    id: 'EDGE-DRG-02-intermediate-override',
    source: 'drg: caller overrides intermediate decision Band via facts (O10)',
    xml: DRG,
    decision: 'Allowed',
    facts: { age: 10, Band: 'adult' },
    expect: { outcome: 'error', status: 'error', diagnostic: 'fact.undeclared' },
  },
  {
    id: 'EDGE-DRG-03-cycle',
    source: 'drg: cycle d1 <-> d2',
    xml: DRG.replace(
      '<informationRequirement><requiredInput href="#i_age"/></informationRequirement>',
      '<informationRequirement><requiredInput href="#i_age"/></informationRequirement><informationRequirement><requiredDecision href="#d2"/></informationRequirement>',
    ),
    expect: { rejected: 'dmn.cycle' },
  },
  { id: 'EDGE-DRG-04-missing-href', source: 'drg: missing href target', xml: DRG.replace('href="#d1"', 'href="#nope"'), expect: { rejected: 'dmn.missing-reference' } },
  {
    id: 'EDGE-DRG-05-unknown-decision',
    source: 'drg: unknown decision id',
    xml: DRG,
    decision: 'zzz',
    facts: { age: 30 },
    expect: { outcome: 'error', status: 'error', diagnostic: 'decision.unknown' },
  },
  {
    id: 'EDGE-DRG-06-upstream-conflict-blocks',
    source: 'R1: unvalidated upstream result never reaches a downstream table',
    xml: drgConflict,
    decision: 'Allowed',
    facts: { age: 12 },
    expect: { outcome: 'conflict', status: 'blocked' },
  },
  {
    id: 'EDGE-DRG-07-requires-gating',
    source: 'canonical requires: dependency must decide first',
    model: model('edge-requires', {
      inputs: [age()],
      decisions: [
        table('gate', { inputs: ['age'], outputs: [['outcome', 'enum']], rules: [['adult', { age: test.ge(lit.int(18)) }, permit]] }),
        table('main', { inputs: ['age'], outputs: [['outcome', 'enum']], rules: [['any', {}, permit]], requires: ['gate'] }),
      ],
    }),
    decision: 'main',
    facts: { age: 5 },
    expect: { outcome: 'hold', status: 'blocked' },
  },
  { id: 'EDGE-DRG-08-depth-bound', source: 'decision.drg.maxDependencyDepth = 6', xml: chain(7), expect: { rejected: 'bounds.dependency-depth' } },
  { id: 'EDGE-DRG-09-depth-at-bound', source: 'decision.drg.maxDependencyDepth = 6', xml: chain(6), decision: 'C5', facts: { x: 1 }, expect: { status: 'decided', value: 5 } },

  // ---- XML handling (dmn.xml-interchange) ----
  {
    id: 'EDGE-XML-01-dmn13',
    source: 'xml: DMN 1.3 namespace accepted by the candidate',
    xml: xAge().replace('https://www.omg.org/spec/DMN/20230324/MODEL/', 'https://www.omg.org/spec/DMN/20191111/MODEL/'),
    expect: { rejected: 'xml.dmn-version' },
  },
  {
    id: 'EDGE-XML-02-dmn12',
    source: 'xml: DMN 1.2 namespace',
    xml: xAge().replace('https://www.omg.org/spec/DMN/20230324/MODEL/', 'http://www.omg.org/spec/DMN/20180521/MODEL/'),
    expect: { rejected: 'xml.dmn-version' },
  },
  {
    id: 'EDGE-XML-03-vendor-element',
    source: 'xml: unknown vendor element inside decision',
    xml: xAge().replace('<decisionTable', '<extensionElements><vendor:foo xmlns:vendor="urn:v"/></extensionElements><unknownThing/><decisionTable'),
    expect: { rejected: 'xml.extension-elements' },
  },
  {
    id: 'EDGE-XML-04-doctype-system',
    source: 'xml: DOCTYPE with SYSTEM entity',
    xml: xAge().replace('<?xml version="1.0" encoding="UTF-8"?>', '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]>'),
    expect: { rejected: 'xml.doctype' },
  },
  {
    id: 'EDGE-XML-05-internal-entity',
    source: 'xml: internal entity expansion attempt',
    xml: xAge().replace('<?xml version="1.0" encoding="UTF-8"?>', '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]>'),
    expect: { rejected: 'xml.doctype' },
  },
  { id: 'EDGE-XML-06-malformed', source: 'xml: malformed (unclosed)', xml: xAge().replace('</definitions>', ''), expect: { rejected: 'xml.malformed' } },
  {
    id: 'EDGE-XML-07-feel-syntax',
    source: 'xml: FEEL syntax error in rule',
    xml: xAge('UNIQUE', [{ id: 'r', in: ['>= 18'], out: ['"yes" +'] }]),
    expect: { rejected: 'feel.arithmetic' },
  },
  {
    id: 'EDGE-XML-08-external-java',
    source: 'xml: java external function in output',
    xml: xAge('UNIQUE', [{ id: 'r', in: ['>= 18'], out: ['function(a) external { java: { class: "java.lang.Runtime", method signature: "getRuntime()" } }'] }]),
    expect: { rejected: 'feel.function-definition' },
  },
  {
    id: 'EDGE-XML-09-too-large',
    source: 'decision.release.maxXmlBytes = 262144 (was a 16384-character probe guard)',
    xml: xAge().replace('</definitions>', `<!--${'x'.repeat(262144)}--></definitions>`),
    expect: { rejected: 'xml.too-large' },
  },
  {
    id: 'EDGE-XML-10-literal-expression',
    source: 'profile dmn.x.other-boxed-expressions',
    xml: xAge().replace(/<decisionTable[\s\S]*<\/decisionTable>/, '<literalExpression><text>age</text></literalExpression>'),
    expect: { rejected: 'dmn.boxed-expression' },
  },
  {
    id: 'EDGE-XML-11-bkm',
    source: 'profile dmn.x.bkm-function-definitions',
    xml: xAge().replace('</definitions>', '<businessKnowledgeModel id="b" name="B"/></definitions>'),
    expect: { rejected: 'dmn.bkm' },
  },
  {
    id: 'EDGE-XML-12-decision-service',
    source: 'profile dmn.x.decision-services',
    xml: xAge().replace('</definitions>', '<decisionService id="s" name="S"/></definitions>'),
    expect: { rejected: 'dmn.decision-service' },
  },
  {
    id: 'EDGE-XML-13-import',
    source: 'profile dmn.x.imports',
    xml: xAge().replace('<inputData', '<import namespace="urn:x" name="x" importType="https://www.omg.org/spec/DMN/20230324/MODEL/"/><inputData'),
    expect: { rejected: 'dmn.import' },
  },
  {
    id: 'EDGE-XML-14-large-within-bound',
    source: 'a 200-rule table imports under the 256 KiB bound',
    xml: manyRules(200),
    decision: 'D',
    facts: { x: 199 },
    expect: { status: 'decided', value: 199 },
  },

  // ---- Temporal values and zones (SP05-07; type.instant; type.local-date; O3, O8, O9, K4) ----
  {
    id: 'EDGE-TIME-01-dst-gap-literal',
    source: 'temporal: DST gap date and time literal shifts silently (O9)',
    xml: xOne('< date and time("2026-03-08T02:30:00@America/Toronto")', { typeRef: 'date and time' }),
    expect: { rejected: 'feel.temporal-literal' },
  },
  {
    id: 'EDGE-TIME-02-time-literal',
    source: 'temporal: time("10:00:00-04:00") < time("13:00:00Z") (O3)',
    xml: xOne('time("10:00:00-04:00")', { typeRef: 'string' }),
    expect: { rejected: 'feel.temporal-literal' },
  },
  {
    id: 'EDGE-TIME-03-duration-literal',
    source: 'temporal: duration("P1M") > duration("P30D") is null',
    xml: xOne('duration("P1D")', { typeRef: 'string' }),
    expect: { rejected: 'feel.temporal-literal' },
  },
  { id: 'EDGE-TIME-04-at-literal', source: 'temporal: @"..." literals', xml: xOne('@"2026-01-01"', { typeRef: 'date' }), expect: { rejected: 'feel.temporal-literal' } },
  { id: 'EDGE-TIME-05-now', source: 'temporal: now() with clock depends on process TZ (O8, K4)', xml: xOut('now()', 'string'), expect: { rejected: 'feel.ambient-time' } },
  { id: 'EDGE-TIME-06-today', source: 'temporal: today() with clock option', xml: xOut('today()', 'string'), expect: { rejected: 'feel.ambient-time' } },
  {
    id: 'EDGE-TIME-07-instant-equality-offsets',
    source: 'temporal: 01:30:00-04:00 = 05:30:00Z',
    xml: xmlInstants('b'),
    decision: 'D',
    facts: { a: '2026-11-01T01:30:00-04:00', b: '2026-11-01T05:30:00Z' },
    expect: { status: 'decided', value: 'match' },
  },
  {
    id: 'EDGE-TIME-08-instant-order-offsets-lt',
    source: 'zoneorder: 01:30:00-04:00 < 05:00:00Z returned true (O3)',
    xml: xmlInstants('< date and time("2026-11-01T05:00:00Z")'),
    decision: 'D',
    facts: { a: '2026-11-01T01:30:00-04:00', b: '2026-11-01T05:00:00Z' },
    expect: { status: 'no-match', outcome: 'hold' },
  },
  {
    id: 'EDGE-TIME-09-instant-order-offsets-gt',
    source: 'zoneorder: 01:30:00-04:00 > 05:00:00Z returned false (O3)',
    xml: xmlInstants('> date and time("2026-11-01T05:00:00Z")'),
    decision: 'D',
    facts: { a: '2026-11-01T01:30:00-04:00', b: '2026-11-01T05:00:00Z' },
    expect: { status: 'decided', value: 'match' },
  },
  {
    id: 'EDGE-TIME-10-instant-plus09',
    source: 'zoneorder: 09:00:00+09:00 < 01:00:00Z returned false (O3)',
    xml: xmlInstants('< date and time("2026-11-01T01:00:00Z")'),
    decision: 'D',
    facts: { a: '2026-11-01T09:00:00+09:00', b: '2026-11-01T01:00:00Z' },
    expect: { status: 'decided', value: 'match' },
  },
  {
    id: 'EDGE-TIME-11-instant-range',
    source: 'zoneorder: offset value inside a range written in another offset',
    xml: xmlInstants('[date and time("2026-11-01T01:30:00-04:00")..date and time("2026-11-01T14:30:00+09:00")]'),
    decision: 'D',
    facts: { a: '2026-11-01T05:30:00Z', b: '2026-11-01T05:30:00Z' },
    expect: { status: 'decided', value: 'match' },
  },
  {
    id: 'EDGE-TIME-21-order-fact-operand',
    source: 'feel.test.order: literal operands only; facts compare by equality',
    xml: xmlInstants('< b'),
    expect: { rejected: 'feel.order-fact-operand' },
  },
  {
    id: 'EDGE-TIME-22-zoned-instant-literal',
    source: 'temporal: zone-id date and time literal (O9 DST gap)',
    xml: xmlInstants('< date and time("2026-11-01T01:30:00@America/Toronto")'),
    expect: { rejected: 'feel.temporal-literal' },
  },
  {
    id: 'EDGE-TIME-23-zoneless-instant-literal',
    source: 'temporal: local date and time literal compared lexically (O3)',
    xml: xmlInstants('< date and time("2026-11-01T01:30:00")'),
    expect: { rejected: 'feel.temporal-literal' },
  },
  {
    id: 'EDGE-TIME-12-zoneless-instant',
    source: 'temporal: local date and time compared lexically with zoned values',
    xml: xmlInstants('b'),
    decision: 'D',
    facts: { a: '2026-11-01T01:30:00', b: '2026-11-01T05:30:00Z' },
    expect: { outcome: 'error', diagnostic: 'fact.instant' },
  },
  {
    id: 'EDGE-TIME-13-zone-id-instant',
    source: 'type.instant requires an explicit offset (zone ids are recorded separately)',
    xml: xmlInstants('b'),
    decision: 'D',
    facts: { a: '2026-11-01T01:30:00@America/Toronto', b: '2026-11-01T05:30:00Z' },
    expect: { outcome: 'error', diagnostic: 'fact.instant' },
  },
  {
    id: 'EDGE-TIME-14-invalid-date-fact',
    source: 'temporal: date("2026-02-29") is null',
    model: outcomeTable([input('day', 'local-date')], [['r', { day: test.ge(lit.date('2026-01-01')) }, permit]]),
    decision: 'd',
    facts: { day: '2026-02-29' },
    expect: { outcome: 'error', diagnostic: 'fact.date' },
  },
  {
    id: 'EDGE-TIME-15-leap-date-fact',
    source: 'temporal: date("2028-02-29") valid',
    model: outcomeTable([input('day', 'local-date')], [['r', { day: test.ge(lit.date('2028-01-01')) }, permit]]),
    decision: 'd',
    facts: { day: '2028-02-29' },
    expect: { outcome: 'permit' },
  },
  {
    id: 'EDGE-TIME-16-invalid-date-literal',
    source: 'temporal: date(2026, 2, 29) / invalid literal',
    xml: xOne('date("2026-02-29")', { typeRef: 'date' }),
    expect: { rejected: 'feel.invalid-date' },
  },
  {
    id: 'EDGE-TIME-17-local-date-boundary',
    source: 'local-date range boundary is inclusive and calendar exact',
    model: outcomeTable(
      [input('day', 'local-date')],
      [
        ['v1', { day: test.between(lit.date('2026-01-01'), lit.date('2026-10-31')) }, permit],
        ['v2', { day: test.ge(lit.date('2026-11-01')) }, deny],
      ],
    ),
    decision: 'd',
    facts: { day: '2026-11-01' },
    expect: { outcome: 'deny', selectedRule: 'v2' },
  },
  {
    id: 'EDGE-TIME-18-unknown-zone',
    source: 'temporal: unknown zone @Mars/Phobos',
    model: outcomeTable([input('zone', 'time-zone')], [['r', { zone: test.eq(lit.zone('America/Toronto')) }, permit]]),
    decision: 'd',
    facts: { zone: 'Mars/Phobos' },
    expect: { outcome: 'error', diagnostic: 'fact.zone' },
  },
  {
    id: 'EDGE-TIME-19-zone-equality',
    source: 'type.time-zone explicit IANA identifier',
    model: outcomeTable([input('zone', 'time-zone')], [['r', { zone: test.eq(lit.zone('America/Toronto')) }, permit]]),
    decision: 'd',
    facts: { zone: 'America/Toronto' },
    expect: { outcome: 'permit' },
  },
  {
    id: 'EDGE-TIME-20-hour-25',
    source: 'temporal: date and time("...T25:00:00Z")',
    xml: xmlInstants('b'),
    decision: 'D',
    facts: { a: '2026-10-10T25:00:00Z', b: '2026-11-01T05:30:00Z' },
    expect: { outcome: 'error', diagnostic: 'fact.instant' },
  },

  // ---- Host access and global state (O11) ----
  { id: 'EDGE-HOST-01-constructor-call', source: 'host: top-level constructor(1)', xml: xOut('constructor(1)'), expect: { rejected: 'feel.function-call' } },
  { id: 'EDGE-HOST-02-to-string-call', source: 'host: toString() / valueOf() / hasOwnProperty', xml: xOut('toString()', 'string'), expect: { rejected: 'feel.function-call' } },
  {
    id: 'EDGE-HOST-03-proto-name',
    source: 'host: __proto__ top-level name',
    xml: xOne('-', { out: '__proto__', outType: 'string', typeRef: 'string' }),
    expect: { rejected: 'feel.unknown-name' },
  },
  {
    id: 'EDGE-HOST-04-property-constructor',
    source: 'host: x.constructor on a context',
    xml: xOne('-', { out: 'x.constructor', outType: 'string', typeRef: 'string' }),
    expect: { rejected: 'feel.unknown-name' },
  },
  {
    id: 'EDGE-HOST-05-function-fact',
    source: 'host: f(1) where f is a JS function fact runs host code',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: () => ({ age: () => 'ran-host-code' }),
    expect: { outcome: 'error', diagnostic: 'fact.function' },
  },
  {
    id: 'EDGE-HOST-06-getter-fact',
    source: 'fact boundary never invokes accessors',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: (probe) =>
      Object.defineProperty({}, 'age', {
        enumerable: true,
        get() {
          probe.invoked = true;
          return 30;
        },
      }),
    expect: { outcome: 'error', diagnostic: 'fact.accessor', notInvoked: true },
  },
  {
    id: 'EDGE-HOST-07-proxy-fact',
    source: 'fact boundary never invokes proxy traps',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: (probe) =>
      new Proxy(
        { age: 30 },
        {
          ownKeys(t) {
            probe.invoked = true;
            return Reflect.ownKeys(t);
          },
          get(t, k) {
            probe.invoked = true;
            return t[k];
          },
        },
      ),
    expect: { outcome: 'error', diagnostic: 'fact.proxy', notInvoked: true },
  },
  {
    id: 'EDGE-HOST-08-date-object-fact',
    source: 'temporal: raw JS Date fact compared with a FEEL date',
    xml: xmlInstants('b'),
    decision: 'D',
    facts: () => ({ a: new Date('2026-11-01T05:30:00Z'), b: '2026-11-01T05:30:00Z' }),
    expect: { outcome: 'error', diagnostic: 'fact.not-plain' },
  },
  {
    id: 'EDGE-HOST-09-prototype-key-fact',
    source: 'host: prototype-named fact keys are undeclared data',
    model: ageTable('FIRST'),
    decision: 'd',
    facts: () => JSON.parse('{"age": 30, "__proto__": {"polluted": true}}'),
    expect: { outcome: 'error', diagnostic: 'fact.undeclared' },
  },

  // ---- Resource bounds before parsing (O7; feel.expression.* and decision.table.* bounds) ----
  {
    id: 'EDGE-RES-01-deep-parens-50k',
    source: 'hostile: 50k nested parentheses raise RangeError',
    xml: xOne(`${'('.repeat(50000)}1${')'.repeat(50000)}`),
    expect: { rejected: 'feel.too-long' },
  },
  {
    id: 'EDGE-RES-02-deep-not-within-xml',
    source: 'hostile: 20k nested not( (expression cap)',
    xml: xOne(`${'not('.repeat(1100)}1${')'.repeat(1100)}`),
    expect: { rejected: 'feel.too-long' },
  },
  { id: 'EDGE-RES-03-parenthesized', source: 'hostile: nested parentheses inside the expression cap', xml: xOne('((((1))))'), expect: { rejected: 'feel.unsupported-construct' } },
  {
    id: 'EDGE-RES-04-long-chain',
    source: 'hostile: 200k-term 1+1+... parsed before maxNodes',
    xml: xOut(Array(2000).fill('1').join('+')),
    expect: { rejected: 'feel.arithmetic' },
  },
  { id: 'EDGE-RES-05-for-loop', source: 'hostile: count(for i in 1..5000000 return i)', xml: xOut('for i in 1..5000000 return i'), expect: { rejected: 'feel.iteration' } },
  {
    id: 'EDGE-RES-06-regex',
    source: 'hostile: matches(?, "(a+)+$") ReDoS ran 5 to 7 s past the limit',
    xml: xOne('matches(?, "(a+)+$")', { typeRef: 'string' }),
    expect: { rejected: 'feel.regex' },
  },
  { id: 'EDGE-RES-07-string-join', source: 'hostile: string join(for ...) blow-up', xml: xOut('string join(["x"])', 'string'), expect: { rejected: 'feel.function-call' } },
  { id: 'EDGE-RES-08-rules-over-bound', source: 'decision.table.maxRules = 200', xml: manyRules(201), expect: { rejected: 'bounds.rules' } },
  { id: 'EDGE-RES-09-10k-rules', source: 'hostile: DMN table with 10,000 rules ran past 20 s', xml: manyRules(10000), expect: { rejected: 'xml.too-large' } },
  {
    id: 'EDGE-RES-10-columns-over-bound',
    source: 'decision.table.maxInputColumns = 12',
    xml: xmlTable({
      inputs: Array.from({ length: 13 }, (_, i) => ({ expr: `x${i}`, typeRef: 'number' })),
      outputs: [{ name: 'o', typeRef: 'number' }],
      rules: [{ id: 'r', in: Array(13).fill('-'), out: ['1'] }],
      inputData: Array.from({ length: 13 }, (_, i) => ({ name: `x${i}`, typeRef: 'number' })),
    }),
    expect: { rejected: 'bounds.input-columns' },
  },
  {
    id: 'EDGE-RES-11-list-over-bound',
    source: 'feel.list.maxLiteralItems = 64',
    xml: xOne(Array.from({ length: 65 }, (_, i) => String(i)).join(',')),
    expect: { rejected: 'feel.list-too-long' },
  },
  {
    id: 'EDGE-RES-12-string-over-bound',
    source: 'model.maxStringLiteralChars = 256',
    xml: xOne(`"${'a'.repeat(257)}"`, { typeRef: 'string' }),
    expect: { rejected: 'feel.string-too-long' },
  },
  {
    id: 'EDGE-RES-13-unclosed-comments',
    source: 'hostile: 200 KB of unclosed comments took 5.45 s',
    xml: `<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/">${'<!--'.repeat(50000)}`,
    expect: { rejected: 'xml.malformed' },
  },
  {
    id: 'EDGE-RES-14-nested-elements',
    source: 'hostile: 100k nested elements (12.7 s then RangeError)',
    xml: `<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/">${'<a>'.repeat(30000)}${'</a>'.repeat(30000)}</definitions>`,
    expect: { rejected: 'xml.malformed' },
  },
  {
    id: 'EDGE-RES-15-max-profile-table',
    source: 'decision.evaluation.maxTimeMs = 100 on the largest profile table (200 rules x 12 columns)',
    model: maxProfileModel(),
    decision: 'd',
    facts: maxFacts(199),
    expect: { outcome: 'deny', selectedRule: 'r199' },
  },
  {
    id: 'EDGE-RES-16-max-profile-table-no-match',
    source: 'largest profile table, full scan without a match',
    model: maxProfileModel(),
    decision: 'd',
    facts: maxFacts(5000),
    expect: { outcome: 'hold', status: 'no-match' },
  },
];

// ---- Contract forms added with ADR 0013 (fact outputs, decision data flow, closed enum sets,
// instant constants, fact equality operands, not-in and not-between). Required outcomes follow the
// profile constructs feel.output.constant-or-fact, dmn.drg.acyclic, type.enum, feel.literal.temporal,
// feel.test.order/range/equality and feel.bool.combination.
const permitOut = { outcome: lit.enum('permit') };
const factOut = (extra = {}) =>
  model('edge-fact-out', {
    inputs: [
      input('traveler', 'string'),
      input('price', 'money-exact-decimal'),
      input('deadline', 'instant'),
      input('note', 'string', { required: false }),
      input('tier', 'enum', { values: ['gold', 'silver'] }),
      input('ref', 'string', { nullable: true }),
    ],
    decisions: [
      table('d', {
        inputs: ['traveler'],
        outputs: [
          ['outcome', 'enum'],
          ['who', extra.whoType ?? 'string'],
          ['cost', 'money-exact-decimal'],
          ['due', 'instant'],
          ['memo', 'string'],
          ['tier', 'enum', extra.tierValues ?? ['gold', 'silver', 'bronze']],
        ],
        rules: [
          ['r', {}, { ...permitOut, who: lit.fact('traveler'), cost: lit.fact('price'), due: lit.fact('deadline'), memo: lit.fact(extra.memo ?? 'note'), tier: lit.fact('tier') }],
        ],
      }),
    ],
  });
const factFacts = { traveler: 'T-1', price: { amount: '12.50', currency: 'CAD' }, deadline: '2026-11-01T01:30:00-04:00', note: 'x', tier: 'gold', ref: null };

const flow = (variant = {}) =>
  model('edge-flow', {
    inputs: [input('age', 'integer', { unknown: 'deny' }), input('region', 'enum', { values: ['ca', 'us'] })],
    decisions: [
      table('banding', {
        inputs: ['age'],
        outputs: [['band', 'enum', ['minor', 'adult']]],
        rules: [
          ['minor', { age: test.between(lit.int(0), lit.int(17)) }, { band: lit.enum('minor') }],
          ['adult', { age: test.between(lit.int(18), lit.int(130)) }, { band: lit.enum('adult') }],
        ],
      }),
      table('eligibility', {
        inputs: [bind(variant.columnName ?? 'band', 'banding', variant.output ?? 'band'), 'region'],
        requires: variant.requires ?? ['banding'],
        outputs: [['outcome', 'enum']],
        rules: [
          ['adult-ca', { [variant.columnName ?? 'band']: test.eq(lit.enum('adult')), region: test.eq(lit.enum('ca')) }, permitOut],
          ['adult-us', { [variant.columnName ?? 'band']: test.eq(lit.enum('adult')), region: test.eq(lit.enum('us')) }, { outcome: lit.enum('require-evidence') }],
          ['minor', { [variant.columnName ?? 'band']: test.eq(lit.enum(variant.minorLiteral ?? 'minor')) }, { outcome: lit.enum('deny') }],
        ],
      }),
    ],
  });

const enumModel = (inputValues, ruleLiteral = 'ca', outputValues) =>
  model('edge-enum', {
    inputs: [
      inputValues === null
        ? { name: 'region', type: 'enum', factPath: 'region', required: true, nullable: false, unknown: 'hold' }
        : input('region', 'enum', { values: inputValues }),
    ],
    decisions: [
      table('d', {
        inputs: ['region'],
        outputs: [['outcome', 'enum', outputValues]],
        rules: [
          ['domestic', { region: test.eq(lit.enum(ruleLiteral)) }, permitOut],
          ['other', { region: test.ne(lit.enum(ruleLiteral)) }, { outcome: lit.enum('hold') }],
        ],
      }),
    ],
  });

const instantModel = (extra = {}) =>
  model('edge-instant', {
    inputs: [input('handover', 'instant')],
    decisions: [
      table('cutoff', {
        inputs: ['handover'],
        outputs: [
          ['outcome', 'enum'],
          ['due', 'instant'],
        ],
        rules: [
          ['before', { handover: test.lt(lit.instant(extra.cutoff ?? '2026-11-01T01:00:00-04:00')) }, { ...permitOut, due: lit.instant('2026-11-01T01:00:00-04:00') }],
          ['at-or-after', { handover: test.ge(lit.instant('2026-11-01T05:00:00Z')) }, { outcome: lit.enum('deny'), due: lit.instant('2026-11-01T01:00:00-04:00') }],
        ],
      }),
      table('window', {
        inputs: ['handover'],
        outputs: [['outcome', 'enum']],
        rules: [
          ['inside', { handover: test.between(lit.instant('2026-11-01T00:00:00-04:00'), lit.instant('2026-11-01T18:00:00+09:00')) }, permitOut],
          ['outside', { handover: test.notBetween(lit.instant('2026-11-01T00:00:00-04:00'), lit.instant('2026-11-01T18:00:00+09:00')) }, { outcome: lit.enum('deny') }],
        ],
      }),
    ],
  });

const neg = model('edge-neg', {
  inputs: [input('code', 'string', { nullable: true }), input('weight', 'integer', { nullable: true })],
  decisions: [
    table('codes', { inputs: ['code'], outputs: [['outcome', 'enum']], rules: [['not-ab', { code: test.notIn(lit.str('a'), lit.str('b')) }, permitOut]] }),
    table('weights', { inputs: ['weight'], outputs: [['outcome', 'enum']], rules: [['outside-inclusive', { weight: test.notBetween(lit.int(10), lit.int(20)) }, permitOut]] }),
    table('weights-exclusive', {
      inputs: ['weight'],
      outputs: [['outcome', 'enum']],
      rules: [['outside-exclusive', { weight: test.notBetween(lit.int(10), lit.int(20), false) }, permitOut]],
    }),
  ],
});

const eqf = (operandInput = 'screened') =>
  model('edge-eqf', {
    inputs: [input('current', 'integer'), input('screened', 'integer'), input('prior', 'integer', { required: false }), input('label', 'string')],
    decisions: [
      table('same', { inputs: ['current'], outputs: [['outcome', 'enum']], rules: [['equal', { current: test.eq(lit.fact(operandInput)) }, permitOut]] }),
      table('changed', {
        inputs: ['current'],
        outputs: [['outcome', 'enum']],
        rules: [['differs', { current: test.ne(lit.fact('prior')) }, { outcome: lit.enum('require-evidence') }]],
      }),
    ],
  });

const FORM_CASES = [
  {
    id: 'EDGE-OUT-01-fact-outputs',
    source: 'feel.output.constant-or-fact: typed fact outputs (string, money, instant, enum)',
    model: factOut(),
    decision: 'd',
    facts: factFacts,
    expect: { status: 'decided', value: { outcome: 'permit', who: 'T-1', cost: { currency: 'CAD', minorUnits: 1250 }, due: '2026-11-01T05:30:00.000Z', memo: 'x', tier: 'gold' } },
  },
  {
    id: 'EDGE-OUT-02-fact-output-absent-optional',
    source: 'feel.output.constant-or-fact: an optional input that is absent yields null',
    model: factOut(),
    decision: 'd',
    facts: (({ note: _omitted, ...rest }) => rest)(factFacts),
    expect: { status: 'decided', value: { outcome: 'permit', who: 'T-1', cost: { currency: 'CAD', minorUnits: 1250 }, due: '2026-11-01T05:30:00.000Z', memo: null, tier: 'gold' } },
  },
  {
    id: 'EDGE-OUT-03-fact-output-nullable-null',
    source: 'feel.output.constant-or-fact: a nullable input that is null yields null',
    model: factOut({ memo: 'ref' }),
    decision: 'd',
    facts: { ...factFacts, ref: null },
    expect: { status: 'decided', selectedRule: 'r' },
  },
  {
    id: 'EDGE-OUT-04-fact-output-enum-subset',
    source: 'type.enum: an enum fact output set must be a subset of the output set',
    model: factOut({ tierValues: ['gold'] }),
    expect: { rejected: 'type.enum-subset' },
  },
  {
    id: 'EDGE-OUT-05-fact-output-type',
    source: 'feel.output.constant-or-fact: the fact has the output type',
    model: factOut({ whoType: 'integer' }),
    expect: { rejected: 'type.mismatch' },
  },
  {
    id: 'EDGE-FLOW-01-bound-output',
    source: 'dmn.drg.acyclic: a dependent decision consumes a required decision output as data',
    model: flow(),
    decision: 'eligibility',
    facts: { age: 30, region: 'ca' },
    expect: { outcome: 'permit', selectedRule: 'adult-ca', trace: ['banding', 'eligibility'] },
  },
  {
    id: 'EDGE-FLOW-02-bound-output-minor',
    source: 'dmn.drg.acyclic data flow',
    model: flow(),
    decision: 'eligibility',
    facts: { age: 10, region: 'us' },
    expect: { outcome: 'deny', selectedRule: 'minor' },
  },
  {
    id: 'EDGE-FLOW-03-upstream-unknown',
    source: 'dmn.drg.acyclic: required decision unknown (missing fact, deny route) blocks the dependent',
    model: flow(),
    decision: 'eligibility',
    facts: { region: 'ca' },
    expect: { outcome: 'deny', status: 'blocked', trace: ['banding', 'eligibility'] },
  },
  {
    id: 'EDGE-FLOW-04-upstream-held',
    source: 'dmn.drg.acyclic: required decision held (no match) blocks the dependent with hold',
    model: flow(),
    decision: 'eligibility',
    facts: { age: 200, region: 'ca' },
    expect: { outcome: 'hold', status: 'blocked' },
  },
  { id: 'EDGE-FLOW-05-binding-not-required', source: 'identity.binding-not-required', model: flow({ requires: [] }), expect: { rejected: 'identity.binding-not-required' } },
  { id: 'EDGE-FLOW-06-binding-unknown-output', source: 'identity.unknown-output', model: flow({ output: 'grade' }), expect: { rejected: 'identity.unknown-output' } },
  { id: 'EDGE-FLOW-07-binding-shadows-input', source: 'identity.column-shadows-input', model: flow({ columnName: 'age' }), expect: { rejected: 'identity.column-shadows-input' } },
  {
    id: 'EDGE-FLOW-08-bound-enum-member',
    source: 'type.enum: literals on a bound column are members of the required output set',
    model: flow({ minorLiteral: 'senior' }),
    expect: { rejected: 'type.enum-member' },
  },
  {
    id: 'EDGE-ENUM-01-fact-outside-set',
    source: 'type.enum: enum facts must be members of the declared set',
    model: enumModel(['ca', 'us']),
    decision: 'd',
    facts: { region: 'mx' },
    expect: { outcome: 'error', diagnostic: 'fact.not-allowed' },
  },
  {
    id: 'EDGE-ENUM-02-member-fact',
    source: 'type.enum membership',
    model: enumModel(['ca', 'us']),
    decision: 'd',
    facts: { region: 'us' },
    expect: { outcome: 'hold', selectedRule: 'other' },
  },
  {
    id: 'EDGE-ENUM-03-literal-not-member',
    source: 'feel.literal.enum: test literal outside the declared set',
    model: enumModel(['ca', 'us'], 'mx'),
    expect: { rejected: 'type.enum-member' },
  },
  { id: 'EDGE-ENUM-04-undeclared-set', source: 'type.enum: an enum input declares its closed set', model: enumModel(null), expect: { rejected: 'schema.required' } },
  {
    id: 'EDGE-ENUM-05-output-literal-not-member',
    source: 'feel.literal.enum: output literal outside the declared output set',
    model: enumModel(['ca', 'us'], 'ca', ['permit']),
    expect: { rejected: 'type.enum-member' },
  },
  {
    id: 'EDGE-INST-01-order-across-offsets',
    source: 'feel.test.order: instants compared in UTC (O3)',
    model: instantModel(),
    decision: 'cutoff',
    facts: { handover: '2026-11-01T01:30:00-04:00' },
    expect: { outcome: 'deny', selectedRule: 'at-or-after', value: { outcome: 'deny', due: '2026-11-01T05:00:00.000Z' } },
  },
  {
    id: 'EDGE-INST-02-before-cutoff',
    source: 'feel.test.order instants',
    model: instantModel(),
    decision: 'cutoff',
    facts: { handover: '2026-11-01T04:59:59Z' },
    expect: { outcome: 'permit', selectedRule: 'before' },
  },
  {
    id: 'EDGE-INST-03-equal-instant-other-offset',
    source: 'feel.test.order: 01:00-04:00 equals 05:00Z',
    model: instantModel(),
    decision: 'cutoff',
    facts: { handover: '2026-11-01T14:00:00+09:00' },
    expect: { outcome: 'deny', selectedRule: 'at-or-after' },
  },
  {
    id: 'EDGE-INST-04-range-mixed-offsets',
    source: 'feel.test.range on instants with endpoints in different offsets',
    model: instantModel(),
    decision: 'window',
    facts: { handover: '2026-11-01T05:30:00Z' },
    expect: { outcome: 'permit', selectedRule: 'inside' },
  },
  {
    id: 'EDGE-INST-05-not-between-instants',
    source: 'not-between on instants',
    model: instantModel(),
    decision: 'window',
    facts: { handover: '2026-11-01T09:00:01Z' },
    expect: { outcome: 'deny', selectedRule: 'outside' },
  },
  {
    id: 'EDGE-INST-06-invalid-literal',
    source: 'value.instant: calendar-invalid instant literal',
    model: instantModel({ cutoff: '2026-02-30T00:00:00Z' }),
    expect: { rejected: 'value.instant' },
  },
  {
    id: 'EDGE-INST-07-cross-kind',
    source: 'feel.test.order: a local date never compares with an instant',
    model: (() => {
      const m = instantModel();
      m.decisions[0].rules[0].when[0].test = test.lt(lit.date('2026-11-01'));
      return m;
    })(),
    expect: { rejected: 'type.mismatch' },
  },
  {
    id: 'EDGE-NEG-01-not-in-match',
    source: 'feel.bool.combination: not-in',
    model: neg,
    decision: 'codes',
    facts: { code: 'c', weight: 1 },
    expect: { outcome: 'permit', selectedRule: 'not-ab' },
  },
  { id: 'EDGE-NEG-02-not-in-member', source: 'not-in member', model: neg, decision: 'codes', facts: { code: 'a', weight: 1 }, expect: { outcome: 'hold', status: 'no-match' } },
  {
    id: 'EDGE-NEG-03-not-in-null',
    source: 'not-in with explicit null: null is not in the list (FEEL-conformant, like ne; documented)',
    model: neg,
    decision: 'codes',
    facts: { code: null, weight: 1 },
    expect: { outcome: 'permit', selectedRule: 'not-ab' },
  },
  {
    id: 'EDGE-NEG-04-not-between-inclusive-boundary',
    source: 'not-between inclusive boundary',
    model: neg,
    decision: 'weights',
    facts: { code: 'c', weight: 20 },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-NEG-05-not-between-outside',
    source: 'not-between outside',
    model: neg,
    decision: 'weights',
    facts: { code: 'c', weight: 21 },
    expect: { outcome: 'permit', selectedRule: 'outside-inclusive' },
  },
  {
    id: 'EDGE-NEG-06-not-between-exclusive-boundary',
    source: 'not-between exclusive boundary',
    model: neg,
    decision: 'weights-exclusive',
    facts: { code: 'c', weight: 20 },
    expect: { outcome: 'permit', selectedRule: 'outside-exclusive' },
  },
  {
    id: 'EDGE-NEG-07-not-between-null',
    source: 'not-between with null: the range test is unknown, so its negation never matches',
    model: neg,
    decision: 'weights',
    facts: { code: 'c', weight: null },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-NEG-08-not-between-string',
    source: 'feel.test.range: order kinds only',
    model: (() => {
      const m = structuredClone(neg);
      m.decisions[0].rules[0].when[0].test = test.notBetween(lit.str('a'), lit.str('b'));
      return m;
    })(),
    expect: { rejected: 'feel.order-unsupported-type' },
  },
  {
    id: 'EDGE-EQF-01-eq-fact',
    source: 'feel.test.equality against a declared fact',
    model: eqf(),
    decision: 'same',
    facts: { current: 3, screened: 3, prior: 3, label: 'x' },
    expect: { outcome: 'permit', selectedRule: 'equal' },
  },
  {
    id: 'EDGE-EQF-02-eq-fact-differs',
    source: 'feel.test.equality against a declared fact',
    model: eqf(),
    decision: 'same',
    facts: { current: 4, screened: 3, prior: 3, label: 'x' },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-EQF-03-ne-fact',
    source: 'ne against a declared fact',
    model: eqf(),
    decision: 'changed',
    facts: { current: 4, screened: 3, prior: 3, label: 'x' },
    expect: { outcome: 'require-evidence', selectedRule: 'differs' },
  },
  {
    id: 'EDGE-EQF-04-ne-fact-absent-operand',
    source: 'ne against an optional fact that is absent: the comparison is unknown, never true',
    model: eqf(),
    decision: 'changed',
    facts: { current: 4, screened: 3, label: 'x' },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  { id: 'EDGE-EQF-05-fact-operand-type', source: 'feel.test.equality: the fact has the column type', model: eqf('label'), expect: { rejected: 'type.mismatch' } },
];

// ---- Independent review findings (PR17 review): surviving mutants, outcome authority (D1, D2) and
// importer strictness. Each case names the defect it kills.
const dayModel = model('edge-instant-day', {
  inputs: [input('handover', 'instant')],
  decisions: [table('d', { inputs: ['handover'], outputs: [['outcome', 'enum']], rules: [['before', { handover: test.lt(lit.instant('2026-03-08T07:00:00Z')) }, permitOut]] })],
});
const rangeModel = model('edge-range', {
  inputs: [input('n', 'integer')],
  decisions: [table('d', { inputs: ['n'], outputs: [['outcome', 'enum']], rules: [['open', { n: test.between(lit.int(10), lit.int(20), false) }, permitOut]] })],
});
const outcomeModel = (rule, noMatch = { kind: 'hold' }) =>
  model('edge-outcome-authority', {
    inputs: [input('verdict', 'enum', { values: ['permit', 'deny'] }), input('label', 'string', { required: false })],
    decisions: [
      table('d', { inputs: ['verdict'], outputs: [['outcome', 'enum', ['permit', 'deny', 'hold']]], rules: [['r', { verdict: test.eq(lit.enum('deny')) }, rule]], noMatch }),
    ],
  });
const xmlOutcome = (out, def) =>
  xmlTable({
    inputs: [{ expr: 'x', typeRef: 'string' }],
    outputs: [{ name: 'outcome', typeRef: 'string', ...(def ? { def } : {}) }],
    rules: [{ id: 'r', in: ['"a"'], out: [out] }],
    inputData: [{ name: 'x', typeRef: 'string' }],
  });
const plainXml = xAge();
const REVIEW_CASES = [
  {
    id: 'EDGE-INST-08-later-day-earlier-time',
    source: 'review mutant m: instants compared by time of day only',
    model: dayModel,
    decision: 'd',
    facts: { handover: '2026-03-09T01:00:00Z' },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-INST-09-earlier-instant',
    source: 'feel.test.order on instants',
    model: dayModel,
    decision: 'd',
    facts: { handover: '2026-03-08T06:59:59.999Z' },
    expect: { outcome: 'permit', selectedRule: 'before' },
  },
  {
    id: 'EDGE-RANGE-01-exclusive-low-bound',
    source: 'review mutant q: exclusive lower bound treated as closed',
    model: rangeModel,
    decision: 'd',
    facts: { n: 10 },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  {
    id: 'EDGE-RANGE-02-exclusive-high-bound',
    source: 'exclusive upper bound',
    model: rangeModel,
    decision: 'd',
    facts: { n: 20 },
    expect: { outcome: 'hold', status: 'no-match' },
  },
  { id: 'EDGE-RANGE-03-inside-open-range', source: 'open range interior', model: rangeModel, decision: 'd', facts: { n: 11 }, expect: { outcome: 'permit', selectedRule: 'open' } },
  {
    id: 'EDGE-OUT-06-default-permit',
    source: 'D1: a no-match default never authorizes',
    model: outcomeModel(permitOut, { kind: 'default', then: { outcome: lit.enum('permit') } }),
    expect: { rejected: 'outcome.default-permit' },
  },
  {
    id: 'EDGE-OUT-07-outcome-fact',
    source: 'D2: the outcome is an authored literal, never a fact reference',
    model: outcomeModel({ outcome: lit.fact('verdict') }),
    expect: { rejected: 'outcome.not-literal' },
  },
  {
    id: 'EDGE-OUT-08-outcome-null',
    source: 'D2 and review mutant t: a null outcome is never a disposition',
    model: outcomeModel({ outcome: lit.null() }),
    expect: { rejected: 'outcome.not-literal' },
  },
  { id: 'EDGE-XML-15-default-permit', source: 'D1 in DMN XML', xml: xmlOutcome('"deny"', '"permit"'), expect: { rejected: 'outcome.default-permit' } },
  { id: 'EDGE-XML-16-outcome-fact', source: 'D2 in DMN XML', xml: xmlOutcome('x'), expect: { rejected: 'outcome.not-literal' } },
  { id: 'EDGE-XML-17-outcome-null', source: 'D2 in DMN XML', xml: xmlOutcome('null'), expect: { rejected: 'outcome.not-literal' } },
  {
    id: 'EDGE-XML-18-duplicate-text',
    source: 'review: duplicate text silently dropped',
    xml: plainXml.replace('<inputEntry><text>&gt;= 18</text>', '<inputEntry><text>&gt;= 18</text><text>-</text>'),
    expect: { rejected: 'xml.duplicate-element' },
  },
  {
    id: 'EDGE-XML-19-element-in-text',
    source: 'review: element child inside text dropped',
    xml: plainXml.replace('<inputEntry><text>&gt;= 18</text>', '<inputEntry><text>-<x>&gt;= 18</x></text>'),
    expect: { rejected: 'xml.mixed-content' },
  },
  {
    id: 'EDGE-XML-20-duplicate-input-expression',
    source: 'review: duplicate inputExpression dropped',
    xml: plainXml.replace(
      '<inputExpression typeRef="number"><text>age</text></inputExpression>',
      '<inputExpression typeRef="number"><text>age</text></inputExpression><inputExpression typeRef="number"><text>age</text></inputExpression>',
    ),
    expect: { rejected: 'xml.duplicate-element' },
  },
  {
    id: 'EDGE-XML-21-duplicate-variable',
    source: 'review: duplicate variable dropped',
    xml: plainXml.replace('<variable name="age" typeRef="number"/>', '<variable name="age" typeRef="number"/><variable name="age" typeRef="string"/>'),
    expect: { rejected: 'xml.duplicate-element' },
  },
  {
    id: 'EDGE-XML-22-duplicate-output-text',
    source: 'review: duplicate outputEntry text dropped',
    xml: plainXml.replace('<outputEntry><text>"adult"</text>', '<outputEntry><text>"adult"</text><text>"minor"</text>'),
    expect: { rejected: 'xml.duplicate-element' },
  },
  {
    id: 'EDGE-XML-23-stray-text',
    source: 'review nit: stray text in definitions',
    xml: plainXml.replace('<inputData', 'garbage text node<inputData'),
    expect: { rejected: 'xml.stray-text' },
  },
  {
    id: 'EDGE-XML-24-prototype-typeref',
    source: 'review Minor 3: typeRef resolved through Object.prototype',
    xml: plainXml.replace('<variable name="age" typeRef="number"/>', '<variable name="age" typeRef="constructor"/>'),
    expect: { rejected: 'type.unknown' },
  },
  {
    id: 'EDGE-XML-25-prototype-namespace',
    source: 'review Minor 3: xmlns="constructor" reported as a DMN version',
    xml: plainXml.replace('xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/"', 'xmlns="constructor"'),
    expect: { rejected: 'xml.namespace' },
  },
  {
    id: 'EDGE-XML-26-undeclared-prefix',
    source: 'review nit: prefixed attribute with an undeclared prefix accepted',
    xml: plainXml.replace('<decisionTable id="t"', '<decisionTable x:aggregation="SUM" id="t"'),
    expect: { rejected: 'xml.undeclared-prefix' },
  },
];

export const EDGE_CASES = [...BASE_CASES, ...FORM_CASES, ...REVIEW_CASES];
