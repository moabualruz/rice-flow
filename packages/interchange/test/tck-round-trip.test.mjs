import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { CORPUS_DIR, verifyCorpus } from '@moabualruz/rice-flow-dmn-tck';
import { parseDmn, writeDmn } from '../src/index.ts';
import { canonical, firstDifference } from './canonical.mjs';

function dmnFiles(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? dmnFiles(path) : entry.endsWith('.dmn') ? [path] : [];
    });
}

const sortedDeclarations = (definitions) =>
  JSON.stringify({ ...definitions, namespaceDeclarations: [...definitions.namespaceDeclarations].sort((a, b) => a.prefix.localeCompare(b.prefix)) });

// Plan U03 acceptance: every TCK model (levels 2 and 3, non-compliant, imported models included) parses to
// DmnDefinitions without a single reader warning and writes back with no semantic difference. The written XML is compared
// with the original through an independent canonicalizer, and the model read back from it equals the first one.
test('every DMN TCK model parses without warnings and writes back with no semantic difference', async () => {
  verifyCorpus();
  const files = dmnFiles(join(CORPUS_DIR, 'TestCases'));
  assert.equal(files.length, 212);
  const failures = [];
  for (const file of files) {
    const name = relative(CORPUS_DIR, file);
    const xml = readFileSync(file, 'utf8');
    const { definitions, warnings } = await parseDmn(xml);
    if (warnings.length > 0) {
      failures.push(`${name}: ${warnings.map((w) => `${w.code} ${w.message}`).join('; ')}`);
      continue;
    }
    assert.equal(definitions.dmnVersion, '1.5', name);
    const written = await writeDmn(definitions);
    const difference = firstDifference(canonical(xml), canonical(written));
    if (difference !== undefined) {
      failures.push(`${name}: ${difference}`);
      continue;
    }
    const again = await parseDmn(written);
    if (again.warnings.length > 0 || sortedDeclarations(again.definitions) !== sortedDeclarations(definitions)) failures.push(`${name}: the model read back differs`);
  }
  assert.deepEqual(failures, []);
});
