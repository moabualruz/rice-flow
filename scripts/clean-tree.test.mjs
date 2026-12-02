import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirtyPaths, parsePorcelain } from './clean-tree.mjs';

const script = fileURLToPath(new URL('./clean-tree.mjs', import.meta.url));
// The test repositories must not inherit the caller's repository (a hook runs with GIT_DIR and friends set).
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
};

function repository() {
  const dir = mkdtempSync(join(tmpdir(), 'clean-tree-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.test');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, '.gitignore'), 'ignored/\n*.log\n');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const run = (cwd) => spawnSync(process.execPath, [script, '--cwd', cwd], { env, encoding: 'utf8' });
const paths = (dir) => dirtyPaths(dir).map(({ status, path }) => `${status} ${path}`);

test('a clean tree passes, also with ignored untracked files', () => {
  const dir = repository();
  try {
    mkdirSync(join(dir, 'ignored'));
    writeFileSync(join(dir, 'ignored', 'x.txt'), 'x\n');
    writeFileSync(join(dir, 'build.log'), 'log\n');
    assert.deepEqual(paths(dir), []);
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unstaged, staged, deleted and untracked changes are refused with each path listed', () => {
  const dir = repository();
  try {
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    writeFileSync(join(dir, 'b.txt'), 'staged\n');
    git(dir, 'add', 'b.txt');
    writeFileSync(join(dir, 'new file.txt'), 'new\n');
    unlinkSync(join(dir, '.gitignore'));
    git(dir, 'rm', '-q', '--cached', '.gitignore');
    assert.deepEqual(paths(dir).sort(), [' M a.txt', 'D  .gitignore', 'M  b.txt', '?? new file.txt'].sort());
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /4 uncommitted change\(s\)/);
    assert.match(result.stderr, /a\.txt/);
    assert.match(result.stderr, /new file\.txt/);
    assert.match(result.stderr, /Commit, stash or remove them/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rename lists its new path once and skips the original path field', () => {
  assert.deepEqual(parsePorcelain('R  new.txt\0old.txt\0 M a.txt\0'), [
    { status: 'R ', path: 'new.txt' },
    { status: ' M', path: 'a.txt' },
  ]);
  assert.deepEqual(parsePorcelain(''), []);
});

test('outside a repository the check fails closed with exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clean-tree-norepo-'));
  try {
    const result = spawnSync(process.execPath, [script, '--cwd', dir], { env: { ...env, GIT_CEILING_DIRECTORIES: tmpdir() }, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /cannot check the working tree/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
