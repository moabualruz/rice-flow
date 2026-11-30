import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { feelSliceEngine, isBuiltinType, isFeelSliceCase, loadCorpus, runCase } from '../src/index.ts';

test('the FEEL slice selects the recorded test cases', () => {
  const corpus = loadCorpus();
  const slice = corpus.testCases.filter(isFeelSliceCase);
  const byLevel = Object.fromEntries(['compliance-level-2', 'compliance-level-3', 'non-compliant'].map((l) => [l, slice.filter((t) => t.level === l).length]));
  assert.deepEqual(byLevel, { 'compliance-level-2': 58, 'compliance-level-3': 2309, 'non-compliant': 37 });
});

test('built-in type names include the generic forms', () => {
  for (const t of ['number', 'date and time', 'list<number>', 'context<a: string>', 'range<date>', 'function<number>->number', 'Any']) assert.ok(isBuiltinType(t), t);
  for (const t of ['tPerson', 'myimport.tPerson', 'xsd:string']) assert.ok(!isBuiltinType(t), t);
});

// A toy FEEL evaluator over TckActual values: names, `x + y`, `[x]`, `x[1]` and `x instance of number|string`.
const toy = {
  name: 'toy',
  version: '1',
  fromTck: (value) => (value.k === 'null' ? { k: 'null' } : { k: 'number', decimal: value.s }),
  toActual: (value) => value,
  evaluate(expression, scope) {
    const get = (name) => scope.get(name.trim()) ?? (/^\d+$/.test(name.trim()) ? { k: 'number', decimal: name.trim() } : { k: 'null' });
    const instance = /^(\w+) instance of (\w+)$/.exec(expression);
    if (instance) return { value: { k: 'boolean', b: get(instance[1]).k === (instance[2] === 'number' ? 'number' : instance[2]) } };
    if (/^\[(\w+)\]$/.test(expression)) return { value: { k: 'list', items: [get(expression.slice(1, -1))] } };
    if (/^\w+\[1\]$/.test(expression)) return { value: get(expression.slice(0, -3)).items[0] };
    if (expression.startsWith('wrap ')) return { value: { k: 'list', items: [get(expression.slice(5))] } };
    if (expression.includes('+')) {
      const parts = expression.split('+').map(get);
      if (parts.some((p) => p.k !== 'number')) return { value: { k: 'null' }, errors: ['non-numeric addition'] };
      return { value: { k: 'number', decimal: String(parts.reduce((sum, p) => sum + Number(p.decimal), 0)) } };
    }
    return { value: get(expression) };
  },
};

const model = `<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="m" name="m" namespace="urn:m">
  <inputData id="a" name="a"><variable name="a" typeRef="number"/></inputData>
  <decision id="d1" name="d1"><variable name="d1" typeRef="number"/>
    <informationRequirement><requiredInput href="#a"/></informationRequirement>
    <literalExpression><text>a + 1</text></literalExpression></decision>
  <decision id="d2" name="d2"><variable name="d2" typeRef="number"/>
    <informationRequirement><requiredDecision href="#d1"/></informationRequirement>
    <literalExpression><text>wrap d1</text></literalExpression></decision>
  <decision id="d3" name="d3"><variable name="d3" typeRef="string"/>
    <informationRequirement><requiredDecision href="#d1"/></informationRequirement>
    <literalExpression><text>d1</text></literalExpression></decision>
</definitions>`;

test('the slice engine evaluates the DRG, unwraps a singleton list and nulls a non-conforming result with an error', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rice-flow-feel-slice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'm.dmn'), model);
  const testCase = {
    key: { folder: 'x/y', testFile: 'm-test-01', id: '001' },
    level: 'compliance-level-3',
    type: 'decision',
    modelFile: 'm.dmn',
    directory: dir,
    inputs: [{ name: 'a', value: { k: 'value', t: 'decimal', s: '2' } }],
    results: [
      { name: 'd1', errorResult: false, expected: { k: 'value', t: 'decimal', s: '3' } },
      { name: 'd2', errorResult: false, expected: { k: 'value', t: 'decimal', s: '3' } },
      { name: 'd3', errorResult: true, expected: { k: 'null' } },
    ],
  };
  assert.equal(isFeelSliceCase(testCase), true);
  const engine = feelSliceEngine(toy);
  const loaded = engine.load({ folder: 'x/y', mainModel: { fileName: 'm.dmn', path: join(dir, 'm.dmn'), xml: model }, models: [] });
  const outcome = await runCase(engine, loaded, testCase);
  assert.equal(outcome.status, 'pass', outcome.message);
  const wrong = await runCase(engine, loaded, { ...testCase, results: [{ name: 'd1', errorResult: false, expected: { k: 'value', t: 'decimal', s: '4' } }] });
  assert.equal(wrong.status, 'fail');
});

test('a model outside the slice is refused at load', () => {
  const engine = feelSliceEngine(toy);
  const xml = model.replace('<literalExpression><text>a + 1</text></literalExpression>', '<context/>');
  assert.throws(() => engine.load({ folder: 'x', mainModel: { fileName: 'm.dmn', path: 'm.dmn', xml }, models: [] }), /outside the FEEL slice/);
});
