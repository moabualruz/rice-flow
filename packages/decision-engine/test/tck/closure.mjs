// Runtime import closure of decision-engine entry points, observed (not inferred): a child process
// registers synchronous module resolve hooks, imports the entries and reports every resolved module.
// Each third-party file is bound to its lockfile resolved/integrity and an installed sha256.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const TRACE = `
import { registerHooks } from 'node:module';
const seen = new Set();
registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.add(r.url); return r; } });
for (const entry of JSON.parse(process.env.CLOSURE_ENTRIES)) await import(entry);
process.stdout.write(JSON.stringify([...seen]));
`;

function packageOf(file) {
  const parts = relative(ROOT, file).split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return { name: null, lockKey: null };
  const name = parts[at + 1].startsWith('@') ? `${parts[at + 1]}/${parts[at + 2]}` : parts[at + 1];
  return { name, lockKey: `${parts.slice(0, at + 1).join('/')}/${name}` };
}

/** Observed runtime closure for entry files (paths relative to the repository root). */
export function runtimeClosure(entries) {
  const urls = entries.map((entry) => pathToFileURL(join(ROOT, entry)).href);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', TRACE], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CLOSURE_ENTRIES: JSON.stringify(urls) } });
  if (child.status !== 0) throw new Error(`closure trace failed: ${child.stderr.slice(0, 400)}`);
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')).packages;
  const files = JSON.parse(child.stdout)
    .filter((url) => url.startsWith('file:'))
    .map((url) => fileURLToPath(url))
    .sort();
  const packages = new Map();
  const workspace = [];
  for (const file of files) {
    const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
    const { name, lockKey } = packageOf(file);
    if (name === null) {
      workspace.push({ file: relative(ROOT, file), sha256 });
      continue;
    }
    if (!packages.has(lockKey)) {
      const entry = lock[lockKey] ?? {};
      let dir = dirname(file);
      while (!existsSync(join(dir, 'package.json')) || JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name !== name) dir = dirname(dir);
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const license = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license'].map((f) => join(dir, f)).find(existsSync);
      packages.set(lockKey, {
        name,
        installed: manifest.version,
        locked: entry.version ?? null,
        resolved: entry.resolved ?? null,
        integrity: entry.integrity ?? null,
        declaredLicense: manifest.license ?? null,
        lockDev: entry.dev === true,
        licenseFileSha256: license ? createHash('sha256').update(readFileSync(license)).digest('hex') : null,
        files: [],
      });
    }
    packages.get(lockKey).files.push({ file: relative(ROOT, file), sha256 });
  }
  return { entries, packages: [...packages.values()], workspace };
}
