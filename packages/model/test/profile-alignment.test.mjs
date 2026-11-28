import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MODEL_BOUNDS, MODEL_PROFILE } from '../dist/model/index.js';
import { MODEL_LOCAL_BOUNDS } from '../generated/profile-bounds.js';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const profileFile = new URL('../profile/rice-flow-bounded-v1.json', import.meta.url);
const profile = JSON.parse(await readFile(profileFile, 'utf8'));
const resolved = JSON.parse(await readFile(new URL('../generated/resolved-model-schemas.json', import.meta.url), 'utf8'));

const at = (schema, pointer) =>
  pointer
    .split('/')
    .slice(1)
    .reduce((node, key) => node[key.replace(/~1/g, '/').replace(/~0/g, '~')], schema);
const runGenerator = async (mutate) => {
  const directory = await mkdtemp(join(tmpdir(), 'rice-flow-profile-'));
  try {
    const copy = structuredClone(profile);
    mutate(copy);
    const path = join(directory, 'profile.json');
    await writeFile(path, JSON.stringify(copy));
    return spawnSync(process.execPath, ['tools/generate.mjs', '--check', '--profile', path], { cwd: packageRoot, encoding: 'utf8' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('generated bounds and resolved schema keywords equal the canonical profile', () => {
  assert.equal(MODEL_PROFILE.id, profile.profileId);
  assert.equal(MODEL_PROFILE.configurationVersion, profile.configurationVersion);
  for (const bound of profile.bounds) assert.equal(MODEL_BOUNDS[bound.id], bound.value, bound.id);
  assert.equal(Object.keys(MODEL_BOUNDS).length, profile.bounds.length);
  for (const binding of resolved.bindings) {
    if (binding.enforcement !== 'json-schema' || binding.boundId === undefined) continue;
    const node = at(resolved.schemas[binding.file], binding.pointer);
    const expected = binding.local ? MODEL_LOCAL_BOUNDS[binding.boundId] : profile.bounds.find((bound) => bound.id === binding.boundId).value;
    assert.equal(typeof expected, 'number', binding.boundId);
    if (binding.keyword === 'maxLength') assert.ok(node.pattern.startsWith(`^(?=[\\s\\S]{0,${expected}}$)`), binding.file + binding.pointer);
    else assert.equal(node[binding.keyword], expected, `${binding.file + binding.pointer} ${binding.keyword}`);
  }
  const schemaHints = profile.bounds.filter((bound) => bound.contractsHint?.path.startsWith('packages/model/schema/model/'));
  for (const bound of schemaHints) {
    const [file, fragment] = bound.contractsHint.path.slice('packages/model/schema/model/'.length).split('#');
    assert.ok(
      resolved.bindings.some((binding) => binding.file === file && binding.pointer === fragment.split(' ')[0] && binding.boundId === bound.id),
      bound.id,
    );
  }
});

test('generator check passes on the canonical profile and fails when the profile disagrees', async () => {
  const clean = spawnSync(process.execPath, ['tools/generate.mjs', '--check'], { cwd: packageRoot, encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  const changedBound = await runGenerator((copy) => {
    copy.bounds.find((bound) => bound.id === 'workflow.model.maxNodes').value = 149;
  });
  assert.notEqual(changedBound.status, 0);
  assert.match(changedBound.stderr, /Generated contract drift/);
  const unboundHint = await runGenerator((copy) => {
    copy.bounds.find((bound) => bound.id === 'workflow.subflow.maxDepth').contractsHint = {
      path: 'packages/model/schema/model/workflow-model.schema.json#/definitions/Node/oneOf/10/properties/inputs',
      keyword: 'maxItems',
    };
  });
  assert.notEqual(unboundHint.status, 0);
  assert.match(unboundHint.stderr, /profile bounds without a matching contracts directive: workflow\.subflow\.maxDepth/);
  const newNodeKind = await runGenerator((copy) => {
    copy.constructs.push({
      id: 'wf.node.gateway',
      domain: 'workflow',
      category: 'node-kind',
      status: 'supported',
      title: 'Gateway',
      semantics: 'Consistent synthetic construct',
      sources: [copy.sources[0].id],
    });
  });
  assert.notEqual(newNodeKind.status, 0);
  assert.match(newNodeKind.stderr, /node kinds .* differ from profile supported node kinds/);
});

// F3/F4 review regressions: run the generator against tampered copies of the schema sources.
const runOnSchemas = async (mutate) => {
  const directory = await mkdtemp(join(tmpdir(), 'rice-flow-schema-'));
  try {
    await cp(new URL('../schema/model/', import.meta.url), directory, { recursive: true });
    const files = {};
    for (const name of ['common.schema.json', 'workflow-model.schema.json', 'decision-model.schema.json']) files[name] = JSON.parse(await readFile(join(directory, name), 'utf8'));
    mutate(files);
    for (const [name, schema] of Object.entries(files)) await writeFile(join(directory, name), JSON.stringify(schema));
    return spawnSync(process.execPath, ['tools/generate.mjs', '--check', '--schema-dir', directory], { cwd: packageRoot, encoding: 'utf8' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('F3: hinted keyword, every hinted pointer, literal limits, validator promises and profile consistency are enforced', async () => {
  const swapped = await runOnSchemas((s) => {
    s['decision-model.schema.json'].definitions.DecisionTable.properties.rules['x-rice-flow-bound'] = { validator: 'decision.table.maxRules' };
  });
  assert.notEqual(swapped.status, 0);
  assert.match(swapped.stderr, /decision\.table\.maxRules -> decision-model\.schema\.json#\/definitions\/DecisionTable\/properties\/rules maxItems/);
  const sibling = await runOnSchemas((s) => {
    delete s['workflow-model.schema.json'].definitions.Node.oneOf[6].properties.maxConcurrency['x-rice-flow-bound'];
  });
  assert.notEqual(sibling.status, 0);
  assert.match(sibling.stderr, /workflow\.parallel\.maxBranches -> workflow-model\.schema\.json#\/definitions\/Node\/oneOf\/6\/properties\/maxConcurrency maximum/);
  const literal = await runOnSchemas((s) => {
    const target = s['decision-model.schema.json'].definitions.OutputAssignments;
    delete target['x-rice-flow-bound'];
    target.maxItems = 60;
  });
  assert.notEqual(literal.status, 0);
  assert.match(literal.stderr, /hand-written numeric limits .*OutputAssignments maxItems=60/);
  const promise = await runOnSchemas((s) => {
    s['workflow-model.schema.json'].definitions.Node.oneOf[10]['x-rice-flow-bound'] = { validator: 'workflow.subflow.maxDepth' };
  });
  assert.notEqual(promise.status, 0);
  assert.match(promise.stderr, /validator directives not enforced by src\/model\/index\.ts: workflow\.subflow\.maxDepth/);
  const duplicate = await runGenerator((copy) => {
    copy.bounds.push({ ...structuredClone(copy.bounds.find((bound) => bound.id === 'workflow.model.maxNodes')), value: 9999 });
  });
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /profile consistency: duplicate bound id: workflow\.model\.maxNodes/);
});

test('F4: every numeric limit comes from the profile; no local allowlist remains', async () => {
  assert.deepEqual(resolved.localBounds, []);
  const expected = [
    ['workflow.model.maxDecisionReleases', 32],
    ['workflow.model.maxInputs', 64],
    ['workflow.model.maxBindings', 64],
    ['model.maxBindingNameChars', 64],
    ['model.maxFactPathChars', 256],
    ['model.maxStringLiteralChars', 256],
    ['model.maxEnumValues', 64],
  ];
  for (const [id, value] of expected) {
    assert.equal(profile.bounds.find((bound) => bound.id === id)?.value, value, id);
    const binding = resolved.bindings.find((entry) => entry.boundId === id);
    assert.ok(binding && binding.local === false && binding.value === value, id);
  }
  assert.equal(
    resolved.bindings.some((entry) => entry.local),
    false,
  );
  const local = await runOnSchemas((s) => {
    s['workflow-model.schema.json'].properties.inputs['x-rice-flow-bound'] = { maxItems: 'local.workflow.maxInputs' };
  });
  assert.notEqual(local.status, 0);
});

test('PR17 decision-model forms: evaluator identities, typed literals and enum bounds come from the profile', async () => {
  const identity = (copy) => copy.constructs.find((entry) => entry.id === 'dmn.evaluator-identity');
  const evaluatorSchema = resolved.schemas['decision-model.schema.json'].properties.evaluator;
  assert.deepEqual(
    evaluatorSchema.oneOf.map((branch) => [branch.properties.id.const, branch.properties.kind.const, branch.properties.version.const]),
    identity(profile).evaluators.map((entry) => [entry.id, entry.kind, entry.version]),
  );
  assert.ok(resolved.bindings.some((binding) => binding.selector === 'evaluator-identities' && binding.keyword === 'oneOf'));
  assert.ok(
    resolved.bindings.some(
      (binding) => binding.boundId === 'model.maxEnumValues' && binding.pointer === '/definitions/EnumValues' && binding.value === MODEL_BOUNDS['model.maxEnumValues'],
    ),
  );
  const cases = [
    [
      (copy) => {
        identity(copy).evaluators = identity(copy).evaluators.map((entry) => ({ ...entry, role: 'differential-oracle' }));
      },
      /no activatable evaluator identity/,
    ],
    [
      (copy) => {
        identity(copy).evaluators.push({ ...identity(copy).evaluators[0], kind: 'other-kind' });
      },
      /one evaluator identity per id/,
    ],
    [
      (copy) => {
        identity(copy).evaluators[0].version = '^1.0.0';
      },
      /evaluator version is not exact/,
    ],
    [
      (copy) => {
        identity(copy).evaluators[0].role = 'fallback';
      },
      /evaluator role must be one of/,
    ],
    [
      (copy) => {
        delete identity(copy).evaluators;
      },
      /dmn\.evaluator-identity evaluators missing/,
    ],
  ];
  for (const [mutate, expected] of cases) {
    const result = await runGenerator(mutate);
    assert.notEqual(result.status, 0, String(expected));
    assert.match(result.stderr, expected);
  }
  const changedPin = await runGenerator((copy) => {
    identity(copy).evaluators[0].version = '1.0.1';
  });
  assert.notEqual(changedPin.status, 0);
  assert.match(changedPin.stderr, /Generated contract drift/);
  const schemaCases = [
    [
      (s) => {
        s['common.schema.json'].definitions.LiteralValue.oneOf = s['common.schema.json'].definitions.LiteralValue.oneOf.filter(
          (branch) => branch.$ref !== '#/definitions/InstantLiteral',
        );
      },
      /supported data types without a typed literal: instant/,
    ],
    [
      (s) => {
        s['decision-model.schema.json'].definitions.ConstantOrFact.oneOf.pop();
      },
      /ConstantOrFact must list every LiteralValue variant plus FactReference/,
    ],
    [
      (s) => {
        s['decision-model.schema.json'].properties.evaluator.oneOf = [{ type: 'object' }];
      },
      /hand-maintains oneOf next to a profile directive/,
    ],
    [
      (s) => {
        s['decision-model.schema.json'].properties.evaluator['x-rice-flow-profile'] = { enum: 'evaluator-identities' };
      },
      /unsupported profile keyword enum for evaluator-identities/,
    ],
    [
      (s) => {
        delete s['common.schema.json'].definitions.EnumValues['x-rice-flow-bound'];
      },
      /model\.maxEnumValues -> common\.schema\.json#\/definitions\/EnumValues maxItems/,
    ],
  ];
  for (const [mutate, expected] of schemaCases) {
    const result = await runOnSchemas(mutate);
    assert.notEqual(result.status, 0, String(expected));
    assert.match(result.stderr, expected);
  }
});
