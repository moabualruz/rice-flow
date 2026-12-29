import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { boundedPackages } from './coexistence.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const source = read('.github/workflows/weekly-updates.yml');
const [head, resolve, push] = source.split(/^ {2}(?:resolve|push):\n/m);

test('the job that runs foreign programs may only read', () => {
  assert.match(head, /^permissions: \{\}$/m);
  assert.match(resolve, /^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read # .+\n {4}outputs:/m);
  assert.doesNotMatch(resolve, /: write|id-token|secrets\./);
});

test('the job that may write runs nothing but the judge', () => {
  assert.match(push, /^ {4}permissions:\n {6}contents: write\n {4}steps:/m);
  assert.doesNotMatch(push, /\bnpm\b|\bnpx\b|dep-updates\.mjs resolve|secrets\.|--force|\+HEAD/);
  const judge = push.indexOf('dep-updates.mjs check');
  const write = push.indexOf(' push "https://github.com/');
  assert.ok(judge > 0 && write > judge);
  assert.match(push, /env -u TOKEN node scripts\/dep-updates\.mjs check/);
  assert.match(push, /HEAD:refs\/heads\/deps\/weekly$/m);
});

test('no checkout leaves a credential behind, and only main starts it', () => {
  assert.equal(source.match(/actions\/checkout@/g)?.length, source.match(/persist-credentials: false/g)?.length);
  assert.match(resolve, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(push, /^ {4}needs: resolve\n {4}if: needs\.resolve\.outputs\.changed == 'true'$/m);
  assert.doesNotMatch(source, /pull_request|issue_comment|workflow_run/);
});

test('the public log names no registry of ours', () => {
  assert.doesNotMatch(source, /self-hosted|vars\.|REGISTRY/);
});

test('no workflow reads a cache, which the job with foreign programs could have written', () => {
  for (const file of readdirSync(new URL('../.github/workflows/', import.meta.url))) {
    const workflow = read(`.github/workflows/${file}`);
    assert.doesNotMatch(workflow, /actions\/cache|^\s+cache(?:-[a-z-]+)?:/m, file);
    // Without this line actions/setup-node caches by itself, because package.json names npm as the package manager.
    assert.equal(workflow.match(/actions\/setup-node@/g)?.length, workflow.match(/package-manager-cache: false/g)?.length, file);
  }
});

test('the copied tools are the ones that rice-agent vendor recorded', () => {
  const sums = read('.agent-dry/SHA256SUMS')
    .trim()
    .split('\n')
    .map((line) => line.split('  '));
  assert.ok(sums.some(([, file]) => file === 'scripts/dep-updates.mjs'));
  for (const [sum, file] of sums) {
    assert.equal(
      createHash('sha256')
        .update(readFileSync(new URL(`../${file}`, import.meta.url)))
        .digest('hex'),
      sum,
      file,
    );
  }
});

test('a version that is recorded or pinned byte for byte never comes with the weekly ones', () => {
  const alone = Object.keys(JSON.parse(read('package.json')).depUpdates.alone);
  const recorded = boundedPackages.flatMap((pkg) => Object.keys(JSON.parse(read(`packages/${pkg}/package.json`)).dependencies ?? {}));
  const pinned = [...read('packages/decision-engine/test/compatibility.test.mjs').matchAll(/^ {2}'?(@?[\w./-]+)'?: \[/gm)].map((m) => m[1]);
  assert.ok(recorded.length > 0 && pinned.length > 0);
  for (const name of [...recorded, ...pinned]) {
    if (name.startsWith('@moabualruz/')) continue;
    assert.ok(alone.includes(name) || alone.includes(`${name.split('/')[0]}/*`), name);
  }
});
