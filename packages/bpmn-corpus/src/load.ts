// Loads and structurally validates the corpus: the clause registry, the provenance record and every case file. Loading
// fails closed: a missing corpus directory, an unknown clause, an unlicensed or unprovenanced case, a bad trace entry or a
// missing model file is an error, never a skipped case.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUnordered } from './match.js';
import {
  ALLOWED_LICENSES,
  type ClauseEntry,
  COMMAND_TYPES,
  type CorpusInput,
  ENGINE_OPTIONS,
  type ExecutionCase,
  INPUT_TYPES,
  type LoadedCase,
  TRANSITIONS,
  type TraceEntry,
} from './types.js';

export const CORPUS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'corpus');
export const CASE_SUFFIX = '.case.json';

export interface ProvenanceSource {
  readonly repository: string;
  readonly commit: string;
  readonly license: string;
  readonly licenseFile: string;
  readonly notice?: string;
  readonly files: Readonly<Record<string, { readonly sha256: string }>>;
}
export interface Provenance {
  readonly sources: Readonly<Record<string, ProvenanceSource>>;
}

export interface Corpus {
  readonly root: string;
  readonly clauses: readonly ClauseEntry[];
  readonly provenance: Provenance;
  readonly cases: readonly LoadedCase[];
}

export class CorpusError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`bpmn corpus invalid:\n  ${problems.join('\n  ')}`);
  }
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isIso = (value: unknown): boolean => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) && !Number.isNaN(Date.parse(value));

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

function checkTrace(entries: unknown, where: string, problems: string[]): void {
  if (!Array.isArray(entries)) {
    problems.push(`${where}: must be an array`);
    return;
  }
  for (const [index, entry] of entries.entries()) {
    const at = `${where}[${index}]`;
    if (!isObject(entry)) {
      problems.push(`${at}: must be an object`);
      continue;
    }
    if ('unordered' in entry) {
      if (!Array.isArray(entry.unordered) || entry.unordered.length < 2) problems.push(`${at}: unordered needs at least two branches`);
      else for (const [b, branch] of entry.unordered.entries()) checkTrace(branch, `${at}.unordered[${b}]`, problems);
    } else if ('transition' in entry) {
      if (typeof entry.element !== 'string' || !entry.element) problems.push(`${at}: element must be a non-empty string`);
      if (!TRANSITIONS.includes(entry.transition as never)) problems.push(`${at}: unknown transition ${String(entry.transition)}`);
      if (!Number.isInteger(entry.instance) || (entry.instance as number) < 1) problems.push(`${at}: instance must be an integer >= 1`);
      const extra = Object.keys(entry).filter((key) => !['element', 'transition', 'instance'].includes(key));
      if (extra.length) problems.push(`${at}: unknown fields ${extra.join(', ')}`);
    } else if ('command' in entry) {
      if (!COMMAND_TYPES.includes(entry.command as never)) problems.push(`${at}: unknown command ${String(entry.command)}`);
      if (!isObject(entry.match)) problems.push(`${at}: match must be an object`);
      const extra = Object.keys(entry).filter((key) => !['command', 'match'].includes(key));
      if (extra.length) problems.push(`${at}: unknown fields ${extra.join(', ')}`);
    } else problems.push(`${at}: not a trace entry`);
  }
}

const INPUT_FIELDS: Record<CorpusInput['type'], { required: string[]; optional: string[] }> = {
  start: { required: [], optional: ['variables', 'startEvent'] },
  jobCompleted: { required: ['element'], optional: ['instance', 'variables'] },
  jobFailed: { required: ['element', 'retries'], optional: ['instance', 'errorMessage'] },
  jobError: { required: ['element', 'errorCode'], optional: ['instance', 'variables'] },
  timerFired: { required: ['element'], optional: ['instance'] },
  message: { required: ['name'], optional: ['correlationKey', 'variables', 'expectDelivery'] },
  signal: { required: ['name'], optional: ['variables'] },
  userTaskCompleted: { required: ['element'], optional: ['instance', 'variables'] },
  decisionEvaluated: { required: ['element', 'result'], optional: ['instance'] },
  childCompleted: { required: ['element'], optional: ['instance', 'variables'] },
  childFailed: { required: ['element'], optional: ['instance', 'errorCode'] },
  setVariables: { required: ['variables'], optional: ['element'] },
  resolveIncident: { required: ['element'], optional: ['instance'] },
  cancel: { required: [], optional: [] },
  activateElements: { required: ['element', 'elements'], optional: ['instance', 'expectRejected'] },
};

function checkInputs(inputs: unknown, where: string, problems: string[]): void {
  if (!Array.isArray(inputs) || inputs.length === 0) return void problems.push(`${where}: must be a non-empty array`);
  for (const [index, input] of inputs.entries()) {
    const at = `${where}[${index}]`;
    if (!isObject(input) || !INPUT_TYPES.includes(input.type as never)) {
      problems.push(`${at}: unknown input type`);
      continue;
    }
    const spec = INPUT_FIELDS[input.type as CorpusInput['type']];
    for (const field of spec.required) if (!(field in input)) problems.push(`${at}: ${input.type} needs ${field}`);
    const extra = Object.keys(input).filter((key) => key !== 'type' && key !== 'now' && !spec.required.includes(key) && !spec.optional.includes(key));
    if (extra.length) problems.push(`${at}: unknown fields ${extra.join(', ')}`);
    if ('now' in input && !isIso(input.now)) problems.push(`${at}: now must be ISO 8601 UTC`);
    if ('instance' in input && (!Number.isInteger(input.instance) || (input.instance as number) < 1)) problems.push(`${at}: instance must be an integer >= 1`);
    if ('variables' in input && !isObject(input.variables)) problems.push(`${at}: variables must be an object`);
  }
  if (isObject(inputs[0]) && inputs[0].type !== 'start') problems.push(`${where}[0]: the first input must be start`);
}

const CASE_FIELDS = ['id', 'clause', 'title', 'bpmn', 'calledBpmn', 'dmn', 'clock', 'format', 'tags', 'options', 'inputs', 'expected', 'source'];

export function validateCase(raw: unknown, file: string, root: string, clauses: ReadonlyMap<string, ClauseEntry>, provenance: Provenance): string[] {
  const where = relative(root, file);
  const problems: string[] = [];
  if (!isObject(raw)) return [`${where}: not an object`];
  const extra = Object.keys(raw).filter((key) => !CASE_FIELDS.includes(key));
  if (extra.length) problems.push(`${where}: unknown fields ${extra.join(', ')}`);
  for (const field of ['id', 'clause', 'title', 'bpmn', 'clock']) if (typeof raw[field] !== 'string' || !raw[field]) problems.push(`${where}: ${field} must be a non-empty string`);
  if (typeof raw.clause === 'string' && !clauses.has(raw.clause)) problems.push(`${where}: clause ${raw.clause} is not in clauses.json`);
  if (typeof raw.id === 'string' && typeof raw.clause === 'string' && !raw.id.startsWith(`${raw.clause}/`)) problems.push(`${where}: id must start with ${raw.clause}/`);
  if (typeof raw.id === 'string' && !where.endsWith(`${raw.id.split('/').pop()}${CASE_SUFFIX}`)) problems.push(`${where}: file name must be the id slug plus ${CASE_SUFFIX}`);
  if (!isIso(raw.clock)) problems.push(`${where}: clock must be ISO 8601 UTC`);
  if ('format' in raw && raw.format !== 'bpmn' && raw.format !== 'camunda8') problems.push(`${where}: format must be bpmn or camunda8`);
  if ('options' in raw) {
    if (!isObject(raw.options)) problems.push(`${where}: options must be an object`);
    else {
      for (const [name, value] of Object.entries(raw.options)) {
        const allowed = (ENGINE_OPTIONS as Record<string, readonly string[]>)[name];
        if (!allowed) problems.push(`${where}: unknown option ${name}`);
        else if (!allowed.includes(value as string)) problems.push(`${where}: option ${name} must be one of ${allowed.join(', ')}`);
      }
    }
  }
  for (const field of ['calledBpmn', 'dmn', 'tags']) {
    if (field in raw && (!Array.isArray(raw[field]) || !(raw[field] as unknown[]).every((item) => typeof item === 'string')))
      problems.push(`${where}: ${field} must be a string array`);
  }
  for (const path of [raw.bpmn, ...((raw.calledBpmn as unknown[]) ?? []), ...((raw.dmn as unknown[]) ?? [])]) {
    if (typeof path === 'string' && !existsSync(resolve(dirname(file), path))) problems.push(`${where}: missing model file ${path}`);
  }
  checkInputs(raw.inputs, `${where}: inputs`, problems);
  checkTrace(raw.expected, `${where}: expected`, problems);
  if (Array.isArray(raw.expected) && raw.expected.length === 0) problems.push(`${where}: expected must not be empty`);
  const source = raw.source;
  if (!isObject(source)) problems.push(`${where}: source is required`);
  else {
    if (!ALLOWED_LICENSES.includes(source.license as never)) problems.push(`${where}: license ${String(source.license)} is not allowed`);
    if (source.origin === 'owned') {
      if (source.license !== 'Apache-2.0') problems.push(`${where}: owned cases are Apache-2.0`);
      if ('path' in source || 'modified' in source) problems.push(`${where}: owned cases carry no upstream path or modification note`);
    } else {
      const upstream = typeof source.origin === 'string' ? provenance.sources[source.origin] : undefined;
      if (!upstream) problems.push(`${where}: origin ${String(source.origin)} is not in PROVENANCE.json`);
      else {
        if (upstream.license !== source.license) problems.push(`${where}: license ${String(source.license)} differs from provenance ${upstream.license}`);
        if (typeof source.path !== 'string' || !upstream.files[source.path]) problems.push(`${where}: path ${String(source.path)} is not recorded for ${source.origin}`);
        if (typeof source.modified !== 'string' || !source.modified) problems.push(`${where}: adapted cases describe their modification`);
      }
    }
  }
  return problems;
}

function checkProvenance(provenance: unknown, root: string): string[] {
  if (!isObject(provenance) || !isObject(provenance.sources)) return ['PROVENANCE.json: sources must be an object'];
  const problems: string[] = [];
  for (const [key, source] of Object.entries(provenance.sources)) {
    if (!isObject(source)) {
      problems.push(`PROVENANCE.json: ${key} must be an object`);
      continue;
    }
    if (!ALLOWED_LICENSES.includes(source.license as never)) problems.push(`PROVENANCE.json: ${key} license ${String(source.license)} is not allowed`);
    if (typeof source.repository !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(source.repository))
      problems.push(`PROVENANCE.json: ${key} repository must be a GitHub URL`);
    if (typeof source.commit !== 'string' || !/^[0-9a-f]{40}$/.test(source.commit)) problems.push(`PROVENANCE.json: ${key} commit must be a full sha`);
    if (typeof source.licenseFile !== 'string' || !existsSync(join(root, source.licenseFile)))
      problems.push(`PROVENANCE.json: ${key} license text ${String(source.licenseFile)} is missing`);
    if (source.notice !== undefined && (typeof source.notice !== 'string' || !existsSync(join(root, source.notice))))
      problems.push(`PROVENANCE.json: ${key} NOTICE ${String(source.notice)} is missing`);
    if (!isObject(source.files) || Object.keys(source.files).length === 0) problems.push(`PROVENANCE.json: ${key} lists no files`);
    else {
      for (const [path, file] of Object.entries(source.files)) {
        if (!isObject(file) || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) problems.push(`PROVENANCE.json: ${key} ${path} needs a sha256`);
      }
    }
  }
  return problems;
}

function checkClauses(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return ['clauses.json: must be a non-empty array'];
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const clause of raw) {
    if (!isObject(clause) || typeof clause.id !== 'string' || typeof clause.title !== 'string') {
      problems.push(`clauses.json: entry ${JSON.stringify(clause)} needs id and title`);
      continue;
    }
    if (ids.has(clause.id)) problems.push(`clauses.json: duplicate ${clause.id}`);
    ids.add(clause.id);
    if (!Array.isArray(clause.tags) || clause.tags.length === 0) problems.push(`clauses.json: ${clause.id} needs tags`);
    if (clause.status !== 'required' && clause.status !== 'owner-question') problems.push(`clauses.json: ${clause.id} status must be required or owner-question`);
    if (clause.status === 'owner-question' && typeof clause.note !== 'string') problems.push(`clauses.json: ${clause.id} owner-question needs a note`);
  }
  return problems;
}

/** Loads the corpus at `root`; throws `CorpusError` listing every problem at once. */
export function loadCorpus(root: string = CORPUS_DIR): Corpus {
  if (!existsSync(join(root, 'clauses.json'))) throw new CorpusError([`corpus missing at ${root}`]);
  const rawClauses = readJson(join(root, 'clauses.json'));
  const rawProvenance = readJson(join(root, 'PROVENANCE.json'));
  const problems = [...checkClauses(rawClauses), ...checkProvenance(rawProvenance, root)];
  if (problems.length) throw new CorpusError(problems);
  const clauses = rawClauses as ClauseEntry[];
  const provenance = rawProvenance as Provenance;
  const byId = new Map(clauses.map((clause) => [clause.id, clause]));
  const cases: LoadedCase[] = [];
  const ids = new Set<string>();
  const files = existsSync(join(root, 'cases')) ? walk(join(root, 'cases')).filter((file) => file.endsWith(CASE_SUFFIX)) : [];
  if (files.length === 0) problems.push('no cases found');
  for (const file of files) {
    const raw = readJson(file);
    const found = validateCase(raw, file, root, byId, provenance);
    problems.push(...found);
    if (found.length) continue;
    const testCase = raw as ExecutionCase;
    if (ids.has(testCase.id)) problems.push(`${relative(root, file)}: duplicate id ${testCase.id}`);
    ids.add(testCase.id);
    const base = dirname(file);
    cases.push({
      ...testCase,
      file,
      bpmnPath: resolve(base, testCase.bpmn),
      calledBpmnPaths: (testCase.calledBpmn ?? []).map((path) => resolve(base, path)),
      dmnPaths: (testCase.dmn ?? []).map((path) => resolve(base, path)),
      effectiveTags: testCase.tags ?? byId.get(testCase.clause)?.tags ?? [],
    });
  }
  if (problems.length) throw new CorpusError(problems);
  return { root, clauses, provenance, cases };
}

/** Every element id a case names in its inputs or expected trace (for model cross-checks). */
export function referencedElements(testCase: ExecutionCase): string[] {
  const ids = new Set<string>();
  const visit = (entries: readonly TraceEntry[]): void => {
    for (const entry of entries) {
      if (isUnordered(entry)) entry.unordered.forEach(visit);
      else if ('transition' in entry) ids.add(entry.element);
      else if (typeof entry.match.element === 'string') ids.add(entry.match.element);
    }
  };
  visit(testCase.expected);
  for (const input of testCase.inputs) {
    if ('element' in input && typeof input.element === 'string') ids.add(input.element);
    if (input.type === 'start' && input.startEvent) ids.add(input.startEvent);
    if (input.type === 'activateElements') for (const id of input.elements) ids.add(id);
  }
  return [...ids];
}
