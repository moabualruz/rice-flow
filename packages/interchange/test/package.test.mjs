// The built package, resolved by name through its exports (what consumers load), not the TypeScript sources.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { CORPUS_DIR } from '@moabualruz/rice-flow-dmn-tck';

const require = createRequire(import.meta.url);

test('the built package reads and writes a DMN model', async () => {
  const { parseDmn, writeDmn } = await import('@moabualruz/rice-flow-interchange');
  const xml = readFileSync(join(CORPUS_DIR, 'TestCases/compliance-level-3/1150-boxed-conditional/1150-boxed-conditional.dmn'), 'utf8');
  const { definitions, warnings } = await parseDmn(xml);
  assert.deepEqual(warnings, []);
  const again = await parseDmn(await writeDmn(definitions));
  assert.equal(again.definitions.name, definitions.name);
});

test('the type and version entries load no runtime dependency', async () => {
  for (const entry of ['@moabualruz/rice-flow-interchange/dmn/types', '@moabualruz/rice-flow-interchange/dmn/versions']) {
    const file = require.resolve(entry);
    const source = readFileSync(file, 'utf8');
    const imports = [...source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    assert.ok(
      imports.every((specifier) => specifier.startsWith('./')),
      `${entry} imports ${imports.join(', ')}`,
    );
    for (const specifier of imports)
      assert.match(readFileSync(join(file, '..', specifier), 'utf8'), /^(?!.*from ['"](moddle|moddle-xml|dmn-moddle)['"])/s, `${entry} reaches moddle through ${specifier}`);
    await import(entry);
  }
});
