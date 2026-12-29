// Owned DMN tests beside the TCK gate: the compiled form is plain JSON and stable, hit policies and aggregations, type
// coercion errors, decision services, and that evaluation is deterministic.
import assert from 'node:assert/strict';
import test from 'node:test';
import { context, DEFAULT_LIMITS, literal, parseDateTime, parseNumber } from '@moabualruz/rice-flow-feel';
import { parseDmn } from '@moabualruz/rice-flow-interchange';
import { createDmnEvaluator, unreadable } from '../dist/index.js';

const dmn = createDmnEvaluator();
const env = { now: parseDateTime('2026-11-30T10:00:00Z'), limits: DEFAULT_LIMITS };
const NS = 'https://example.invalid/dmn/test';

const model = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" namespace="${NS}" name="test" id="test">
${body}
</definitions>`;

const table = (hitPolicy, aggregation, rules) => `
  <inputData id="i_score" name="Score"><variable name="Score" typeRef="number"/></inputData>
  <decision id="d_grade" name="Grade">
    <variable name="Grade"/>
    <informationRequirement><requiredInput href="#i_score"/></informationRequirement>
    <decisionTable hitPolicy="${hitPolicy}"${aggregation ? ` aggregation="${aggregation}"` : ''}>
      <input id="in1"><inputExpression typeRef="number"><text>Score</text></inputExpression></input>
      <output id="out1" name="grade"><outputValues><text>"A","B","C"</text></outputValues></output>
      ${rules.map(([test, out], i) => `<rule id="r${i + 1}"><inputEntry><text>${test.replace(/</g, '&lt;')}</text></inputEntry><outputEntry><text>${out}</text></outputEntry></rule>`).join('\n')}
    </decisionTable>
  </decision>`;

async function compile(xml) {
  const { definitions } = await parseDmn(xml);
  const compiled = dmn.compile(definitions, []);
  assert.equal(compiled.kind, 'compiledDmn', JSON.stringify(compiled));
  return compiled;
}

const grade = async (hitPolicy, aggregation, rules, score) => {
  const compiled = await compile(model(table(hitPolicy, aggregation, rules)));
  const r = dmn.evaluateDecision(compiled, 'Grade', context([['Score', parseNumber(String(score))]]), env);
  return { value: literal(r.outputs.Grade), trace: r.decisions.find((d) => d.id === 'Grade') };
};

const RULES = [
  ['>= 90', '"A"'],
  ['>= 80', '"B"'],
  ['>= 0', '"C"'],
];

test('hit policies: UNIQUE errors on overlap, FIRST, PRIORITY, RULE ORDER, OUTPUT ORDER, ANY', async () => {
  const unique = await grade('UNIQUE', undefined, RULES, 95);
  assert.equal(unique.value, 'null');
  assert.match(unique.trace.errors.join(), /UNIQUE/);
  assert.equal((await grade('FIRST', undefined, RULES, 85)).value, '"B"');
  assert.equal((await grade('PRIORITY', undefined, [RULES[2], RULES[1], RULES[0]], 95)).value, '"A"');
  assert.equal((await grade('RULE ORDER', undefined, RULES, 95)).value, '["A", "B", "C"]');
  assert.equal((await grade('OUTPUT ORDER', undefined, [RULES[2], RULES[0], RULES[1]], 95)).value, '["A", "B", "C"]');
  assert.equal(
    (
      await grade(
        'ANY',
        undefined,
        [
          ['>= 0', '"C"'],
          ['< 50', '"C"'],
        ],
        10,
      )
    ).value,
    '"C"',
  );
  const first = await grade('FIRST', undefined, RULES, 95);
  assert.deepEqual(first.trace.matchedRules, ['r1', 'r2', 'r3']);
});

test('COLLECT aggregations over a numeric output', async () => {
  const numeric = [
    ['>= 0', '1'],
    ['>= 10', '2'],
    ['>= 20', '3'],
  ];
  const xml = (agg) => model(table('COLLECT', agg, numeric).replace('<outputValues><text>"A","B","C"</text></outputValues>', ''));
  const run = async (agg, score) => {
    const compiled = await compile(xml(agg));
    return literal(dmn.evaluateDecision(compiled, 'Grade', context([['Score', parseNumber(String(score))]]), env).outputs.Grade);
  };
  assert.equal(await run('SUM', 25), '6');
  assert.equal(await run('COUNT', 25), '3');
  assert.equal(await run('MIN', 25), '1');
  assert.equal(await run('MAX', 25), '3');
  assert.equal(await run(undefined, 15), '[1, 2]');
  assert.equal(await run('COUNT', -1), '0');
  assert.equal(await run('SUM', -1), 'null');
});

test('a value that does not conform to its type is null with an error', async () => {
  const compiled = await compile(
    model(`<inputData id="i_a" name="A"><variable name="A" typeRef="number"/></inputData>
  <decision id="d" name="D"><variable name="D" typeRef="string"/>
    <informationRequirement><requiredInput href="#i_a"/></informationRequirement>
    <literalExpression><text>A + 1</text></literalExpression></decision>`),
  );
  const r = dmn.evaluateDecision(compiled, 'D', context([['A', parseNumber('1')]]), env);
  assert.equal(r.outputs.D, null);
  assert.match(r.decisions[0].errors.join(), /does not conform to string/);
});

test('decision services evaluate their output decisions from their parameters', async () => {
  const compiled = await compile(
    model(`<inputData id="i_a" name="A"><variable name="A" typeRef="number"/></inputData>
  <decision id="d_double" name="Double"><variable name="Double" typeRef="number"/>
    <informationRequirement><requiredInput href="#i_a"/></informationRequirement>
    <literalExpression><text>A * 2</text></literalExpression></decision>
  <decisionService id="ds" name="Doubler"><variable name="Doubler"/>
    <outputDecision href="#d_double"/><inputData href="#i_a"/></decisionService>
  <decision id="d_use" name="Use"><variable name="Use"/>
    <knowledgeRequirement><requiredKnowledge href="#ds"/></knowledgeRequirement>
    <literalExpression><text>Doubler(21)</text></literalExpression></decision>`),
  );
  assert.equal(literal(dmn.evaluateService(compiled, 'Doubler', context([['A', parseNumber('5')]]), env).outputs.Double), '10');
  assert.equal(literal(dmn.evaluateDecision(compiled, 'Use', context([]), env).outputs.Use), '42');
});

test('the compiled form is plain JSON with a stable hash, and evaluation is deterministic', async () => {
  const xml = model(table('FIRST', undefined, RULES));
  const a = await compile(xml);
  const b = await compile(xml);
  assert.equal(a.sha256, b.sha256);
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  const copy = JSON.parse(JSON.stringify(a));
  assert.deepEqual(copy, JSON.parse(JSON.stringify(b)));
  const input = context([['Score', parseNumber('85')]]);
  assert.equal(literal(dmn.evaluateDecision(copy, 'Grade', input, env).outputs.Grade), '"B"');
});

test('a table that cannot be read decides nothing and says why', async () => {
  const unreadable = async (...args) => {
    const { value, trace } = await grade(...args);
    assert.equal(value, 'null');
    assert.deepEqual(trace.matchedRules, []);
    return trace.errors.join();
  };
  assert.match(await unreadable('BEST', undefined, RULES, 95), /unknown hit policy BEST/);
  assert.match(await unreadable('COLLECT', 'AVG', RULES, 95), /unknown aggregation AVG/);
  const typo = [['>= ', '"A"'], RULES[2]];
  assert.match(await unreadable('FIRST', undefined, typo, 95), /rule r1, input 1: feel\./);
});

test('a cell that cannot be read does not match an empty input', async () => {
  const compiled = await compile(model(table('FIRST', undefined, [['>= ', '"A"']])));
  const r = dmn.evaluateDecision(compiled, 'Grade', context([['Score', null]]), env);
  assert.equal(r.outputs.Grade, null);
  assert.notDeepEqual(r.decisions.find((d) => d.id === 'Grade').errors, []);
});

test('allowed values that cannot be read stop the table', async () => {
  const xml = model(table('FIRST', undefined, RULES).replace('<text>"A","B","C"</text>', '<text>"A",</text>'));
  const r = dmn.evaluateDecision(await compile(xml), 'Grade', context([['Score', parseNumber('95')]]), env);
  assert.equal(r.outputs.Grade, null);
  assert.match(r.decisions[0].errors.join(), /values of output 1: feel\./);
});

test('unreadable names every expression a deployment should refuse', async () => {
  assert.deepEqual(unreadable(await compile(model(table('FIRST', undefined, RULES)))), []);
  const literalDecision = '<decision id="d_text" name="Text"><variable name="Text"/><literalExpression><text>1 +</text></literalExpression></decision>';
  const found = unreadable(await compile(model(table('BEST', undefined, RULES) + literalDecision)));
  assert.deepEqual(
    found.map((d) => [d.code, d.element]),
    [
      ['dmn.unreadable', 'd_grade'],
      ['dmn.unreadable', 'd_text'],
    ],
  );
  assert.equal(found[0].message, 'decision Grade: decision table: unknown hit policy BEST');
  assert.match(found[1].message, /^decision Text: feel\./);
});

test('FIRST records later matches without validating their unused outputs', async () => {
  const { value, trace } = await grade('FIRST', undefined, [RULES[0], ['-', '"D"']], 95);
  assert.equal(value, '"A"');
  assert.deepEqual(trace.errors, []);
  assert.deepEqual(trace.matchedRules, ['r1', 'r2']);
});

test('decision names still take precedence for name lookups', async () => {
  const compiled = await compile(
    model(`<decision id="discount" name="Standard"><literalExpression><text>10</text></literalExpression></decision>
    <decision id="special" name="discount"><literalExpression><text>90</text></literalExpression></decision>`),
  );
  assert.equal(literal(dmn.evaluateDecision(compiled, 'discount', context([]), env).outputs.discount), '90');
});

test('a namespace fragment survives named type resolution and constraint checks', async () => {
  const xml = model(`<itemDefinition name="Money"><typeRef>number</typeRef><allowedValues><text>&gt; 0</text></allowedValues></itemDefinition>
    <decision id="d" name="D"><variable name="D" typeRef="Money"/><literalExpression><text>42</text></literalExpression></decision>`).replace(NS, `${NS}#finance`);
  const result = dmn.evaluateDecision(await compile(xml), 'D', context([]), env);
  assert.equal(literal(result.outputs.D), '42');
  assert.deepEqual(result.decisions[0].errors, []);
  const invalid = dmn.evaluateDecision(await compile(xml.replace('42', '-1')), 'D', context([]), env);
  assert.match(invalid.decisions[0].errors.join(), /does not conform to Money/);
});

test('a dotted item name and a component path are independent in either declaration order', async () => {
  const customer = '<itemDefinition name="Customer"><itemComponent name="code"><typeRef>string</typeRef></itemComponent></itemDefinition>';
  const code = '<itemDefinition name="Customer.code"><typeRef>number</typeRef></itemDefinition>';
  for (const items of [customer + code, code + customer]) {
    const compiled = await compile(
      model(`${items}
      <decision id="d" name="D"><variable name="D" typeRef="Customer"/><literalExpression><text>{code: "A12"}</text></literalExpression></decision>
      <decision id="n" name="N"><variable name="N" typeRef="Customer.code"/><literalExpression><text>42</text></literalExpression></decision>`),
    );
    const result = dmn.evaluateDecision(compiled, 'D', context([]), env);
    assert.deepEqual(result.decisions[0].errors, []);
    assert.equal(result.outputs.D.entries.get('code'), 'A12');
    assert.equal(literal(dmn.evaluateDecision(compiled, 'N', context([]), env).outputs.N), '42');
  }
});
