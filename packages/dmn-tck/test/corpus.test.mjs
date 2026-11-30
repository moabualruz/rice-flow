import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildProvenance, CORPUS_DIR, GATED_LEVELS, keyString, loadCorpus, PINNED_COMMIT, RECORDED_CORPUS, verifyCorpus } from '../src/index.ts';

test('the vendored corpus matches its provenance and the recorded content pin', () => {
  const pin = verifyCorpus();
  assert.deepEqual(pin, RECORDED_CORPUS);
  assert.equal(pin.commit, PINNED_COMMIT);
});

test('the corpus enumerates the recorded denominators and unique test case keys', () => {
  const corpus = loadCorpus();
  const gated = corpus.testCases.filter((t) => GATED_LEVELS.includes(t.level));
  assert.equal(gated.length, 3437);
  assert.equal(corpus.testCases.length, 3479);
  assert.equal(new Set(corpus.testCases.map((t) => keyString(t.key))).size, corpus.testCases.length);
  for (const testCase of corpus.testCases) {
    assert.ok(testCase.results.length > 0, keyString(testCase.key));
    assert.ok(['decision', 'bkm', 'decisionService'].includes(testCase.type));
  }
});

function mutatedCopy(t, mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'rice-flow-dmn-tck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(CORPUS_DIR, dir, { recursive: true });
  mutate(dir);
  return () => verifyCorpus(dir);
}

test('a missing, altered, extended or unprovenanced corpus is refused, never skipped', (t) => {
  const model = 'TestCases/compliance-level-2/0001-input-data-string/0001-input-data-string.dmn';
  const cases = {
    missing: (dir) => unlinkSync(join(dir, model)),
    altered: (dir) => appendFileSync(join(dir, model), ' '),
    extended: (dir) => writeFileSync(join(dir, 'TestCases/compliance-level-2/extra-test-01.xml'), '<x/>'),
    'no provenance': (dir) => unlinkSync(join(dir, 'PROVENANCE.json')),
    // A provenance rewritten to match an altered file still differs from the content pin recorded in source.
    'rewritten provenance': (dir) => {
      appendFileSync(join(dir, model), ' ');
      const old = JSON.parse(readFileSync(join(dir, 'PROVENANCE.json'), 'utf8'));
      writeFileSync(join(dir, 'PROVENANCE.json'), JSON.stringify(buildProvenance(dir, old.commitDateAndSubject)));
    },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const verify = mutatedCopy(t, mutate);
    t.diagnostic(name);
    assert.throws(verify, /DMN TCK corpus|provenance missing/, name);
  }
  assert.throws(() => verifyCorpus(join(tmpdir(), 'rice-flow-dmn-tck-absent')), /provenance missing/);
});
