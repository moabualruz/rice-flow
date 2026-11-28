import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  boundedProfile,
  boundOrigins,
  boundUnits,
  boundValue,
  checkProfileConsistency,
  constructsOf,
  defaultProfileConventions,
  findBound,
  isConstructSupported,
  modelProfile,
} from '../dist/profile.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '../..');
const profilePath = join(packageRoot, 'profile/rice-flow-bounded-v1.json');
const onDisk = JSON.parse(readFileSync(profilePath, 'utf8'));
const clone = () => structuredClone(onDisk);

test('package export is the on-disk authority and keeps the existing modelProfile id', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(boundedProfile)), onDisk);
  assert.equal(modelProfile.id, boundedProfile.profileId);
  assert.equal(boundedProfile.profileId, 'rice-flow-bounded-v1');
  assert.equal(Object.isFrozen(boundedProfile.bounds[0]), true);
  assert.throws(() => {
    boundedProfile.bounds[0].value = 1;
  }, TypeError);
});

test('shipped profile is internally consistent', () => {
  assert.deepEqual(checkProfileConsistency(onDisk), []);
});

test('construct ids are unique and every construct is supported or excluded with a known source', () => {
  const ids = onDisk.constructs.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  const sourceIds = new Set(onDisk.sources.map((s) => s.id));
  for (const construct of onDisk.constructs) {
    assert.ok(['supported', 'excluded'].includes(construct.status), construct.id);
    assert.ok(construct.sources.length > 0, construct.id);
    for (const id of construct.sources) assert.ok(sourceIds.has(id), `${construct.id} -> ${id}`);
  }
});

test('every bound is a positive integer with a unit, scope, owner, origin and configuration version', () => {
  const ids = onDisk.bounds.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const bound of onDisk.bounds) {
    assert.ok(Number.isSafeInteger(bound.value) && bound.value > 0, bound.id);
    assert.ok(boundUnits.includes(bound.unit), `${bound.id} unit ${bound.unit}`);
    assert.ok(bound.scope && bound.owner && bound.rationale, bound.id);
    assert.ok(boundOrigins.includes(bound.origin), bound.id);
    assert.equal(bound.configurationVersion, onDisk.configurationVersion, bound.id);
  }
});

test('consistency check rejects malformed documents', () => {
  const cases = [
    ['duplicate construct id', (d) => d.constructs.push({ ...d.constructs[0] }), /duplicate construct id/],
    [
      'zero bound',
      (d) => {
        d.bounds[0].value = 0;
      },
      /positive integer/,
    ],
    [
      'fractional bound',
      (d) => {
        d.bounds[0].value = 1.5;
      },
      /positive integer/,
    ],
    [
      'missing unit',
      (d) => {
        delete d.bounds[0].unit;
      },
      /unknown unit/,
    ],
    [
      'invalid status',
      (d) => {
        d.constructs[0].status = 'maybe';
      },
      /invalid status/,
    ],
    [
      'no source',
      (d) => {
        d.constructs[0].sources = [];
      },
      /cites no source/,
    ],
    [
      'unknown source',
      (d) => {
        d.bounds[0].sources = ['nope'];
      },
      /unknown source/,
    ],
    [
      'unknown origin',
      (d) => {
        d.bounds[0].origin = 'guess';
      },
      /unknown origin/,
    ],
    [
      'unknown edge',
      (d) => {
        d.constructs[0].requiredRoutes = ['edge.nope'];
      },
      /unknown edge/,
    ],
    [
      'broken invariant',
      (d) => {
        d.bounds.find((b) => b.id === 'workflow.model.maxSemanticJsonBytes').value = 10_000_000;
      },
      /invariant inv.model-under-blob-warn fails/,
    ],
    [
      'upstream without external source',
      (d) => {
        d.bounds.find((b) => b.origin === 'upstream-default').sources = ['SP06-10'];
      },
      /upstream-default without an external source/,
    ],
  ];
  for (const [name, mutate, expected] of cases) {
    const doc = clone();
    mutate(doc);
    const problems = checkProfileConsistency(doc);
    assert.ok(
      problems.some((p) => expected.test(p)),
      `${name}: ${JSON.stringify(problems)}`,
    );
  }
});

test('repository sources resolve to existing files containing their verbatim anchor', () => {
  for (const source of onDisk.sources) {
    if (source.kind !== 'repository') continue; // snapshots are bound to their recorded revision, not the live tree
    const file = join(repoRoot, source.path);
    assert.ok(existsSync(file), `${source.id}: ${source.path} missing`);
    if (source.kind === 'repository') {
      assert.ok(readFileSync(file, 'utf8').includes(source.anchor), `${source.id}: anchor not found in ${source.path}`);
    }
  }
});

test('profile covers the required workflow and decision capabilities', () => {
  const nodeKinds = constructsOf('workflow', 'supported', 'node-kind')
    .map((c) => c.id)
    .sort();
  assert.deepEqual(nodeKinds, [
    'wf.node.action',
    'wf.node.compensation-scope',
    'wf.node.decision',
    'wf.node.end',
    'wf.node.error-scope',
    'wf.node.event-wait',
    'wf.node.exclusive-choice',
    'wf.node.join',
    'wf.node.parallel',
    'wf.node.repeat',
    'wf.node.sequence',
    'wf.node.start',
    'wf.node.subflow',
    'wf.node.timer',
  ]);
  for (const edge of ['edge.error', 'edge.timeout', 'edge.unknown', 'edge.late', 'edge.compensate', 'edge.default']) {
    assert.equal(isConstructSupported(edge), true, edge);
  }
  const supportedHitPolicies = constructsOf('decision', 'supported', 'hit-policy')
    .map((c) => c.id)
    .sort();
  assert.deepEqual(supportedHitPolicies, ['dmn.hit.FIRST', 'dmn.hit.UNIQUE']);
  for (const excluded of [
    'dmn.hit.ANY',
    'dmn.hit.PRIORITY',
    'dmn.hit.COLLECT',
    'dmn.hit.RULE_ORDER',
    'dmn.hit.OUTPUT_ORDER',
    'dmn.x.cyclic-drg',
    'feel.x.ambient-time',
    'wf.x.arbitrary-code',
    'wf.x.unbounded-cycle',
  ]) {
    assert.equal(findBound(excluded), undefined);
    assert.equal(isConstructSupported(excluded), false, excluded);
  }
  for (const type of [
    'type.money-exact-decimal',
    'type.instant',
    'type.local-date',
    'type.time-zone',
    'sem.null-three-valued',
    'sem.missing-unknown-not-permission',
    'dmn.drg.acyclic',
  ]) {
    assert.equal(isConstructSupported(type), true, type);
  }
  assert.equal(isConstructSupported('wf.node.inclusive-gateway'), false, 'unlisted constructs are default-denied');
});

test('required quantitative bounds exist and origins are honest', () => {
  for (const id of [
    'workflow.model.maxNodes',
    'workflow.model.maxEdges',
    'workflow.model.maxNestingDepth',
    'workflow.subflow.maxDepth',
    'workflow.parallel.maxBranches',
    'workflow.repeat.maxIterations',
    'decision.table.maxRules',
    'decision.table.maxInputColumns',
    'decision.table.maxOutputColumns',
    'decision.release.maxInputData',
    'feel.expression.maxChars',
    'api.command.maxPayloadBytes',
    'evidence.metadata.maxBytes',
    'workflow.model.maxSemanticJsonBytes',
    'workflow.execution.continueAsNewAtHistoryEvents',
    'workflow.execution.continueAsNewAtHistoryBytes',
    'workflow.timer.maxHorizonSeconds',
    'decision.evaluation.maxTimeMs',
    'decision.evaluation.maxHeapMiB',
    'editor.ios.minTargetPt',
    'editor.android.minTargetDp',
    'editor.phone.openMaxModelMs',
    'editor.tablet.openMaxModelMs',
    'editor.frameBudgetMs',
  ]) {
    assert.ok(boundValue(id) > 0, id);
  }
  assert.throws(() => boundValue('workflow.model.unknown'), RangeError);
  const specGiven = onDisk.bounds
    .filter((b) => b.origin === 'spec-given')
    .map((b) => b.id)
    .sort();
  assert.deepEqual(specGiven, ['editor.android.minTargetDp', 'editor.ios.minTargetPt', 'editor.web.minTargetCssPx']);
  for (const bound of onDisk.bounds.filter((b) => b.origin === 'upstream-default')) {
    assert.equal(bound.scope, 'temporal-server-reference', bound.id);
  }
});

function importClosure(entry) {
  const seen = new Set();
  const pending = [entry];
  const problems = [];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith('.json')) continue;
    const text = readFileSync(file, 'utf8');
    for (const imported of ts.preProcessFile(text, true, true).importedFiles) {
      const spec = imported.fileName;
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        problems.push(`${relative(packageRoot, file)} imports non-relative module ${spec}`);
        continue;
      }
      const base = resolve(dirname(file), spec);
      const target = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base.replace(/\.js$/, '.d.ts')].find(
        (candidate) => existsSync(candidate) && !candidate.endsWith('/'),
      );
      if (!target) {
        problems.push(`${relative(packageRoot, file)} imports unresolved ${spec}`);
        continue;
      }
      const inside = relative(packageRoot, target);
      if (inside.startsWith('..') || isAbsolute(inside) || inside.startsWith('test')) problems.push(`${relative(packageRoot, file)} imports outside the portable package: ${spec}`);
      // A generated declaration file is a type-only import: it has no runtime closure.
      if (!target.endsWith('.d.ts')) pending.push(target);
    }
  }
  return { files: [...seen], problems };
}

const hostGlobals = new Set([
  'process',
  'Buffer',
  'require',
  'module',
  '__dirname',
  '__filename',
  'global',
  'setImmediate',
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
]);

function hostGlobalUses(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const uses = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && hostGlobals.has(node.text)) {
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node);
      if (!isPropertyName) uses.push(`${relative(packageRoot, file)}: ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

test('package export closure is portable: relative imports only, no Node/DOM modules or globals', () => {
  const closures = ['src/index.ts', 'src/profile.ts'].map((entry) => importClosure(join(packageRoot, entry)));
  const files = [...new Set(closures.flatMap((closure) => closure.files))];
  assert.deepEqual(
    closures.flatMap((closure) => closure.problems),
    [],
  );
  const relativeFiles = files.map((file) => relative(packageRoot, file)).sort();
  assert.deepEqual(relativeFiles, [
    'generated/model-validators.js',
    'generated/profile-bounds.js',
    'generated/profile-document.js',
    'src/authoring.ts',
    'src/index.ts',
    'src/model/index.ts',
    'src/profile-format.ts',
    'src/profile.ts',
    'src/shared/canonical.ts',
    'src/shared/money.ts',
    'src/shared/sha256.ts',
    'src/shared/time.ts',
  ]);
  const uses = files.filter((file) => file.endsWith('.ts')).flatMap(hostGlobalUses);
  assert.deepEqual(uses, []);
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.exports['.'], { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' });
});

// A consumer profile family keeps its own format name, owner ids and origin words: the origin product profile is
// carried byte-identical as a fixture and must check and generate through conventions alone, with no code change.
const consumerProfilePath = join(packageRoot, 'test/fixtures/airfvr-bounded-v1.json');
const consumerConventionsPath = join(packageRoot, 'test/fixtures/airfvr-conventions.json');

test('a consumer profile passes the generic checker through its conventions and fails the defaults', () => {
  const consumer = JSON.parse(readFileSync(consumerProfilePath, 'utf8'));
  const raw = JSON.parse(readFileSync(consumerConventionsPath, 'utf8'));
  const conventions = { format: raw.format, owner: new RegExp(raw.owner), origins: raw.origins };
  assert.deepEqual(checkProfileConsistency(consumer, conventions), []);
  const defaults = checkProfileConsistency(consumer, defaultProfileConventions);
  assert.ok(
    defaults.some((problem) => /unexpected format/.test(problem)),
    JSON.stringify(defaults),
  );
  assert.ok(
    defaults.some((problem) => /owner convention/.test(problem)),
    JSON.stringify(defaults),
  );
});

test('the generator produces validators, bounds and the profile module for a consumer profile', () => {
  const out = mkdtempSync(join(tmpdir(), 'rice-flow-consumer-'));
  try {
    const run = spawnSync(process.execPath, ['tools/generate.mjs', '--profile', consumerProfilePath, '--conventions', consumerConventionsPath, '--out', out], {
      cwd: packageRoot,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    const bounds = readFileSync(join(out, 'profile-bounds.js'), 'utf8');
    assert.match(bounds, /"id":"airfvr-bounded-v1"/);
    assert.match(readFileSync(join(out, 'profile-document.js'), 'utf8'), /"format":"airfvr-model-profile"/);
    assert.ok(readFileSync(join(out, 'model-validators.js'), 'utf8').includes('validateWorkflowModel'));
    const rejected = spawnSync(process.execPath, ['tools/generate.mjs', '--profile', consumerProfilePath, '--out', out], { cwd: packageRoot, encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /profile consistency: unexpected format/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

const dashPattern = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);

test('owned files contain no en or em dash characters', () => {
  const owned = [
    profilePath,
    ...readdirSync(join(packageRoot, 'src')).map((f) => join(packageRoot, 'src', f)),
    ...readdirSync(join(packageRoot, 'test')).map((f) => join(packageRoot, 'test', f)),
  ].filter((file) => statSync(file).isFile());
  for (const file of owned) {
    assert.equal(dashPattern.test(readFileSync(file, 'utf8')), false, relative(packageRoot, file));
  }
});
