// Measured third-party candidate: @floken-io/dmn 0.0.3 with @floken-io/feel 0.0.4. Loaded only inside a
// worker that was started for a Floken engine identity. Two shapes:
//  - FLOKEN_GUARDED_CORE: a TableCore behind every owned guard (profile validation, strict facts,
//    unknown routing, UTC instants, decision-by-decision evaluation with validated dependency
//    outputs, worker isolation). Floken only sees regenerated, validated profile XML.
//  - rawDecide: the unguarded installed closure on original XML, for the formal conformance receipt.
import { decide, evaluateDecision, indexModel, readDmn } from '@floken-io/dmn';
import { dateTimeValue, dateValue, durationValue, timeValue } from '@floken-io/feel/temporal';
import { type ExportResult, exportDmnXml } from '../dmn-export.js';
import type { BoundedRelease, DecisionTable, Diagnostic, FieldType, TableCore, TableEnvironment, TableResult, Value } from '../types.js';

const exports = new WeakMap<BoundedRelease, ExportResult>();
const generated = (release: BoundedRelease): ExportResult => {
  let result = exports.get(release);
  if (result === undefined) {
    result = exportDmnXml(release, { encoding: 'engine' });
    exports.set(release, result);
  }
  return result;
};

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

function toFloken(value: Value): unknown {
  switch (value.t) {
    case 'null':
      return null;
    case 'boolean':
    case 'string':
      return value.v;
    case 'integer':
      return Number(value.v);
    case 'money':
      return Number(value.minor);
    case 'local-date':
      return dateValue(value.v);
    case 'instant':
      return dateTimeValue(value.iso);
  }
}

function fromFloken(raw: unknown, type: FieldType, currency: string | undefined): Value | null {
  if (raw === null || raw === undefined) return { t: 'null' };
  switch (type.kind) {
    case 'boolean':
      return typeof raw === 'boolean' ? { t: 'boolean', v: raw } : null;
    case 'string':
    case 'enum':
    case 'time-zone':
      return typeof raw === 'string' ? { t: 'string', v: raw } : null;
    case 'integer':
      return typeof raw === 'number' && Number.isSafeInteger(raw) ? { t: 'integer', v: BigInt(raw) } : null;
    case 'money':
      return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && currency !== undefined ? { t: 'money', currency, minor: BigInt(raw) } : null;
    case 'local-date':
      return isRecord(raw) && raw.__feelTemporal === true && raw.kind === 'date' ? { t: 'local-date', v: String(raw.iso) } : null;
    case 'instant': {
      if (!isRecord(raw) || raw.__feelTemporal !== true || raw.kind !== 'dateTime') return null;
      const ms = Date.parse(String(raw.iso));
      return Number.isFinite(ms) ? { t: 'instant', ms, iso: new Date(ms).toISOString() } : null;
    }
  }
}

function contextEntry(raw: unknown, name: string): unknown {
  if (isRecord(raw) && raw.__feelContext === true && raw.entries instanceof Map) return raw.entries.get(name);
  if (isRecord(raw)) return raw[name];
  return undefined;
}

function setPath(target: Record<string, unknown>, path: ReadonlyArray<string>, value: unknown) {
  let node = target;
  path.slice(0, -1).forEach((segment) => {
    if (!isRecord(node[segment])) node[segment] = {};
    node = node[segment] as Record<string, unknown>;
  });
  node[path[path.length - 1] as string] = value;
}

const STRICT_DIAGNOSTICS = /TYPE_MISMATCH|NO_VARIABLE|NO_PROPERTY|TYPE_CONSTRAINT/;

export const FLOKEN_GUARDED_CORE: TableCore = {
  evaluateTable(release, table, env: TableEnvironment): TableResult {
    const exported = generated(release);
    const name = exported.decisionNames.get(table.id) as string;
    const error = (code: string, message: string, matchedRules?: ReadonlyArray<string>): TableResult => ({
      status: 'error',
      diagnostics: [{ code, severity: 'error', message, decisionId: table.id }],
      ...(matchedRules ? { matchedRules } : {}),
    });
    // Guard: money columns compare within the column currency before minor units reach the engine.
    for (const column of table.columns) {
      const value = env.resolve(column.ref);
      if (column.type.kind === 'money' && value !== 'absent' && value.t === 'money' && column.type.currency !== undefined && value.currency !== column.type.currency) {
        return error('money.currency-mismatch', 'Money values in different currencies cannot be compared');
      }
    }
    // Facts: every declared input the release knows (absent optional facts are omitted), plus the
    // already validated outputs of required decisions under their generated names.
    const facts: Record<string, unknown> = {};
    for (const input of release.inputs) {
      const value = env.resolve({ kind: 'input', input: input.name });
      if (value !== 'absent') setPath(facts, input.path, toFloken(value));
    }
    const dependencies = new Set<string>(table.requires);
    for (const column of table.columns) if (column.ref.kind === 'decision') dependencies.add(column.ref.decision);
    for (const rule of [
      ...table.rules.flatMap((r) => [
        ...r.outputs,
        ...r.cells.flatMap((c) => (c.kind === 'tests' ? c.tests.flatMap((t) => (t.op === 'range' ? [t.low, t.high] : [t.operand])) : [])),
      ]),
      ...(table.defaults ?? []),
    ]) {
      if (rule.kind === 'ref' && rule.ref.kind === 'decision') dependencies.add(rule.ref.decision);
    }
    for (const dependency of dependencies) {
      const decision = release.decisions.find((d) => d.id === dependency) as DecisionTable;
      const dependencyName = exported.decisionNames.get(dependency) as string;
      const values = decision.outputs.map((output) => env.resolve({ kind: 'decision', decision: dependency, output: decision.outputs.length === 1 ? null : output.name }));
      if (values.some((v) => v === 'absent')) return error('floken.dependency', 'A dependency output is unavailable');
      facts[dependencyName] =
        decision.outputs.length === 1 ? toFloken(values[0] as Value) : Object.fromEntries(decision.outputs.map((o, i) => [o.name, toFloken(values[i] as Value)]));
    }
    let result: ReturnType<typeof decide>;
    try {
      result = decide(exported.xml, name, facts);
    } catch (thrown) {
      const code = isRecord(thrown) && typeof thrown.code === 'string' ? thrown.code : 'UNKNOWN';
      const details = isRecord(thrown) && isRecord(thrown.details) ? thrown.details : {};
      const matched = Array.isArray(details.matchedRules) ? details.matchedRules.map(String) : undefined;
      if (code === 'DMN_EVAL_HIT_POLICY' && matched !== undefined && matched.length > 1) return { status: 'conflict', matchedRules: matched };
      return error(`floken.${code}`, `Engine raised ${code}`, matched);
    }
    const entry = result.trace.find((t) => t.id === name || t.name === name) ?? result.trace.find((t) => Array.isArray(t.matchedRules));
    const matched = (entry?.matchedRules ?? []).map(String);
    const strict = result.diagnostics.filter((d) => STRICT_DIAGNOSTICS.test(String(d.code)));
    if (strict.length > 0) return error(`floken.${String(strict[0]?.code)}`, `Engine reported ${String(strict[0]?.code)} on validated inputs`, matched);
    const currencies = exported.outputCurrencies.get(table.id) ?? new Map<string, string>();
    // A money fact output carries the currency of the referenced fact (minor units alone cross the engine).
    const chosen = matched.length === 0 ? table.defaults : (table.rules.find((r) => r.id === matched[0])?.outputs ?? null);
    const outputCurrency = (index: number, name: string): string | undefined => {
      const operand = chosen?.[index];
      if (operand?.kind === 'ref') {
        const v = env.resolve(operand.ref);
        return v !== 'absent' && v.t === 'money' ? v.currency : undefined;
      }
      return currencies.get(name);
    };
    const outputs: Value[] = [];
    for (const [index, column] of table.outputs.entries()) {
      // Engine encoding: single-output tables return the bare value, multi-output tables a context.
      const context = contextEntry(result.value, column.name);
      const raw = table.outputs.length === 1 ? result.value : context;
      const value = fromFloken(raw, column.type, outputCurrency(index, column.name));
      if (value === null) return error('floken.output-type', `Engine output ${column.name} does not decode to its declared type`, matched);
      outputs[index] = value;
    }
    if (matched.length === 0) return table.defaults === null ? { status: 'no-match' } : { status: 'default', outputs };
    if (table.hitPolicy === 'UNIQUE' && matched.length > 1) return { status: 'conflict', matchedRules: matched };
    return { status: 'decided', matchedRules: matched, selectedRule: matched[0] as string, outputs };
  },
};

/** TCK-style typed input as decoded from test XML; temporal values are rebuilt inside the worker. */
export type RawInput =
  | { readonly k: 'null' }
  | { readonly k: 'value'; readonly t: string; readonly s: string }
  | { readonly k: 'list'; readonly items: ReadonlyArray<RawInput> }
  | { readonly k: 'context'; readonly entries: ReadonlyArray<readonly [string, RawInput]> };

const NUMERIC = new Set(['decimal', 'double', 'integer', 'int', 'long', 'float', 'short']);
function rawToJs(input: RawInput): unknown {
  switch (input.k) {
    case 'null':
      return null;
    case 'list':
      return input.items.map(rawToJs);
    case 'context':
      return Object.fromEntries(input.entries.map(([k, v]) => [k, rawToJs(v)]));
    case 'value': {
      const text = input.s;
      if (NUMERIC.has(input.t)) return Number(text);
      if (input.t === 'boolean') return text.trim() === 'true';
      if (input.t === 'date') return dateValue(text.trim());
      if (input.t === 'dateTime') return dateTimeValue(text.trim());
      if (input.t === 'time') return timeValue(text.trim());
      if (input.t === 'duration' || input.t === 'dayTimeDuration' || input.t === 'yearMonthDuration') return durationValue(text.trim());
      return text;
    }
  }
}

/** Plain, structured-clone-safe rendering of an engine value for receipts. */
export function renderValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return { __truncated: true };
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { __number: String(value) };
  if (typeof value === 'bigint') return { __bigint: value.toString() };
  if (typeof value === 'function') return { __function: true };
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => renderValue(v, depth + 1));
  const record = value as Record<string, unknown>;
  if (record.__feelTemporal === true) return { __temporal: String(record.kind), iso: String(record.iso) };
  if (record.__feelContext === true && record.entries instanceof Map) return Object.fromEntries([...record.entries].map(([k, v]) => [String(k), renderValue(v, depth + 1)]));
  if (record.__feelRange === true || ('start' in record && 'end' in record && 'startIncluded' in record)) return { __range: true };
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, renderValue(v, depth + 1)]));
}

export interface RawOutcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly errorCode?: string;
  readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly severity: string }>;
  readonly matchedRules?: ReadonlyArray<string>;
}

const rawModels = new Map<
  string,
  { definitions: ReturnType<typeof readDmn>['definitions']; index: ReturnType<typeof indexModel>; diagnostics: ReturnType<typeof readDmn>['diagnostics'] }
>();

/** Unguarded installed closure on the original XML (formal receipt only; never an activation path). */
export function rawDecide(xml: string, decision: string, inputs: ReadonlyArray<readonly [string, RawInput]> | { readonly facts: Record<string, unknown> }): RawOutcome {
  const facts = 'facts' in inputs ? inputs.facts : Object.fromEntries(inputs.map(([k, v]) => [k, rawToJs(v)]));
  try {
    // decide() is readDmn() + evaluateDecision(); the parsed model is cached per worker so large corpus
    // models are parsed once (the candidate's parser is super-linear), with read diagnostics merged back.
    let model = rawModels.get(xml);
    if (model === undefined) {
      const read = readDmn(xml);
      model = { definitions: read.definitions, index: indexModel(read.definitions), diagnostics: read.diagnostics };
      rawModels.set(xml, model);
      if (rawModels.size > 16) rawModels.delete(rawModels.keys().next().value as string);
    }
    const evaluated = evaluateDecision(model.definitions, decision, facts, { index: model.index });
    const result = { ...evaluated, diagnostics: [...model.diagnostics, ...evaluated.diagnostics] };
    return {
      ok: true,
      value: renderValue(result.value),
      diagnostics: result.diagnostics.map((d) => ({ code: String(d.code), severity: String(d.severity) })),
      matchedRules: result.trace.flatMap((t) => (Array.isArray(t.matchedRules) ? t.matchedRules.map(String) : [])),
    };
  } catch (thrown) {
    return { ok: false, errorCode: isRecord(thrown) && typeof thrown.code === 'string' ? thrown.code : isRecord(thrown) ? String(thrown.name) : 'thrown', diagnostics: [] };
  }
}

export type { Diagnostic };
