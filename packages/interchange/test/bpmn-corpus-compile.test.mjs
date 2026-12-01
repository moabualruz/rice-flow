// U05 acceptance on the owned execution corpus (rice-flow-bpmn-corpus, U09): every corpus model reads without warnings
// and every process compiles to a valid IR, with equal hashes from two separate parses. The corpus declares FEEL as its
// expressionLanguage, so no producer default is involved.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileBpmn } from '@moabualruz/rice-flow-bpmn';
import { standInFeel } from '../../bpmn/test/support/feelin-compiler.mjs';
import { parseBpmn } from '../src/bpmn/index.ts';

// Only the cases the corpus runner executes; corpus/upstream keeps third-party originals byte for byte. Cases with
// `format: camunda8` are Camunda 8 models (zeebe extensions, `=` FEEL) that rice-flow-camunda ingests first, so they are
// not plain-BPMN compiler input here.
const corpus = fileURLToPath(new URL('../../bpmn-corpus/corpus/cases', import.meta.url));
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : name.endsWith('.case.json') ? [join(dir, name)] : []));
const camunda8 = new Set(
  walk(corpus)
    .map((file) => ({ file, testCase: JSON.parse(readFileSync(file, 'utf8')) }))
    .filter(({ testCase }) => testCase.format === 'camunda8')
    .map(({ file, testCase }) => join(dirname(file), testCase.bpmn)),
);
const models = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? models(join(dir, name)) : name.endsWith('.bpmn') ? [join(dir, name)] : []));
const files = models(corpus)
  .filter((file) => !camunda8.has(file))
  .sort();

test('the execution corpus is present', () => {
  assert.ok(files.length >= 60, `found ${files.length} corpus models`);
});

for (const file of files) {
  test(`compiles ${relative(corpus, file)}`, async () => {
    const bytes = readFileSync(file);
    const first = await parseBpmn(bytes);
    const second = await parseBpmn(bytes);
    assert.deepEqual(first.warnings, []);
    const results = compileBpmn(first.definitions, { feel: standInFeel, resourceSha256: first.resourceSha256 });
    const again = compileBpmn(second.definitions, { feel: standInFeel, resourceSha256: second.resourceSha256 });
    assert.ok(results.length > 0);
    for (const [index, result] of results.entries()) {
      assert.deepEqual(result.diagnostics, [], result.bpmnProcessId);
      assert.equal(result.ir.sha256, again[index].ir.sha256);
    }
  });
}
