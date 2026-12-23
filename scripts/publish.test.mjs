import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { guardError, normalRegistry, PACKAGES, publishOrder, publishTargetError } from './publish.mjs';

const hosted = 'https://registry.example.test/repository/npm-hosted/';
const script = fileURLToPath(new URL('./publish.mjs', import.meta.url));

test('only the private npm-hosted repository is a publish target', () => {
  assert.equal(publishTargetError(hosted), '');
  assert.equal(publishTargetError(hosted.slice(0, -1)), '');
  assert.match(publishTargetError(''), /unset/);
  assert.match(publishTargetError('ftp://registry.example.test/repository/npm-hosted/'), /http/);
  assert.match(publishTargetError('https://registry.npmjs.org/'), /public/);
  assert.match(publishTargetError('https://registry.example.test/repository/npm-group/'), /npm-hosted/);
  assert.match(publishTargetError('https://user:pass@registry.example.test/repository/npm-hosted/'), /credentials/);
  assert.match(publishTargetError(hosted, 'https://other.example.test/repository/npm-hosted/'), /RICE_FLOW_PUBLISH_REGISTRY/);
  assert.equal(normalRegistry('not a url'), '');
});

test('the guard refuses a publish the wrapper did not start', () => {
  const env = { RICE_FLOW_PUBLISH: '1', RICE_FLOW_PUBLISH_TARGET: hosted, RICE_FLOW_PUBLISH_REGISTRY: hosted, npm_config_registry: hosted };
  assert.equal(guardError(env), '');
  assert.match(guardError({ ...env, RICE_FLOW_PUBLISH: 'yes' }), /RICE_FLOW_PUBLISH=1/);
  assert.match(guardError({ ...env, RICE_FLOW_PUBLISH_TARGET: '' }), /scripts\/publish\.mjs/);
  assert.match(guardError({ ...env, npm_config_registry: 'https://registry.npmjs.org/' }), /differs/);
  assert.match(guardError({ ...env, RICE_FLOW_PUBLISH_TARGET: 'https://registry.npmjs.org/' }), /public/);
});

test('the command line refuses unknown commands, packages and an unset registry', () => {
  const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  assert.equal(run([]).status, 2);
  assert.equal(run(['pack', 'nope', 'x']).status, 2);
  assert.equal(run(['publish', 'model', '--force']).status, 2);
  assert.equal(run(['publish', 'model']).status, 1);
  assert.equal(run(['guard']).status, 1);
});

test('pack writes the model tarball and reports its digests', () => {
  const out = mkdtempSync(join(tmpdir(), 'rice-flow-pack-'));
  try {
    const result = spawnSync(process.execPath, [script, 'pack', 'model', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.name, '@moabualruz/rice-flow-model');
    assert.match(report.sha256, /^[0-9a-f]{64}$/);
    assert.match(report.integrity, /^sha512-/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('packages are listed after the packages they depend on, private ones not at all, and a cycle is refused', () => {
  const pkg = (name, dependencies = [], rest = {}) => ({
    name: `@moabualruz/rice-flow-${name}`,
    dependencies: Object.fromEntries(dependencies.map((d) => [d.startsWith('@') ? d : `@moabualruz/rice-flow-${d}`, '1.0.0'])),
    ...rest,
  });
  assert.deepEqual(publishOrder([pkg('a', ['b', '@other/thing']), pkg('b', ['c']), pkg('c'), pkg('test', [], { private: true })]), ['c', 'b', 'a']);
  assert.throws(() => publishOrder([pkg('a', ['b']), pkg('b', ['a'])]), /cycle between .*-a, .*-b/);
  const packages = new URL('../packages/', import.meta.url);
  const open = readdirSync(packages).filter((dir) => !JSON.parse(readFileSync(new URL(`${dir}/package.json`, packages), 'utf8')).private);
  assert.deepEqual([...PACKAGES].sort(), open.sort());
});

test('a packed package carries the license and the notice, and the copies are gone afterwards', () => {
  const out = mkdtempSync(join(tmpdir(), 'rice-flow-pack-'));
  try {
    const packed = spawnSync(process.execPath, [script, 'pack', 'regex', out], { encoding: 'utf8' });
    assert.equal(packed.status, 0, packed.stderr);
    const list = spawnSync('tar', ['-tzf', join(out, JSON.parse(packed.stdout).filename)], { encoding: 'utf8' }).stdout.split('\n');
    for (const file of ['LICENSE', 'NOTICE']) {
      assert.ok(list.includes(`package/${file}`), `${file} is missing`);
      assert.ok(!existsSync(fileURLToPath(new URL(`../packages/regex/${file}`, import.meta.url))));
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  assert.equal(spawnSync(process.execPath, [script, 'notices', 'add'], { encoding: 'utf8' }).status, 2);
});
