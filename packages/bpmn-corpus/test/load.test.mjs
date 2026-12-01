// Loader refusals: each structural, clause, license or provenance problem is reported, and the whole corpus is refused.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CorpusError, loadCorpus } from '../src/index.ts';

const good = {
  id: '13.2/ok',
  clause: '13.2',
  title: 'ok',
  bpmn: 'ok.bpmn',
  clock: '2026-01-01T00:00:00Z',
  inputs: [{ type: 'start' }],
  expected: [{ element: 'p', transition: 'activated', instance: 1 }],
  source: { origin: 'owned', license: 'Apache-2.0' },
};

function corpusWith(cases, provenance = { sources: {} }, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bpmn-corpus-'));
  writeFileSync(join(root, 'clauses.json'), JSON.stringify([{ id: '13.2', title: 'Process Instantiation and Termination', tags: ['core'], status: 'required' }]));
  writeFileSync(join(root, 'PROVENANCE.json'), JSON.stringify(provenance));
  mkdirSync(join(root, 'cases', '13.2'), { recursive: true });
  writeFileSync(join(root, 'cases', '13.2', 'ok.bpmn'), '<definitions/>');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  for (const testCase of cases) writeFileSync(join(root, 'cases', '13.2', `${testCase.id.split('/').pop()}.case.json`), JSON.stringify(testCase));
  return root;
}

function problemsOf(cases, provenance, files) {
  const root = corpusWith(cases, provenance, files);
  try {
    loadCorpus(root);
    return [];
  } catch (error) {
    assert.ok(error instanceof CorpusError);
    return error.problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a valid minimal corpus loads', () => {
  assert.deepEqual(problemsOf([good]), []);
});

test('each kind of problem is reported', () => {
  const cases = [
    { ...good, id: '99.9/unknown-clause', clause: '99.9' },
    { ...good, id: '13.2/gpl', source: { origin: 'owned', license: 'GPL-3.0' } },
    { ...good, id: '13.2/no-provenance', source: { origin: 'somewhere', license: 'MIT', path: 'a.bpmn', modified: 'x' } },
    { ...good, id: '13.2/no-model', bpmn: 'missing.bpmn' },
    { ...good, id: '13.2/bad-trace', expected: [{ element: 'p', transition: 'started', instance: 0 }] },
    { ...good, id: '13.2/bad-command', expected: [{ command: 'launch', match: {} }] },
    { ...good, id: '13.2/bad-input', inputs: [{ type: 'jobCompleted' }] },
    { ...good, id: '13.2/one-branch', expected: [{ unordered: [[{ element: 'p', transition: 'activated', instance: 1 }]] }] },
    { ...good, id: '13.2/bad-clock', clock: 'yesterday' },
    { ...good, id: '13.2/extra', extra: true },
    { ...good, id: '13.2/bad-option-value', options: { terminateEndEvent: 'abort' } },
    { ...good, id: '13.2/unknown-option', options: { haltOnError: 'yes' } },
  ];
  const problems = problemsOf(cases).join('\n');
  for (const expected of [
    /clause 99\.9 is not in clauses\.json/,
    /license GPL-3\.0 is not allowed/,
    /origin somewhere is not in PROVENANCE\.json/,
    /missing model file missing\.bpmn/,
    /unknown transition started/,
    /instance must be an integer >= 1/,
    /unknown command launch/,
    /the first input must be start/,
    /jobCompleted needs element/,
    /unordered needs at least two branches/,
    /clock must be ISO 8601 UTC/,
    /unknown fields extra/,
    /option terminateEndEvent must be one of complete, terminate/,
    /unknown option haltOnError/,
  ]) {
    assert.match(problems, expected);
  }
});

test('adapted cases must match a recorded upstream file, license and modification note', () => {
  const provenance = {
    sources: {
      upstream: {
        repository: 'https://github.com/example/engine',
        commit: 'a'.repeat(40),
        license: 'MIT',
        licenseFile: 'LICENSE-upstream',
        files: { 'test/a.bpmn': { sha256: 'b'.repeat(64) } },
      },
    },
  };
  const problems = problemsOf(
    [
      { ...good, id: '13.2/wrong-license', source: { origin: 'upstream', license: 'Apache-2.0', path: 'test/a.bpmn', modified: 'x' } },
      { ...good, id: '13.2/wrong-path', source: { origin: 'upstream', license: 'MIT', path: 'test/b.bpmn', modified: 'x' } },
      { ...good, id: '13.2/no-note', source: { origin: 'upstream', license: 'MIT', path: 'test/a.bpmn' } },
    ],
    provenance,
    { 'LICENSE-upstream': 'MIT' },
  ).join('\n');
  assert.match(problems, /differs from provenance MIT/);
  assert.match(problems, /path test\/b\.bpmn is not recorded/);
  assert.match(problems, /adapted cases describe their modification/);
});

test('a provenance source without its license text refuses the corpus', () => {
  const provenance = {
    sources: { upstream: { repository: 'https://github.com/example/engine', commit: 'a'.repeat(40), license: 'GPL-3.0', licenseFile: 'LICENSE-upstream', files: {} } },
  };
  const problems = problemsOf([good], provenance).join('\n');
  assert.match(problems, /license text LICENSE-upstream is missing/);
  assert.match(problems, /license GPL-3\.0 is not allowed/);
  assert.match(problems, /lists no files/);
});
