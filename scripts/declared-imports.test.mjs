import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { undeclaredImports } from './declared-imports.mjs';

test('an import that the manifest does not name is found in code and in types', () => {
  const dir = mkdtempSync(join(tmpdir(), 'declared-imports-'));
  try {
    mkdirSync(join(dir, 'dist/node_modules'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@x/self', dependencies: { '@x/listed': '1.0.0' }, peerDependencies: { peer: '1.0.0' } }));
    writeFileSync(
      join(dir, 'dist/index.js'),
      "import '@x/listed/sub';\nimport 'peer';\nimport '@x/self/other';\nimport 'node:fs';\nimport 'path';\nimport './local.js';\nexport { a } from '@x/code/deep';\nawait import('lazy');\n// import 'comment';\n",
    );
    writeFileSync(join(dir, 'dist/index.d.ts'), "export declare const a: import('types-only').A;\nexport type { B } from '@x/types';\n");
    writeFileSync(join(dir, 'dist/node_modules/index.js'), "import 'bundled';\n");
    assert.deepEqual(undeclaredImports(dir), ['@x/code', '@x/types', 'lazy', 'types-only']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
