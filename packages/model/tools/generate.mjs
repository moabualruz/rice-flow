import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import standaloneCode from 'ajv/dist/standalone/index.js';
import { compile } from 'json-schema-to-typescript';
import { tsImport } from 'tsx/esm/api';

// Canonical model generation.
// Authorities: schema/model/*.schema.json owns model shape; the selected profile document (default
// profile/rice-flow-bounded-v1.json, read-only, build time) owns profile identity, supported constructs, routes and
// numeric bounds. Schema sources reference the profile through x-rice-flow-bound / x-rice-flow-profile directives;
// this tool resolves them, verifies every profile contractsHint location is bound with the hinted keyword, rejects
// hand-written numeric limits, and writes derived artifacts (validators, types, bounds and the profile document
// module) to generated/.
// Options:
//   --check              regenerate in memory and fail on any drift
//   --profile PATH       generate for another profile of the same format (a consumer profile)
//   --conventions PATH   JSON { format, owner (RegExp source), origins } naming that profile family
//   --schema-dir DIR     alternative schema sources (regression tests)
//   --out DIR            write or check generated artifacts in DIR instead of generated/

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argument = (flag) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? resolve(process.argv[index + 1]) : undefined;
};
const schemaDir = argument('--schema-dir') ?? resolve(root, 'schema/model');
const generatedDir = argument('--out') ?? resolve(root, 'generated');
const check = process.argv.includes('--check');
const profilePath = argument('--profile') ?? resolve(root, 'profile/rice-flow-bounded-v1.json');
const conventionsPath = argument('--conventions');
// A contractsHint path names a schema source by its repository path; any prefix ending in schema/model/ matches,
// so a consumer profile keeps the paths of its own repository.
const hintSchemaFile = (path) => /(?:^|\/)schema\/model\/([^/#]+\.schema\.json)(?:#|$)/.exec(path)?.[1];
const MAX_SAFE = 9007199254740991;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const fail = (message) => {
  throw new Error(`Canonical model generation: ${message}`);
};

// Contract-local bounds that the profile does not define yet. Values live only here (never as schema literals);
// schema sources reference them by id. Proposed for profile adoption; once root adds a bound to the profile,
// switch the directive to the profile id and delete the entry here. A local id may never shadow a profile id.
// All numeric limits come from the profile; local bounds are not permitted.
const LOCAL_BOUNDS = [];
// Profile bounds that name contracts-json-schema but have no representation in the structured canonical model.
const NOT_APPLICABLE = { 'feel.expression.maxChars': 'Canonical decision tests are structured; no raw FEEL text exists in the model.' };

// ---- Profile authority -------------------------------------------------------------------------
const profile = JSON.parse(await readFile(profilePath, 'utf8'));
// Reuse the owning package's consistency rules (duplicate ids, invariants, unknown routes) instead of a copy.
const { checkProfileConsistency, defaultProfileConventions } = await tsImport('../src/profile-format.ts', import.meta.url);
const rawConventions = conventionsPath === undefined ? undefined : JSON.parse(await readFile(conventionsPath, 'utf8'));
const conventions =
  rawConventions === undefined ? defaultProfileConventions : { format: rawConventions.format, owner: new RegExp(rawConventions.owner), origins: rawConventions.origins };
const consistency = checkProfileConsistency(profile, conventions);
if (consistency.length > 0) fail(`profile consistency: ${consistency.join('; ')}`);
const bounds = new Map(profile.bounds.map((bound) => [bound.id, bound]));
for (const local of LOCAL_BOUNDS) {
  if (!local.id.startsWith('local.') || bounds.has(local.id)) fail(`local bound ${local.id} must use the local. prefix and not shadow a profile bound`);
  bounds.set(local.id, { ...local, local: true });
}
const construct = (id) => profile.constructs.find((entry) => entry.id === id) ?? fail(`profile construct missing: ${id}`);
const supportedSuffixes = (category, prefix) =>
  profile.constructs.filter((entry) => entry.category === category && entry.status === 'supported' && entry.id.startsWith(prefix)).map((entry) => entry.id.slice(prefix.length));
const QUALIFIED_EDGE_KINDS = ['branch', 'outcome'];
const decisionOutcomes = construct('wf.node.decision').outcomes ?? fail('wf.node.decision outcomes missing');
// Evaluator identities: exact (id, kind, version) pins with an activation role. One identity per id keeps the
// pin schema a discriminated union; at least one identity must be activatable.
const EVALUATOR_ROLES = ['activatable', 'differential-oracle'];
const evaluatorConstruct = construct('dmn.evaluator-identity');
if (evaluatorConstruct.status !== 'supported') fail('dmn.evaluator-identity must be supported');
const evaluators = evaluatorConstruct.evaluators ?? fail('dmn.evaluator-identity evaluators missing');
if (!Array.isArray(evaluators) || evaluators.length === 0) fail('dmn.evaluator-identity lists no evaluator');
for (const entry of evaluators) {
  const keys = Object.keys(entry).sort().join(',');
  if (keys !== 'id,kind,role,version') fail(`evaluator identity fields must be id, kind, version and role: ${keys}`);
  if (!/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9.-]*$/.test(entry.id)) fail(`evaluator id is not a package name: ${entry.id}`);
  if (!/^[a-z][a-z0-9-]*$/.test(entry.kind)) fail(`evaluator kind is not a stable token: ${entry.kind}`);
  if (!/^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/.test(entry.version)) fail(`evaluator version is not exact: ${entry.version}`);
  if (!EVALUATOR_ROLES.includes(entry.role)) fail(`evaluator role must be one of ${EVALUATOR_ROLES.join(', ')}: ${entry.role}`);
}
if (new Set(evaluators.map((entry) => entry.id)).size !== evaluators.length) fail('one evaluator identity per id');
if (!evaluators.some((entry) => entry.role === 'activatable')) fail('no activatable evaluator identity');
const modelEvaluators = evaluators.map(({ id, kind, version, role }) => ({ id, kind, version, role }));
const selectors = {
  'profile-id': profile.profileId,
  'configuration-version': profile.configurationVersion,
  'data-types': supportedSuffixes('data-type', 'type.'),
  'hit-policies': supportedSuffixes('hit-policy', 'dmn.hit.'),
  'end-dispositions': construct('wf.node.end').dispositions ?? fail('wf.node.end dispositions missing'),
  'decision-outcomes': [...decisionOutcomes.required, ...decisionOutcomes.additional],
  'unqualified-edge-kinds': supportedSuffixes('edge-kind', 'edge.').filter((kind) => !QUALIFIED_EDGE_KINDS.includes(kind)),
  'evaluator-identities': modelEvaluators.map(({ id, kind, version }) => ({
    type: 'object',
    additionalProperties: false,
    required: ['id', 'kind', 'version'],
    properties: { id: { const: id }, kind: { const: kind }, version: { const: version } },
  })),
};
// Profile keyword per selector: scalar and list selectors resolve to enum/const; schema-list selectors to oneOf.
const SCHEMA_LIST_SELECTORS = new Set(['evaluator-identities']);
const requiredRoutes = Object.fromEntries(
  profile.constructs
    .filter((entry) => entry.category === 'node-kind' && entry.status === 'supported')
    .map((entry) => [entry.id.slice('wf.node.'.length), (entry.requiredRoutes ?? []).map((edge) => edge.slice('edge.'.length))]),
);
const modelRoutes = { requiredRoutes, decisionOutcomes: { required: decisionOutcomes.required, additional: decisionOutcomes.additional } };

// ---- Schema sources: literal limits and directive resolution -----------------------------------
const schemaFiles = ['common.schema.json', 'workflow-model.schema.json', 'decision-model.schema.json'];
const actualSchemaFiles = (await readdir(schemaDir)).filter((name) => name.endsWith('.json')).sort();
if (JSON.stringify(actualSchemaFiles) !== JSON.stringify([...schemaFiles].sort())) fail(`unexpected schema set ${actualSchemaFiles.join(', ')}`);
const sources = {};
for (const file of schemaFiles) sources[file] = JSON.parse(await readFile(resolve(schemaDir, file), 'utf8'));

// Numeric limits must come from a directive. Only structural literals are allowed: non-empty (minItems 1),
// parallel fan-out (minItems 2), sign (minimum 0 or 1) and the JSON safe-integer representation range.
const LIMIT_KEYWORDS = ['maxItems', 'minItems', 'maximum', 'minimum', 'maxLength', 'minLength', 'exclusiveMaximum', 'exclusiveMinimum', 'maxProperties', 'minProperties'];
const structural = (keyword, value) =>
  (keyword === 'minItems' && (value === 1 || value === 2)) ||
  (keyword === 'minimum' && (value === 0 || value === 1 || value === -MAX_SAFE)) ||
  (keyword === 'maximum' && value === MAX_SAFE);
const literalViolations = [];
function scanLiterals(file, node, pointer) {
  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      scanLiterals(file, item, `${pointer}/${index}`);
    });
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (LIMIT_KEYWORDS.includes(key) && typeof value === 'number' && !structural(key, value)) literalViolations.push(`${file}#${pointer} ${key}=${value}`);
    if (key !== 'x-rice-flow-bound' && key !== 'x-rice-flow-profile') scanLiterals(file, value, `${pointer}/${escapePointer(key)}`);
  }
}
const escapePointer = (key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1');
for (const file of schemaFiles) scanLiterals(file, sources[file], '');
if (literalViolations.length > 0) fail(`hand-written numeric limits must reference a profile or documented local bound: ${literalViolations.join('; ')}`);

const NUMERIC_KEYWORDS = new Set(['maxItems', 'maximum']);
const bindings = [];
function resolveDirectives(file, node, pointer) {
  if (Array.isArray(node)) return node.map((item, index) => resolveDirectives(file, item, `${pointer}/${index}`));
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  let patternLength;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'x-rice-flow-bound') {
      for (const [keyword, boundId] of Object.entries(value)) {
        const bound = bounds.get(boundId) ?? fail(`${file}#${pointer} references unknown bound ${boundId}`);
        const record = { file, pointer, keyword, boundId, value: bound.value, local: bound.local === true };
        if (keyword === 'maxLength') {
          // Length bound as a pattern lookahead: counts code points under Ajv's unicode RegExp flag and needs
          // neither the ucs2length runtime import nor Ajv's deprecated unicode option.
          if (typeof node.pattern !== 'string' || !node.pattern.startsWith('^')) fail(`${file}#${pointer} maxLength directive needs an anchored pattern`);
          patternLength = bound.value;
          bindings.push({ ...record, enforcement: 'json-schema' });
        } else if (keyword === 'validator') {
          bindings.push({ ...record, enforcement: 'model-validator' });
        } else if (NUMERIC_KEYWORDS.has(keyword)) {
          if (Object.hasOwn(node, keyword)) fail(`${file}#${pointer} hand-maintains ${keyword} next to a profile directive`);
          out[keyword] = bound.value;
          bindings.push({ ...record, enforcement: 'json-schema' });
        } else fail(`${file}#${pointer} uses unsupported bound keyword ${keyword}`);
      }
    } else if (key === 'x-rice-flow-profile') {
      for (const [keyword, selector] of Object.entries(value)) {
        if (!Object.hasOwn(selectors, selector)) fail(`${file}#${pointer} references unknown profile selector ${selector}`);
        if (SCHEMA_LIST_SELECTORS.has(selector) ? keyword !== 'oneOf' : keyword !== 'enum' && keyword !== 'const')
          fail(`${file}#${pointer} uses unsupported profile keyword ${keyword} for ${selector}`);
        if (Object.hasOwn(node, keyword)) fail(`${file}#${pointer} hand-maintains ${keyword} next to a profile directive`);
        out[keyword] = structuredClone(selectors[selector]);
        bindings.push({ file, pointer, keyword, selector, value: selectors[selector], enforcement: 'json-schema' });
      }
    } else {
      out[key] = resolveDirectives(file, value, `${pointer}/${escapePointer(key)}`);
    }
  }
  if (patternLength !== undefined) out.pattern = `^(?=[\\s\\S]{0,${patternLength}}$)${node.pattern.slice(1)}`;
  return out;
}
const schemas = Object.fromEntries(schemaFiles.map((file) => [file, resolveDirectives(file, sources[file], '')]));
const unusedLocal = LOCAL_BOUNDS.filter((local) => !bindings.some((binding) => binding.boundId === local.id));
if (unusedLocal.length > 0) fail(`unused local bounds: ${unusedLocal.map((local) => local.id).join(', ')}`);

// ---- Profile alignment checks ------------------------------------------------------------------
// A hint names one or more pointers ("branches and maxConcurrency") and one keyword per pointer or one shared
// keyword ("maxItems and maximum"). Every pointer must carry a directive for that bound with the hinted keyword.
const HINT_KEYWORDS = ['maxItems', 'maximum', 'maxLength', 'minItems'];
function hintKeyword(text, id) {
  const first = text.trim().split(/\s+/)[0];
  if (HINT_KEYWORDS.includes(first)) return first;
  if (/\bvalidator\b/.test(text)) return 'validator';
  return fail(`unparseable contractsHint keyword for ${id}: ${text}`);
}
function hintTargets(bound) {
  const [filePart, fragment = ''] = bound.contractsHint.path.split('#');
  const file = hintSchemaFile(filePart);
  const parts = fragment.split(' and ');
  const first = parts[0].trim().split(/\s+/)[0];
  if (!first.startsWith('/')) fail(`unparseable contractsHint pointer for ${bound.id}: ${bound.contractsHint.path}`);
  const parent = first.slice(0, first.lastIndexOf('/'));
  const pointers = [
    first,
    ...parts.slice(1).map((part) => {
      const name = part.trim();
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) fail(`unparseable sibling in contractsHint for ${bound.id}: ${part}`);
      return `${parent}/${name}`;
    }),
  ];
  const keywords = bound.contractsHint.keyword.split(' and ').map((text) => hintKeyword(text, bound.id));
  if (keywords.length !== 1 && keywords.length !== pointers.length) fail(`contractsHint for ${bound.id} pairs ${pointers.length} pointers with ${keywords.length} keywords`);
  return pointers.map((pointer, index) => ({ file, pointer, keyword: keywords[keywords.length === 1 ? 0 : index] }));
}
const unboundHints = [];
const nonSchemaHints = [];
for (const bound of profile.bounds) {
  const hint = bound.contractsHint;
  if (hint && hintSchemaFile(hint.path) !== undefined) {
    for (const target of hintTargets(bound)) {
      if (!bindings.some((binding) => binding.file === target.file && binding.pointer === target.pointer && binding.boundId === bound.id && binding.keyword === target.keyword)) {
        unboundHints.push(`${bound.id} -> ${target.file}#${target.pointer} ${target.keyword}`);
      }
    }
  } else if (hint) {
    const binding = bindings.find((candidate) => candidate.boundId === bound.id);
    nonSchemaHints.push({
      id: bound.id,
      hint: hint.path,
      boundAt: binding ? `${binding.file}#${binding.pointer} ${binding.keyword}` : null,
      notApplicable: NOT_APPLICABLE[bound.id] ?? null,
    });
  }
  if (bound.enforcedBy.includes('contracts-json-schema') && !bindings.some((binding) => binding.boundId === bound.id) && !Object.hasOwn(NOT_APPLICABLE, bound.id)) {
    unboundHints.push(`${bound.id} -> enforcedBy contracts-json-schema without any contracts binding`);
  }
}
if (unboundHints.length > 0) fail(`profile bounds without a matching contracts directive: ${unboundHints.join('; ')}`);

// A validator directive is a promise that the model wrapper enforces the bound; verify the wrapper reads it.
const wrapperSource = await readFile(resolve(root, 'src/model/index.ts'), 'utf8');
const unenforced = bindings.filter((binding) => binding.enforcement === 'model-validator' && !wrapperSource.includes(`MODEL_BOUNDS['${binding.boundId}']`));
if (unenforced.length > 0) fail(`validator directives not enforced by src/model/index.ts: ${unenforced.map((binding) => binding.boundId).join(', ')}`);

const kindsOf = (oneOf, property) =>
  oneOf.flatMap((branch) => (branch.properties[property].const !== undefined ? [branch.properties[property].const] : branch.properties[property].enum));
const sameSet = (left, right) => JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());
const workflowDefinitions = schemas['workflow-model.schema.json'].definitions;
const nodeKinds = kindsOf(workflowDefinitions.Node.oneOf, 'kind');
if (!sameSet(nodeKinds, supportedSuffixes('node-kind', 'wf.node.'))) fail(`workflow node kinds ${nodeKinds.join(',')} differ from profile supported node kinds`);
const edgeKinds = kindsOf(workflowDefinitions.Edge.oneOf, 'kind');
if (!sameSet(edgeKinds, supportedSuffixes('edge-kind', 'edge.'))) fail(`workflow edge kinds ${edgeKinds.join(',')} differ from profile supported edge kinds`);
const commonDefinitions = schemas['common.schema.json'].definitions;
const literalRefs = commonDefinitions.LiteralValue.oneOf.map((branch) => branch.$ref ?? fail('LiteralValue branches must reference named literal definitions'));
const literalTypes = kindsOf(
  literalRefs.map((ref) => commonDefinitions[ref.slice('#/definitions/'.length)] ?? fail(`unresolved literal ${ref}`)),
  'type',
);
const unsupportedLiterals = literalTypes.filter((type) => type !== 'null' && !selectors['data-types'].includes(type));
if (unsupportedLiterals.length > 0) fail(`literal types outside profile data types: ${unsupportedLiterals.join(',')}`);
// No narrowing: every supported data type has a typed literal, and decision outputs accept every literal plus a fact reference.
const missingLiterals = selectors['data-types'].filter((type) => !literalTypes.includes(type));
if (missingLiterals.length > 0) fail(`supported data types without a typed literal: ${missingLiterals.join(',')}`);
const outputRefs = schemas['decision-model.schema.json'].definitions.ConstantOrFact.oneOf.map((branch) => branch.$ref);
if (!sameSet(outputRefs, [...literalRefs.map((ref) => `common.schema.json${ref}`), '#/definitions/FactReference']))
  fail('ConstantOrFact must list every LiteralValue variant plus FactReference');
for (const entry of profile.constructs.filter((candidate) => candidate.status === 'excluded')) {
  if (entry.id.startsWith('dmn.hit.') && selectors['hit-policies'].includes(entry.id.slice('dmn.hit.'.length))) fail(`excluded construct accepted: ${entry.id}`);
  if (entry.id.startsWith('type.') && selectors['data-types'].includes(entry.id.slice('type.'.length))) fail(`excluded construct accepted: ${entry.id}`);
}

// ---- Derived artifacts -------------------------------------------------------------------------
// Build-time compilation from reviewed local schemas only: no remote refs, formats, coercion or custom code keywords.
const ajv = new Ajv({ strict: true, allErrors: true, discriminator: true, inlineRefs: false, code: { source: true, esm: true, lines: true } });
for (const file of schemaFiles) ajv.addSchema(schemas[file]);
const workflowId = schemas['workflow-model.schema.json'].$id;
const decisionId = schemas['decision-model.schema.json'].$id;
ajv.getSchema(workflowId);
ajv.getSchema(decisionId);
const portableValidators = `${standaloneCode(ajv, { validateWorkflowModel: workflowId, validateDecisionModel: decisionId })}\n`;
if (/\brequire\s*\(/.test(portableValidators) || /\bnode:/.test(portableValidators) || /^\s*import\s/m.test(portableValidators)) {
  fail('generated model validator contains a nonportable runtime import');
}

const banner = `/* Generated from the canonical model schema and the ${profile.profileId} profile. Do not edit; run npm run generate -w @moabualruz/rice-flow-model. */`;
// TypeScript declarations ignore pure conditionals (if/then/else and allOf members made only of them): they constrain
// values, not shapes, and json-schema-to-typescript would otherwise duplicate the parent type. Ajv keeps them.
const CONDITIONAL_KEYS = new Set(['if', 'then', 'else']);
/** Name maps (properties, definitions) hold user names such as a property called then; only schema positions are stripped. */
const NAME_MAPS = new Set(['properties', 'definitions']);
const withoutConditionals = (node) => {
  if (Array.isArray(node)) return node.map(withoutConditionals);
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (CONDITIONAL_KEYS.has(key)) continue;
    if (key === 'allOf' && Array.isArray(value) && value.every((member) => Object.keys(member).every((name) => CONDITIONAL_KEYS.has(name)))) continue;
    out[key] =
      NAME_MAPS.has(key) && value !== null && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, withoutConditionals(schema)]))
        : withoutConditionals(value);
  }
  return out;
};
const typeSchemas = Object.fromEntries(schemaFiles.map((file) => [file, withoutConditionals(schemas[file])]));
const resolvedText = Object.fromEntries(schemaFiles.map((file) => [file, JSON.stringify(typeSchemas[file])]));
const typeOptions = {
  cwd: schemaDir,
  bannerComment: banner,
  declareExternallyReferenced: true,
  maxItems: -1,
  style: { singleQuote: true },
  $refOptions: { resolve: { file: { order: 1, canRead: true, read: (file) => resolvedText[basename(file.url)] ?? fail(`unresolved schema ref ${file.url}`) } } },
};
const workflowTypes = await compile(structuredClone(typeSchemas['workflow-model.schema.json']), 'WorkflowModel', typeOptions);
const decisionTypes = await compile(structuredClone(typeSchemas['decision-model.schema.json']), 'DecisionModel', typeOptions);

const validatorDeclarations = [
  banner,
  "import type { WorkflowModel } from './workflow-model.js';",
  "import type { DecisionModel } from './decision-model.js';",
  '',
  'export interface ModelSchemaError {',
  '  readonly instancePath: string;',
  '  readonly schemaPath: string;',
  '  readonly keyword: string;',
  '  readonly params: Readonly<Record<string, unknown>>;',
  '  readonly message?: string;',
  '}',
  '',
  'export interface GeneratedModelValidator<T> {',
  '  (value: unknown): value is T;',
  '  errors?: ReadonlyArray<ModelSchemaError> | null;',
  '}',
  '',
  'export declare const validateWorkflowModel: GeneratedModelValidator<WorkflowModel>;',
  'export declare const validateDecisionModel: GeneratedModelValidator<DecisionModel>;',
  '',
].join('\n');

const boundEntries = profile.bounds.map((bound) => [bound.id, bound.value]);
// One definition of canonical model identity (common.schema.json StableId): API diagnostics and release references reuse it.
const stableIdSource = sources['common.schema.json'].definitions.StableId;
const stableIdBound = bounds.get(stableIdSource['x-rice-flow-bound']?.maxLength) ?? fail('StableId needs a maxLength profile directive');
const modelStableId = { pattern: stableIdSource.pattern, maxLength: stableIdBound.value };
const localEntries = LOCAL_BOUNDS.map((local) => [local.id, local.value]);
const profileInputs = JSON.stringify({
  profileId: profile.profileId,
  formatVersion: profile.formatVersion,
  configurationVersion: profile.configurationVersion,
  bounds: boundEntries,
  selectors,
  modelRoutes,
  evaluators: modelEvaluators,
});
const modelProfile = {
  id: profile.profileId,
  formatVersion: profile.formatVersion,
  configurationVersion: profile.configurationVersion,
  scope: profile.scope,
  inputsSha256: sha256(profileInputs),
};
const profileBoundsModule = [
  banner,
  `export const MODEL_PROFILE = Object.freeze(${JSON.stringify(modelProfile)});`,
  'export const MODEL_BOUNDS = Object.freeze({',
  ...boundEntries.map(([id, value]) => `  ${JSON.stringify(id)}: ${JSON.stringify(value)},`),
  '});',
  '/** Contract-local bounds pending profile adoption. */',
  `export const MODEL_LOCAL_BOUNDS = Object.freeze(${JSON.stringify(Object.fromEntries(localEntries))});`,
  `export const MODEL_ROUTES = Object.freeze(${JSON.stringify(modelRoutes)});`,
  '/** Canonical model StableId (common.schema.json): pattern source and profile length bound, shared with API ids. */',
  `export const MODEL_STABLE_ID = Object.freeze(${JSON.stringify(modelStableId)});`,
  '/** Pinned evaluator identities with their activation role (profile dmn.evaluator-identity). */',
  `export const MODEL_EVALUATORS = Object.freeze(${JSON.stringify(modelEvaluators)}.map((entry) => Object.freeze(entry)));`,
  '',
].join('\n');
const profileBoundsDeclarations = [
  banner,
  'export declare const MODEL_PROFILE: {',
  `  readonly id: ${JSON.stringify(profile.profileId)};`,
  `  readonly formatVersion: ${profile.formatVersion};`,
  `  readonly configurationVersion: ${profile.configurationVersion};`,
  '  readonly scope: string;',
  '  readonly inputsSha256: string;',
  '};',
  'export type ModelBoundId =',
  ...boundEntries.map(([id], index) => `  | ${JSON.stringify(id)}${index === boundEntries.length - 1 ? ';' : ''}`),
  'export declare const MODEL_BOUNDS: Readonly<Record<ModelBoundId, number>>;',
  'export declare const MODEL_LOCAL_BOUNDS: Readonly<Record<string, number>>;',
  'export declare const MODEL_ROUTES: {',
  '  readonly requiredRoutes: Readonly<Record<string, ReadonlyArray<string>>>;',
  '  readonly decisionOutcomes: { readonly required: ReadonlyArray<string>; readonly additional: ReadonlyArray<string> };',
  '};',
  `export type ModelEvaluatorRole = ${EVALUATOR_ROLES.map((role) => JSON.stringify(role)).join(' | ')};`,
  'export interface ModelEvaluatorIdentity {',
  '  readonly id: string;',
  '  readonly kind: string;',
  '  readonly version: string;',
  '  readonly role: ModelEvaluatorRole;',
  '}',
  'export declare const MODEL_EVALUATORS: ReadonlyArray<ModelEvaluatorIdentity>;',
  'export declare const MODEL_STABLE_ID: { readonly pattern: string; readonly maxLength: number };',
  '',
].join('\n');
const resolvedSchemas = `${JSON.stringify({ profile: modelProfile, localBounds: LOCAL_BOUNDS, notApplicable: NOT_APPLICABLE, bindings, schemas }, null, 2)}\n`;
// The profile document as a plain module: portable to every host and bundler (no JSON import attributes).
const profileDocumentModule = [banner, `const profileDocument = ${JSON.stringify(profile)};`, 'export default profileDocument;', ''].join('\n');
const profileDocumentDeclarations = [banner, 'declare const profileDocument: unknown;', 'export default profileDocument;', ''].join('\n');

const generated = [
  ['model-validators.js', portableValidators],
  ['model-validators.d.ts', validatorDeclarations],
  ['workflow-model.d.ts', workflowTypes],
  ['decision-model.d.ts', decisionTypes],
  ['profile-bounds.js', profileBoundsModule],
  ['profile-bounds.d.ts', profileBoundsDeclarations],
  ['resolved-model-schemas.json', resolvedSchemas],
  ['profile-document.js', profileDocumentModule],
  ['profile-document.d.ts', profileDocumentDeclarations],
];

const expectedNames = generated.map(([name]) => name).sort();
const existingNames = (await readdir(generatedDir).catch(() => [])).sort();
if (check) {
  if (JSON.stringify(existingNames) !== JSON.stringify(expectedNames)) {
    throw new Error(`Generated contract drift: artifact set ${existingNames.join(', ')} differs from ${expectedNames.join(', ')}`);
  }
  for (const [name, content] of generated) {
    if ((await readFile(resolve(generatedDir, name), 'utf8')) !== content) throw new Error(`Generated contract drift: generated/${name}`);
  }
} else {
  await mkdir(generatedDir, { recursive: true });
  for (const name of existingNames) if (!expectedNames.includes(name)) await rm(resolve(generatedDir, name));
  for (const [name, content] of generated) await writeFile(resolve(generatedDir, name), content);
}

console.log(
  JSON.stringify({
    status: 'passed',
    mode: check ? 'check' : 'generate',
    profile: { path: relative(root, profilePath), ...modelProfile },
    profileAlignment: {
      consistencyProblems: consistency.length,
      schemaHintsBound: profile.bounds.filter((bound) => bound.contractsHint !== undefined && hintSchemaFile(bound.contractsHint.path) !== undefined).length,
      jsonSchemaBindings: bindings.filter((binding) => binding.enforcement === 'json-schema').length,
      validatorBindings: bindings.filter((binding) => binding.enforcement === 'model-validator').map((binding) => binding.boundId),
      localBounds: LOCAL_BOUNDS.map(({ id, value }) => `${id}=${value}`),
      notApplicable: Object.keys(NOT_APPLICABLE),
      nonSchemaHints,
      nodeKinds,
      edgeKinds,
    },
    schemas: Object.fromEntries(schemaFiles.map((file) => [`schema/model/${file}`, sha256(JSON.stringify(sources[file]))])),
    artifacts: Object.fromEntries(generated.map(([name, content]) => [`generated/${name}`, sha256(content)])),
  }),
);
