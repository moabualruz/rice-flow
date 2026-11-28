// Authoring artifact: the editor state stored beside a canonical model (node positions, display labels, viewport,
// collapsed groups, decision column display and the source files a model was imported from). It never changes
// executable semantics or the semantic hash. A server that stores a draft and an editor that saves one validate the
// same shape with `validateAuthoringArtifact`; the editors add checks against the model they edit.
import type { ModelDiagnostic, ModelValidation } from './model/index.js';

export interface AuthoringPoint {
  readonly x: number;
  readonly y: number;
}

/** Workflow canvas layout, keyed by node id. */
export interface WorkflowPresentation {
  readonly positions: Readonly<Record<string, AuthoringPoint>>;
  readonly labels: Readonly<Record<string, string>>;
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly collapsed: ReadonlyArray<string>;
}

/** Decision table display state. It does not alter executable rule order or semantic identity. */
export interface DecisionPresentation {
  readonly revision: number;
  readonly labels: Readonly<Record<string, string>>;
  readonly hiddenColumns: ReadonlyArray<string>;
  readonly displaySort: 'semantic' | 'name';
}

/** One imported source document and the model elements it produced. */
export interface SourceMapping {
  readonly resource: string;
  readonly revision: string;
  readonly sha256: string;
  readonly nodeIds: ReadonlyArray<string>;
}

export interface AuthoringArtifact {
  readonly presentation: WorkflowPresentation | null;
  readonly sources: ReadonlyArray<SourceMapping>;
  readonly decisionPresentation?: DecisionPresentation;
}

/** Shape bounds of an artifact. Model-relative bounds (byte sizes, zoom range, known ids) belong to the editor. */
export const AUTHORING_BOUNDS = Object.freeze({
  maxTextChars: 256,
  maxMapEntries: 1000,
  maxListItems: 1000,
  maxSources: 256,
});

type Path = Array<string | number>;
type Problems = ModelDiagnostic[];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= AUTHORING_BOUNDS.maxTextChars;

function add(problems: Problems, path: Path, code: string, message: string) {
  problems.push({ path: [...path], code, message });
}

function exactKeys(value: Record<string, unknown>, required: ReadonlyArray<string>, optional: ReadonlyArray<string>, path: Path, problems: Problems) {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) add(problems, [...path, key], 'authoring.unknown-property', 'Unknown property.');
  }
  for (const key of required) if (!(key in value)) add(problems, [...path, key], 'authoring.missing-property', 'Required property is missing.');
}

function textList(value: unknown, path: Path, problems: Problems) {
  if (!Array.isArray(value)) return add(problems, path, 'authoring.type', 'Expected a list of text.');
  if (value.length > AUTHORING_BOUNDS.maxListItems) add(problems, path, 'authoring.presentation-bound', 'Too many items.');
  value.forEach((item, index) => {
    if (!isText(item)) add(problems, [...path, index], 'authoring.text', 'Expected text of 1 to 256 characters.');
  });
}

function boundedMap(value: unknown, path: Path, problems: Problems, entry: (item: unknown, path: Path) => void) {
  if (!isObject(value)) return add(problems, path, 'authoring.type', 'Expected an object.');
  const entries = Object.entries(value);
  if (entries.length > AUTHORING_BOUNDS.maxMapEntries) add(problems, path, 'authoring.presentation-bound', 'Too many entries.');
  for (const [key, item] of entries) entry(item, [...path, key]);
}

function labelEntry(problems: Problems) {
  return (item: unknown, path: Path) => {
    if (!isText(item)) add(problems, path, 'authoring.text', 'Expected text of 1 to 256 characters.');
  };
}

function workflowPresentation(value: unknown, path: Path, problems: Problems) {
  if (value === null) return;
  if (!isObject(value)) return add(problems, path, 'authoring.type', 'Expected a presentation object or null.');
  exactKeys(value, ['positions', 'labels', 'viewport', 'collapsed'], [], path, problems);
  boundedMap(value.positions, [...path, 'positions'], problems, (item, itemPath) => {
    if (!isObject(item)) return add(problems, itemPath, 'authoring.type', 'Expected a point.');
    exactKeys(item, ['x', 'y'], [], itemPath, problems);
    for (const axis of ['x', 'y'] as const) {
      if (axis in item && !finite(item[axis])) add(problems, [...itemPath, axis], 'authoring.finite-position', 'Expected a finite number.');
    }
  });
  boundedMap(value.labels, [...path, 'labels'], problems, labelEntry(problems));
  const viewport = value.viewport;
  if (!isObject(viewport)) add(problems, [...path, 'viewport'], 'authoring.type', 'Expected a viewport.');
  else {
    exactKeys(viewport, ['x', 'y', 'zoom'], [], [...path, 'viewport'], problems);
    for (const axis of ['x', 'y', 'zoom'] as const) {
      if (axis in viewport && !finite(viewport[axis])) add(problems, [...path, 'viewport', axis], 'authoring.finite-position', 'Expected a finite number.');
    }
    if (finite(viewport.zoom) && viewport.zoom <= 0) add(problems, [...path, 'viewport', 'zoom'], 'authoring.zoom', 'Zoom must be greater than zero.');
  }
  textList(value.collapsed, [...path, 'collapsed'], problems);
}

function decisionPresentation(value: unknown, path: Path, problems: Problems) {
  if (!isObject(value)) return add(problems, path, 'authoring.type', 'Expected a decision presentation.');
  exactKeys(value, ['revision', 'labels', 'hiddenColumns', 'displaySort'], [], path, problems);
  if ('revision' in value && !(Number.isSafeInteger(value.revision) && (value.revision as number) >= 0)) {
    add(problems, [...path, 'revision'], 'revision.non-negative', 'Expected a non-negative integer revision.');
  }
  boundedMap(value.labels, [...path, 'labels'], problems, labelEntry(problems));
  textList(value.hiddenColumns, [...path, 'hiddenColumns'], problems);
  if ('displaySort' in value && value.displaySort !== 'semantic' && value.displaySort !== 'name') {
    add(problems, [...path, 'displaySort'], 'authoring.display-sort', 'Expected semantic or name.');
  }
}

function sourceMappings(value: unknown, path: Path, problems: Problems) {
  if (!Array.isArray(value)) return add(problems, path, 'authoring.type', 'Expected a list of source mappings.');
  if (value.length > AUTHORING_BOUNDS.maxSources) add(problems, path, 'authoring.presentation-bound', 'Too many source mappings.');
  for (const [index, item] of value.entries()) {
    const itemPath = [...path, index];
    if (!isObject(item)) {
      add(problems, itemPath, 'authoring.type', 'Expected a source mapping.');
      continue;
    }
    exactKeys(item, ['resource', 'revision', 'sha256', 'nodeIds'], [], itemPath, problems);
    for (const key of ['resource', 'revision'] as const) {
      if (key in item && !isText(item[key])) add(problems, [...itemPath, key], 'authoring.text', 'Expected text of 1 to 256 characters.');
    }
    if ('sha256' in item && !(typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256))) {
      add(problems, [...itemPath, 'sha256'], 'digest.sha256', 'Expected a lowercase SHA-256 hex digest.');
    }
    textList(item.nodeIds, [...itemPath, 'nodeIds'], problems);
  }
}

/** Validate an authoring artifact. Excess properties are refused at every level, as the canonical model refuses them. */
export function validateAuthoringArtifact(value: unknown): ModelValidation<AuthoringArtifact> {
  const problems: Problems = [];
  if (!isObject(value)) add(problems, [], 'authoring.type', 'Expected an authoring artifact object.');
  else {
    exactKeys(value, ['presentation', 'sources'], ['decisionPresentation'], [], problems);
    if ('presentation' in value) workflowPresentation(value.presentation, ['presentation'], problems);
    sourceMappings(value.sources, ['sources'], problems);
    if ('decisionPresentation' in value) decisionPresentation(value.decisionPresentation, ['decisionPresentation'], problems);
  }
  return problems.length ? { status: 'invalid', diagnostics: problems } : { status: 'valid', model: value as AuthoringArtifact };
}
