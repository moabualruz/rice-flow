// Corpus integrity: every case loads, names a registered clause and an allowed license with provenance, its models parse
// as BPMN 2.0 with no warnings, every element it names exists in its models, every required clause has a case, and every
// vendored upstream file still matches its recorded digest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BpmnModdle } from 'bpmn-moddle';
import { CORPUS_DIR, coverage, leaves, loadCorpus, referencedElements } from '../src/index.ts';

const FEEL = 'https://www.omg.org/spec/DMN/20191111/FEEL/';
const corpus = loadCorpus();
const moddle = new BpmnModdle();

async function parse(path) {
  const { rootElement, warnings } = await moddle.fromXML(readFileSync(path, 'utf8'));
  return { definitions: rootElement, warnings };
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
      const { definitions, warnings } = await parse(path);
      if (warnings.length) problems.push(`${testCase.id}: ${path}: ${warnings.map((warning) => warning.message).join('; ')}`);
      if (definitions.expressionLanguage !== FEEL) problems.push(`${testCase.id}: ${path}: expressionLanguage must be FEEL`);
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
