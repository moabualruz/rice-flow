// declared-imports.mjs: every package that the shipped code or types of a package import must be in its manifest. npm hoists a
// missing one next to it and hides the fault; a strict install (pnpm) does not.
import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';

const builtin = new Set(builtinModules);
const packageOf = (specifier) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/** The packages that `dir` imports and does not declare, sorted. */
export function undeclaredImports(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const declared = new Set([manifest.name, ...Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })]);
  const missing = new Set();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(js|mjs|d\.ts)$/.test(entry.name) || entry.parentPath.slice(dir.length).includes('node_modules')) continue;
    for (const { fileName } of ts.preProcessFile(readFileSync(join(entry.parentPath, entry.name), 'utf8'), true, true).importedFiles) {
      if (/^(\.|\/|#|node:)/.test(fileName) || builtin.has(packageOf(fileName))) continue;
      if (!declared.has(packageOf(fileName))) missing.add(packageOf(fileName));
    }
  }
  return [...missing].sort();
}
