// Corpus integrity: every case loads, names a registered clause and an allowed license with provenance, its models parse
// as BPMN 2.0 with no warnings, every element it names exists in its models, every required clause has a case, and every
// vendored upstream file still matches its recorded digest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BpmnModdle } from 'bpmn-moddle';
import { createModdle } from '../../camunda/src/index.ts';
import { COMMAND_TYPES, CORPUS_DIR, coverage, INPUT_TYPES, leaves, loadCorpus, referencedElements, TRANSITIONS } from '../src/index.ts';

const FEEL = 'https://www.omg.org/spec/DMN/20191111/FEEL/';
const corpus = loadCorpus();
const moddle = new BpmnModdle();

// Problems moddle reports, plus what it accepts silently: attributes outside the BPMN metamodel (kept in $attrs) and a
// missing FEEL expression language.
// Camunda 8 cases are read with the zeebe descriptor and use Camunda's `=` FEEL, so they declare no expression language.
async function modelProblems(xml, format = 'bpmn') {
  const { rootElement: definitions, warnings } = await (format === 'camunda8' ? createModdle('camunda8') : moddle).fromXML(xml);
  const problems = warnings.map((warning) => warning.message);
  if (format !== 'camunda8' && definitions.expressionLanguage !== FEEL) problems.push('expressionLanguage must be FEEL');
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) return node.forEach(visit);
    for (const name of Object.keys(node.$attrs ?? {})) if (!name.startsWith('xmlns') && name !== 'xsi:type') problems.push(`unknown attribute ${name} on ${node.id ?? node.$type}`);
    for (const [key, value] of Object.entries(node)) if (key !== '$parent' && key !== '$attrs') visit(value);
  };
  visit(definitions);
  return { definitions, problems };
}

function collectIds(node, ids = new Set()) {
  if (!node || typeof node !== 'object') return ids;
  if (Array.isArray(node)) {
    for (const item of node) collectIds(item, ids);
    return ids;
  }
  if (typeof node.$type === 'string' && typeof node.id === 'string') ids.add(node.id);
  for (const key of ['rootElements', 'flowElements', 'participants', 'laneSets', 'lanes', 'artifacts']) collectIds(node[key], ids);
  return ids;
}

test('the corpus loads and every case is valid', () => {
  assert.ok(corpus.cases.length > 0);
});

test('every required clause has at least one case', () => {
  const missing = coverage(corpus)
    .filter(({ clause, cases }) => clause.status === 'required' && cases === 0)
    .map(({ clause }) => `${clause.id} ${clause.title}`);
  assert.deepEqual(missing, []);
});

test('every model parses without warnings, declares FEEL and contains every element its case names', async () => {
  const problems = [];
  for (const testCase of corpus.cases) {
    const ids = new Set();
    for (const path of [testCase.bpmnPath, ...testCase.calledBpmnPaths]) {
      const { definitions, problems: found } = await modelProblems(readFileSync(path, 'utf8'), testCase.format);
      for (const problem of found) problems.push(`${testCase.id}: ${path}: ${problem}`);
      collectIds(definitions, ids);
    }
    for (const id of referencedElements(testCase)) if (!ids.has(id)) problems.push(`${testCase.id}: element ${id} is not in its models`);
  }
  assert.deepEqual(problems, []);
});

test('every vendored upstream file matches its recorded digest and license text', () => {
  const problems = [];
  for (const [key, source] of Object.entries(corpus.provenance.sources)) {
    assert.ok(existsSync(join(CORPUS_DIR, source.licenseFile)), `${key} license text`);
    for (const [path, { sha256 }] of Object.entries(source.files)) {
      const file = join(CORPUS_DIR, 'upstream', key, path);
      if (!existsSync(file)) problems.push(`${key}: ${path} is not vendored`);
      else if (createHash('sha256').update(readFileSync(file)).digest('hex') !== sha256) problems.push(`${key}: ${path} digest drift`);
    }
  }
  assert.deepEqual(problems, []);
});

test('every instance label follows the activity lifecycle', () => {
  // Per (element, label): activated exactly once and first; at most one of completed or terminated; errorThrown and
  // escalated only while active; compensated only after completed.
  const problems = [];
  for (const testCase of corpus.cases) {
    const history = new Map();
    for (const entry of leaves(testCase.expected)) {
      if (!('transition' in entry)) continue;
      const key = `${entry.element}#${entry.instance}`;
      const seen = history.get(key) ?? [];
      const ended = seen.includes('completed') || seen.includes('terminated');
      const bad =
        (entry.transition === 'activated' && seen.length > 0) ||
        (entry.transition !== 'activated' && seen[0] !== 'activated') ||
        ((entry.transition === 'completed' || entry.transition === 'terminated') && ended) ||
        ((entry.transition === 'errorThrown' || entry.transition === 'escalated') && ended) ||
        (entry.transition === 'compensated' && (!seen.includes('completed') || seen.includes('compensated')));
      if (bad) problems.push(`${testCase.id}: ${key} ${entry.transition} after [${seen.join(', ')}]`);
      history.set(key, [...seen, entry.transition]);
    }
  }
  assert.deepEqual(problems, []);
});

test('case ids are unique and every adapted case names its upstream file', () => {
  const ids = corpus.cases.map((testCase) => testCase.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const testCase of corpus.cases.filter((item) => item.source.origin !== 'owned')) {
    assert.ok(corpus.provenance.sources[testCase.source.origin].files[testCase.source.path], testCase.id);
  }
});

test('the model check catches broken references, unknown attributes and a missing FEEL declaration', async () => {
  const xml = readFileSync(corpus.cases.find((testCase) => testCase.id === '13.4.1/fork-join').bpmnPath, 'utf8');
  assert.deepEqual((await modelProblems(xml)).problems, []);
  assert.match((await modelProblems(xml.replace('targetRef="join" />', 'targetRef="joinTypo" />'))).problems.join('\n'), /unresolved reference/);
  assert.match((await modelProblems(xml.replace('<serviceTask id="a" />', '<serviceTask id="a" cancelActivty="true" />'))).problems.join('\n'), /unknown attribute cancelActivty/);
  assert.match((await modelProblems(xml.replace(/ expressionLanguage="[^"]+"/, ''))).problems.join('\n'), /expressionLanguage must be FEEL/);
});

// Plain BPMN 2.0 has no standard way to bind a business rule task to a DMN decision, so decision evaluation is covered
// once Camunda 8 cases (zeebe:calledDecision, U13) join. The list may only shrink: a covered item must leave it.
const PENDING_SURFACE = new Set(['input:decisionEvaluated', 'command:evaluateDecision']);

test('every input type, command type and transition of the contract occurs in some case', () => {
  const used = new Set();
  for (const testCase of corpus.cases) {
    for (const input of testCase.inputs) used.add(`input:${input.type}`);
    for (const entry of leaves(testCase.expected)) used.add('transition' in entry ? `transition:${entry.transition}` : `command:${entry.command}`);
  }
  const all = [...INPUT_TYPES.map((type) => `input:${type}`), ...COMMAND_TYPES.map((type) => `command:${type}`), ...TRANSITIONS.map((type) => `transition:${type}`)];
  assert.deepEqual(
    all.filter((item) => !used.has(item) && !PENDING_SURFACE.has(item)),
    [],
  );
  assert.deepEqual(
    [...PENDING_SURFACE].filter((item) => used.has(item)),
    [],
    'covered items must leave PENDING_SURFACE',
  );
});
