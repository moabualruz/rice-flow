import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CORPUS_DIR, keyString, loadCorpus, outcomesFromRows, parseResultsCsv, score } from '../src/index.ts';
import { publishedResults, publishedScoreboard } from './helpers.mjs';

const corpus = loadCorpus();

test('scoring each published vendor result file reproduces its published pass count', (t) => {
  const board = publishedScoreboard(CORPUS_DIR);
  let reproduced = 0;
  for (const result of publishedResults(CORPUS_DIR)) {
    const published = board.get(`${result.product}@${result.version}`);
    const scored = score(corpus, outcomesFromRows(parseResultsCsv(result.csv)));
    t.diagnostic(`${result.product} ${result.version}: ${scored.gated.passed} passed, published ${published?.succeeded ?? 'not on the scoreboard'}`);
    if (published === undefined) continue;
    assert.equal(scored.gated.passed, published.succeeded, `${result.product} ${result.version}`);
    reproduced++;
  }
  // Trisotech, jDMN, Drools, openwerk, DecisionToolkit, QuantumDMN, DMN-Scala, Camunda and the three empty submissions.
  assert.equal(reproduced, 11);
});

test('the corpus denominator exceeds the published one only by the import tests added after the scoreboard', () => {
  const board = publishedScoreboard(CORPUS_DIR);
  const totals = new Set([...board.values()].map((entry) => entry.total));
  assert.deepEqual([...totals], [3407]);
  const trisotech = publishedResults(CORPUS_DIR).find((r) => r.vendor === 'Trisotech');
  const scored = score(corpus, outcomesFromRows(parseResultsCsv(trisotech.csv)));
  const notPublished = scored.outcomes.filter((o) => o.level !== 'non-compliant' && o.status === 'skipped');
  assert.equal(scored.gated.total - notPublished.length, 3407);
  assert.deepEqual([...new Set(notPublished.map((o) => o.key.folder))], ['compliance-level-3/1159-prefix-imports', 'compliance-level-3/1162-import-same-name']);
});

test('score refuses conflicting outcomes for one case', () => {
  const key = corpus.testCases.find((c) => c.results.length > 1).key;
  const rows = ['ERROR', 'SUCCESS'].map((result) => ({ key, result, message: '' }));
  const outcomes = outcomesFromRows(rows);
  assert.throws(
    () => score(corpus, outcomes),
    (error) => error.message.includes(keyString(key)),
  );
  assert.throws(() => score(corpus, outcomes.toReversed()), /conflicting/);
  assert.deepEqual(score(corpus, [outcomes[1], outcomes[1]]), score(corpus, [outcomes[1]]));
});

test('results CSV skips one leading byte order mark', () => {
  const csv = '"a,b","file","1","SUCCESS","\uFEFFnote"';
  assert.deepEqual(parseResultsCsv(`\uFEFF${csv}`), parseResultsCsv(csv));
  assert.throws(() => parseResultsCsv(`\uFEFF\uFEFF${csv}`), /malformed/);
});
