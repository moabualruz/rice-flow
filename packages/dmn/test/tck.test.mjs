// Gate G1 (plan U04 acceptance): every compliance level 2 and 3 test case of the pinned DMN TCK passes through the
// shared harness with the `expected` error flag (owner ruling, ADR 0001).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CORPUS_DIR, keyString, loadCorpus, runTck } from '@moabualruz/rice-flow-dmn-tck';
import { parseDmn } from '@moabualruz/rice-flow-interchange';
import { createDmnEvaluator } from '../dist/index.js';
import { createTckEngine } from './tck-engine.mjs';

test('G1: every compliance level 2 and 3 DMN TCK test case passes (error flag: expected)', { timeout: 1_200_000 }, async () => {
  const report = await runTck(createTckEngine(), loadCorpus(), { errorFlag: 'expected' });
  const failing = report.score.outcomes.filter((o) => o.level !== 'non-compliant' && o.status !== 'pass').map((o) => `${keyString(o.key)}: ${o.status} ${o.message ?? ''}`);
  assert.deepEqual(failing, []);
  assert.equal(report.score.gatePassed, true);
});

for (const column of ['input', 'output']) {
  test(`the multi-column FIRST table in 0108 requires one cell per ${column} column`, async () => {
    const name = '0108-first-hitpolicy';
    const xml = readFileSync(join(CORPUS_DIR, 'TestCases', 'compliance-level-2', name, `${name}.dmn`), 'utf8');
    const { definitions } = await parseDmn(xml);
    const rule = definitions.drgElements.find((e) => e.kind === 'decision').decisionLogic.rules[0];
    const entries = rule[`${column}Entries`];
    const cell = entries.pop();
    const dmn = createDmnEvaluator();
    for (const cells of [[], [cell, cell]]) {
      entries.push(...cells);
      const result = dmn.compile(definitions, []);
      assert.equal(result.kind, 'diagnostics');
      assert.equal(result.diagnostics[0].code, 'dmn.rule-arity');
      assert.equal(result.diagnostics[0].element, rule.id);
    }
  });
}
