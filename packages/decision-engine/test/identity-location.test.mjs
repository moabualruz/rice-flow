// The evaluator identity digest must not depend on where the checkout or image lives: a host checkout
// (/Users/me/checkout) and a container image (/app) hash identical files to the identical digest, while
// any byte change still changes it. The layouts below are copies of the built engine and contracts
// packages in a workspace layout (npm workspace links under node_modules), plus a symlinked root.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluatorIdentity, implementationFiles } from '../dist/index.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const scratch = mkdtempSync(join(tmpdir(), 'rice-flow-evaluator-location-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A workspace layout like an image build: copied packages, npm workspace links and shared third-party modules. */
function workspaceLayout(root) {
  for (const name of ['decision-engine', 'model']) {
    const target = join(root, 'packages', name);
    mkdirSync(target, { recursive: true });
    cpSync(join(repo, 'packages', name, 'package.json'), join(target, 'package.json'));
    for (const dir of ['dist', 'generated']) if (existsSync(join(repo, 'packages', name, dir))) cpSync(join(repo, 'packages', name, dir), join(target, dir), { recursive: true });
  }
  mkdirSync(join(root, 'node_modules', '@moabualruz'), { recursive: true });
  for (const name of ['decision-engine', 'model']) symlinkSync(join('..', '..', 'packages', name), join(root, 'node_modules', '@moabualruz', `rice-flow-${name}`));
  for (const entry of readdirSync(join(repo, 'node_modules'))) {
    if (entry === '@moabualruz' || entry.startsWith('.')) continue;
    symlinkSync(join(repo, 'node_modules', entry), join(root, 'node_modules', entry));
  }
  return root;
}
const probe = join(scratch, 'probe.mjs');
writeFileSync(
  probe,
  "const m = await import(process.argv[2]);\nconsole.log(JSON.stringify({ digest: m.evaluatorIdentity('owned').implementationDigest, files: m.implementationFiles('owned').length }));\n",
);
const digestAt = (root) =>
  JSON.parse(execFileSync(process.execPath, [probe, pathToFileURL(join(root, 'packages', 'decision-engine', 'dist', 'index.js')).href], { encoding: 'utf8' }));

test('the owned evaluator identity digest is identical for a host-style root, an /app-style root, a nested packages directory and a symlinked root', () => {
  const host = workspaceLayout(join(scratch, 'Users', 'someone', 'workspace', 'checkout'));
  const app = workspaceLayout(join(scratch, 'app'));
  const nested = workspaceLayout(join(scratch, 'packages', 'nested', 'checkout'));
  const linked = join(scratch, 'linked');
  symlinkSync(host, linked);
  const here = evaluatorIdentity('owned').implementationDigest;
  const results = [host, app, nested, linked].map((root) => digestAt(root));
  for (const result of results) {
    assert.equal(result.files, implementationFiles('owned').length);
    assert.equal(result.digest, here);
  }
  assert.match(here, /^[0-9a-f]{64}$/);
});

test('the digest binds each implementation file by its repository-relative label and bytes (independent recomputation)', () => {
  const hash = createHash('sha256');
  for (const file of implementationFiles('owned')) {
    const label = relative(realpathSync(repo), realpathSync(file)).split('\\').join('/');
    assert.match(label, /^packages\/(decision-engine|model)\/(dist|generated)\//);
    hash.update(`${label}\0`);
    hash.update(readFileSync(file));
  }
  assert.equal(evaluatorIdentity('owned').implementationDigest, hash.digest('hex'));
});

test('a changed implementation byte changes the digest in any layout', () => {
  const app = workspaceLayout(join(scratch, 'tampered', 'app'));
  const before = digestAt(app).digest;
  const file = join(app, 'packages', 'decision-engine', 'dist', 'evaluate.js');
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n// tampered\n`);
  assert.notEqual(digestAt(app).digest, before);
});

test('resource and result-admission boundaries are part of the immutable implementation identity', () => {
  for (const name of ['boundary/pool.js', 'evaluator.js', 'release.js', 'canonical.js']) {
    const app = workspaceLayout(join(scratch, 'admission', name.replaceAll('/', '-')));
    const before = digestAt(app).digest;
    const file = join(app, 'packages', 'decision-engine', 'dist', name);
    const source = readFileSync(file, 'utf8');
    const changed =
      name === 'boundary/pool.js'
        ? source.replace('DEFAULT_SAFETY_MARGIN_MS = 3000', 'DEFAULT_SAFETY_MARGIN_MS = 3001')
        : `${source}\n// changed result-admission implementation\n`;
    assert.notEqual(changed, source, 'The resource mutation must change the actual safety deadline');
    writeFileSync(file, changed);
    assert.notEqual(digestAt(app).digest, before, `${name} must invalidate prior acceptance`);
  }
});
