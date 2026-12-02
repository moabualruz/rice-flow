// Gate G8: the bounded packages are unchanged in identity and bytes, and the portable standards packages keep a portable
// runtime closure. The guard itself is mutation tested on a scratch copy of the bounded sources.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { compareIdentity, computeBoundedIdentity, groups, pinnedFiles, repoRoot, snapshotPath } from './coexistence.mjs';
import { checkPortableClosure, checkWorkspacePortability, expectedPortablePackages } from './portability.mjs';

const recorded = JSON.parse(readFileSync(snapshotPath, 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'rice-flow-coexistence-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

test('the bounded packages match the recorded identity snapshot (profile, schema ids, patch ids, evaluator digest, bytes)', async () => {
  const problems = compareIdentity(recorded, await computeBoundedIdentity());
  assert.deepEqual(problems, [], 'A bounded identity changed. Revert it, or record it deliberately (node scripts/coexistence.mjs --record) with docs/ORIGIN.md.');
});

test('the snapshot pins the identity strings existing consumers replay and validate against', () => {
  assert.equal(recorded.profile.id, 'rice-flow-bounded-v1');
  assert.deepEqual(recorded.temporal.patchIds, [
    'rice-flow-cancelled-final-drain-v1',
    'rice-flow-durable-inbox-archive-v1',
    'rice-flow-early-message-handlers-v1',
    'rice-flow-full-inbox-wake-v1',
    'rice-flow-nested-continuation-frames-v1',
  ]);
  assert.deepEqual(recorded.releaseFormats, ['rice-flow-bounded-release/1']);
  for (const id of ['rice-flow.workflow-model/1', 'rice-flow.decision-model/1']) assert.ok(recorded.identityStrings.includes(id), id);
  assert.match(recorded.evaluator.implementationDigest, /^[0-9a-f]{64}$/);
  assert.ok(Object.keys(recorded.files).length > 40);
});

/** A scratch copy of exactly the files the guard reads. */
function copyBounded(name) {
  const root = join(scratch, name);
  for (const group of groups) cpSync(join(repoRoot, group.dir), join(root, group.dir), { recursive: true });
  for (const file of [...pinnedFiles, ...['model', 'decision-engine', 'workflow-engine'].map((pkg) => `packages/${pkg}/package.json`)]) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    cpSync(join(repoRoot, file), join(root, file));
  }
  return root;
}

const edit = (root, file, from, to) => {
  const path = join(root, file);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.includes(from), `${file} lacks ${from}`);
  writeFileSync(path, text.replace(from, to));
};

test('the guard detects each kind of bounded identity change and allows additions beside the bounded packages', async () => {
  const baseline = await computeBoundedIdentity(copyBounded('baseline'), { evaluator: false });
  assert.deepEqual(compareIdentity(recorded, baseline), []);
  const cases = [
    [
      'renamed Temporal patch id',
      (root) => edit(root, 'packages/workflow-engine/src/bounded-workflows.ts', "'rice-flow-full-inbox-wake-v1'", "'rice-flow-full-inbox-wake-v2'"),
      /temporal changed/,
    ],
    ['renamed profile id', (root) => edit(root, pinnedFiles[0], '"profileId": "rice-flow-bounded-v1"', '"profileId": "rice-flow-bounded-v2"'), /profile changed/],
    ['schema id change', (root) => edit(root, 'packages/model/schema/model/common.schema.json', 'common.schema.json"', 'common2.schema.json"'), /schemas changed/],
    [
      'release format change',
      (root) => edit(root, 'packages/decision-engine/src/canonical.ts', "'rice-flow-bounded-release/1'", "'rice-flow-bounded-release/2'"),
      /releaseFormats changed/,
    ],
    ['behavior byte change', (root) => edit(root, 'packages/decision-engine/src/canonical.ts', 'export', 'export /* changed */'), /canonical\.ts changed/],
    ['new file in a closed group', (root) => writeFileSync(join(root, 'packages/workflow-engine/src/extra.ts'), 'export const x = 1;\n'), /added to the closed group/],
    ['changed export target', (root) => edit(root, 'packages/model/package.json', '"./dist/profile.js"', '"./dist/profile2.js"'), /model export \.\/profile changed/],
    [
      'new runtime dependency',
      (root) => edit(root, 'packages/workflow-engine/package.json', '"dependencies": {', '"dependencies": {\n    "left-pad": "1.3.0",'),
      /dependencies changed/,
    ],
  ];
  for (const [name, mutate, expected] of cases) {
    const root = copyBounded(name.replaceAll(' ', '-'));
    mutate(root);
    const problems = compareIdentity(recorded, await computeBoundedIdentity(root, { evaluator: false }));
    assert.ok(
      problems.some((problem) => expected.test(problem)),
      `${name}: ${JSON.stringify(problems)}`,
    );
  }
  const additions = copyBounded('additions');
  writeFileSync(join(additions, 'packages/model/src/standard-extra.ts'), 'export const y = 2;\n');
  edit(additions, 'packages/model/package.json', '"exports": {', '"exports": {\n    "./extra": "./extra.json",');
  assert.deepEqual(compareIdentity(recorded, await computeBoundedIdentity(additions, { evaluator: false })), []);
});

test('the guard detects an evaluator digest change', () => {
  const current = structuredClone(recorded);
  current.evaluator.implementationDigest = '0'.repeat(64);
  assert.ok(compareIdentity(recorded, current).some((problem) => /owned evaluator identity changed/.test(problem)));
});

test('every portable standards package that exists declares and keeps a portable runtime closure', () => {
  const { checked, problems } = checkWorkspacePortability(repoRoot);
  assert.deepEqual(problems, []);
  assert.deepEqual(expectedPortablePackages, ['feel', 'juel', 'dmn', 'bpmn', 'bpmn-runtime', 'bpmn-temporal']);
  for (const name of expectedPortablePackages) assert.ok(checked.includes(name), `${name} must be checked`);
  const temporalManifest = JSON.parse(readFileSync(join(repoRoot, 'packages/bpmn-temporal/package.json'), 'utf8'));
  assert.deepEqual(temporalManifest.riceFlow.portable.entries, ['src/workflows.ts']);
});

test('the portability check refuses Node built-ins, host globals and undeclared modules, and follows relative imports', () => {
  const dir = join(scratch, 'portable-fixture');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'src/index.ts'),
    [
      "import { a } from './a.js';",
      "import type { Stats } from 'node:fs';",
      "import { proxyActivities } from '@temporalio/workflow';",
      "export { b } from '@moabualruz/rice-flow-feel/values';",
      'export const x: Stats | undefined = undefined;',
      'export const y = [a, proxyActivities];',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'src/a.ts'),
    "import { readFileSync } from 'node:fs';\nimport left from 'left-pad';\nexport const a = [readFileSync, left, process.env, globalThis.Date];\n",
  );
  const { files, problems } = checkPortableClosure(dir, {
    entries: ['src/index.ts'],
    allowedModules: ['@temporalio/workflow'],
    portableWorkspace: ['@moabualruz/rice-flow-feel'],
  });
  assert.deepEqual(files, ['src/a.ts', 'src/index.ts']);
  assert.deepEqual(problems.sort(), [
    'src/a.ts imports Node built-in node:fs',
    'src/a.ts imports left-pad, which is neither a portable workspace package nor in allowedModules',
    'src/a.ts uses host global process',
  ]);
  assert.deepEqual(checkPortableClosure(dir, { entries: ['src/missing.ts'] }).problems, ['entry src/missing.ts does not exist']);
});
