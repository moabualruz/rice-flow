// The fork stays mergeable with upstream: upstream.json pins both projects, every pinned file exists in the fork with
// its license, and the sync tool performs a three-way merge (exercised on a scratch fork with two local git repos
// standing in for upstream releases, so no network is needed).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pins = JSON.parse(readFileSync(join(root, 'upstream.json'), 'utf8'));

test('both upstreams are pinned to a commit, with every pinned file and the license present', () => {
  assert.deepEqual(Object.keys(pins).sort(), ['feelin', 'lezer-feel']);
  for (const pin of Object.values(pins)) {
    assert.match(pin.commit, /^[0-9a-f]{40}$/);
    assert.equal(pin.license, 'MIT');
    assert.match(readFileSync(join(root, pin.into, 'LICENSE'), 'utf8'), /MIT License/);
    for (const file of pin.files) assert.ok(existsSync(join(root, pin.into, file)), `${pin.into}/${file}`);
  }
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function release(dir, files) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'src', name), text);
  writeFileSync(join(dir, 'LICENSE'), 'MIT License\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'release');
  return git(dir, 'rev-parse', 'HEAD');
}

test('sync merges an upstream change into a modified fork file and re-pins', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'feel-upstream-'));
  try {
    const pkg = join(scratch, 'pkg');
    mkdirSync(join(pkg, 'tools'), { recursive: true });
    cpSync(join(root, 'tools/upstream.mjs'), join(pkg, 'tools/upstream.mjs'));
    const v1 = join(scratch, 'v1');
    const v2 = join(scratch, 'v2');
    for (const dir of [v1, v2]) {
      mkdirSync(dir);
      git(dir, 'init', '-q');
    }
    const base = 'line one\nline two\nline three\nline four\nline five\n';
    const oldCommit = release(v1, { 'a.ts': base });
    release(v2, { 'a.ts': base });
    const newCommit = release(v2, { 'a.ts': base.replace('line five', 'line five upstream') });
    writeFileSync(join(pkg, 'upstream.json'), JSON.stringify({ lib: { commit: oldCommit, tag: 'v1', license: 'MIT', from: 'src', into: 'src/lib', files: ['a.ts'] } }));
    execFileSync(process.execPath, ['tools/upstream.mjs', 'import', 'lib', v1], { cwd: pkg });
    const forked = join(pkg, 'src/lib/a.ts');
    writeFileSync(forked, readFileSync(forked, 'utf8').replace('line one', 'line one fork'));
    // v1 must be at the pinned commit; v2 is a clone history ahead of it.
    git(v2, 'checkout', '-q', newCommit);
    execFileSync(process.execPath, ['tools/upstream.mjs', 'sync', 'lib', v1, v2], { cwd: pkg });
    assert.equal(readFileSync(forked, 'utf8'), 'line one fork\nline two\nline three\nline four\nline five upstream\n');
    assert.equal(JSON.parse(readFileSync(join(pkg, 'upstream.json'), 'utf8')).lib.commit, newCommit);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
