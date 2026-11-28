// Canonical contracts model -> bounded release. The contracts validator (schema plus identity, typing,
// enum-membership and currency rules) runs first; this module adds what the contract leaves to the
// evaluator: complete rule rows, every output assigned, authored outcome values, the exact evaluator pin,
// one currency per money column for comparison, and the structured-test to cell mapping.
import { parseInstant, validateDecisionModel } from '@moabualruz/rice-flow-model';
import { isSupportedZone } from './facts.js';
import { AUTHORED_OUTCOMES, isOutcomeColumn, outcomeColumnProblem, PROFILE } from './profile.js';
import type {
  BoundedRelease,
  Cell,
  Column,
  DecisionTable,
  Diagnostic,
  EvaluatorPin,
  FieldType,
  InputDecl,
  Operand,
  OutputColumn,
  Positive,
  Ref,
  Rule,
  ScalarKind,
  Value,
} from './types.js';

// Structural view of rice-flow.decision-model/1 (kept local so generator revisions cannot change semantics silently).
type Literal =
  | { readonly type: 'string' | 'enum' | 'time-zone' | 'local-date' | 'instant'; readonly value: string }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'integer'; readonly value: number }
  | { readonly type: 'money-exact-decimal'; readonly value: { readonly currency: string; readonly minorUnits: number } }
  | { readonly type: 'null' };
type FactRef = { readonly type: 'fact'; readonly input: string };
type ConstantOrFact = Literal | FactRef;
type Test =
  | { readonly op: 'any' | 'is-null' }
  | { readonly op: 'eq' | 'ne'; readonly value: ConstantOrFact }
  | { readonly op: 'in' | 'not-in'; readonly values: ReadonlyArray<Literal> }
  | { readonly op: 'lt' | 'le' | 'gt' | 'ge'; readonly value: Literal }
  | { readonly op: 'between' | 'not-between'; readonly min: Literal; readonly max: Literal; readonly inclusive: boolean };
type InputColumn = string | { readonly name: string; readonly decision: string; readonly output: string };
interface Declared {
  readonly type: string;
  readonly values?: ReadonlyArray<string>;
}
interface Model {
  readonly modelId: string;
  readonly evaluator: { readonly id: string; readonly kind: string; readonly version: string };
  readonly inputs: ReadonlyArray<
    Declared & { readonly name: string; readonly factPath: string; readonly required: boolean; readonly nullable: boolean; readonly unknown?: 'hold' | 'deny' | 'error' }
  >;
  readonly decisions: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly hitPolicy: string;
    readonly inputs: ReadonlyArray<InputColumn>;
    readonly outputs: ReadonlyArray<Declared & { readonly id: string }>;
    readonly rules: ReadonlyArray<{
      readonly id: string;
      readonly when: ReadonlyArray<{ readonly input: string; readonly test: Test }>;
      readonly then: ReadonlyArray<{ readonly output: string; readonly value: ConstantOrFact }>;
    }>;
    readonly noMatch: { readonly kind: 'hold' } | { readonly kind: 'default'; readonly then: ReadonlyArray<{ readonly output: string; readonly value: ConstantOrFact }> };
    readonly requires: ReadonlyArray<string>;
  }>;
}

export type CompileResult =
  | { readonly status: 'valid'; readonly release: BoundedRelease; readonly notices: ReadonlyArray<Diagnostic> }
  | { readonly status: 'rejected'; readonly diagnostics: ReadonlyArray<Diagnostic> };

const KIND: Record<string, ScalarKind> = {
  boolean: 'boolean',
  string: 'string',
  enum: 'enum',
  integer: 'integer',
  'money-exact-decimal': 'money',
  instant: 'instant',
  'local-date': 'local-date',
  'time-zone': 'time-zone',
};
const ORDERED: ReadonlySet<ScalarKind> = new Set(['integer', 'money', 'local-date', 'instant']);

const fieldType = (declared: Declared): FieldType =>
  declared.values === undefined ? { kind: KIND[declared.type] as ScalarKind } : { kind: KIND[declared.type] as ScalarKind, allowed: [...declared.values] };

function literal(value: Literal): Value {
  switch (value.type) {
    case 'string':
    case 'enum':
    case 'time-zone':
      return { t: 'string', v: value.value };
    case 'boolean':
      return { t: 'boolean', v: value.value };
    case 'integer':
      return { t: 'integer', v: BigInt(value.value) };
    case 'money-exact-decimal':
      return { t: 'money', currency: value.value.currency, minor: BigInt(value.value.minorUnits) };
    case 'local-date':
      return { t: 'local-date', v: value.value };
    case 'instant': {
      const ms = parseInstant(value.value) as number;
      return { t: 'instant', ms, iso: new Date(ms).toISOString() };
    }
    case 'null':
      return { t: 'null' };
  }
}

const literalKind = (value: Literal): ScalarKind | 'null' => (value.type === 'null' ? 'null' : (KIND[value.type] as ScalarKind));

/**
 * Validates and compiles a canonical decision model for the given evaluator pin. A model pinned to any
 * other evaluator identity (id, kind or version) is rejected: evaluator substitution is never silent.
 */
export function compileDecisionModel(raw: unknown, evaluator: EvaluatorPin): CompileResult {
  const validation = validateDecisionModel(raw);
  if (validation.status === 'invalid') {
    return {
      status: 'rejected',
      diagnostics: validation.diagnostics.map((d) => ({
        code: d.code,
        severity: 'error',
        message: d.message,
        path: d.path,
        ...(d.decisionId ? { decisionId: d.decisionId } : {}),
        ...(d.ruleId ? { ruleId: d.ruleId } : {}),
      })),
    };
  }
  const model = validation.model as unknown as Model;
  const diagnostics: Diagnostic[] = [];
  const reject = (code: string, message: string, extra: Partial<Diagnostic> = {}) => diagnostics.push({ code, severity: 'error', message, ...extra });
  const pin = model.evaluator;
  if (pin.id !== evaluator.id || pin.kind !== evaluator.kind || pin.version !== evaluator.version) {
    reject('release.evaluator-mismatch', `Model pins ${pin.id} ${pin.kind} ${pin.version} but this evaluator is ${evaluator.id} ${evaluator.kind} ${evaluator.version}`);
  }

  const inputs: InputDecl[] = model.inputs.map((input) => ({
    name: input.name,
    path: input.factPath.split('.'),
    type: fieldType(input),
    required: input.required,
    nullable: input.nullable,
    unknown: input.required ? (input.unknown ?? 'hold') : null,
  }));
  const paths = inputs.map((input) => input.path.join('.'));
  paths.forEach((path, index) => {
    if (paths.some((other, j) => j !== index && (other === path || other.startsWith(`${path}.`))))
      reject('identity.fact-path-conflict', `Fact path ${path} collides with another declared fact path`, { input: (inputs[index] as InputDecl).name });
  });
  const inputType = new Map(inputs.map((input) => [input.name, input.type]));
  const outputsOf = new Map(model.decisions.map((d) => [d.id, new Map(d.outputs.map((o) => [o.id, fieldType(o)]))]));

  const decisions: DecisionTable[] = model.decisions.map((decision) => {
    const at = { decisionId: decision.id };
    // Columns: declared inputs, or outputs of required decisions (data flow along requires).
    const columnInfo = decision.inputs.map((column): { name: string; ref: Ref; type: FieldType } => {
      if (typeof column === 'string') return { name: column, ref: { kind: 'input', input: column }, type: inputType.get(column) as FieldType };
      return {
        name: column.name,
        ref: { kind: 'decision', decision: column.decision, output: column.output },
        type: outputsOf.get(column.decision)?.get(column.output) as FieldType,
      };
    });
    // One currency per money column, fixed by its literals (the contract rejects mixed currencies).
    const currencies = new Map<string, string>();
    const note = (column: string, value: ConstantOrFact) => {
      if (value.type === 'money-exact-decimal') currencies.set(column, value.value.currency);
    };
    for (const rule of decision.rules)
      for (const entry of rule.when) {
        const test = entry.test;
        if ('value' in test) note(entry.input, test.value);
        if ('values' in test)
          test.values.forEach((v) => {
            note(entry.input, v);
          });
        if ('min' in test) {
          note(entry.input, test.min);
          note(entry.input, test.max);
        }
      }
    const columns: Column[] = columnInfo.map((c) => ({
      id: c.name,
      ref: c.ref,
      type: currencies.has(c.name) ? { ...c.type, currency: currencies.get(c.name) as string } : c.type,
    }));
    const outputs: OutputColumn[] = decision.outputs.map((output) => ({ id: output.id, name: output.id, type: fieldType(output) }));
    const problem = outcomeColumnProblem(outputs);
    if (problem !== null) reject(problem.code, problem.message, at);
    const outcome = decision.outputs.find((output) => isOutcomeColumn({ id: output.id, name: output.id }));
    if (outcome !== undefined && (outcome.type !== 'enum' || (outcome.values ?? []).some((v) => !(AUTHORED_OUTCOMES as ReadonlyArray<string>).includes(v)))) {
      reject('outcome.invalid', `The outcome output must be an enum whose values are authored dispositions (${AUTHORED_OUTCOMES.join(', ')})`, at);
    }

    const operand = (value: ConstantOrFact, expected: FieldType, extra: Partial<Diagnostic>): Operand => {
      if (value.type === 'fact') {
        const factType = inputType.get(value.input);
        if (factType === undefined || factType.kind !== expected.kind) reject('type.mismatch', `Fact ${value.input} does not have the expected type`, extra);
        return { kind: 'ref', ref: { kind: 'input', input: value.input } };
      }
      const kind = literalKind(value);
      if (kind !== 'null' && kind !== expected.kind) reject('type.mismatch', `Literal type ${kind} differs from declared type ${expected.kind}`, extra);
      if (value.type === 'time-zone' && !isSupportedZone(value.value)) reject('value.zone', 'Unknown or unsupported IANA time zone literal', extra);
      return { kind: 'literal', value: literal(value) };
    };
    const ordered = (column: Column, op: string, extra: Partial<Diagnostic>) => {
      if (!ORDERED.has(column.type.kind)) reject('feel.order-unsupported-type', `Order test ${op} on a ${column.type.kind} column is outside the profile`, extra);
    };
    const nonNull = (value: Literal, extra: Partial<Diagnostic>) => {
      if (value.type === 'null') reject('feel.null-endpoint', 'Order and range operands are non-null', extra);
    };
    const cellOf = (test: Test, column: Column, extra: Partial<Diagnostic>): Cell => {
      const tests = (negated: boolean, list: Positive[]): Cell => ({ kind: 'tests', negated, tests: list });
      switch (test.op) {
        case 'any':
          return { kind: 'any' };
        case 'is-null':
          return tests(false, [{ op: 'eq', operand: { kind: 'literal', value: { t: 'null' } } }]);
        case 'eq':
        case 'ne':
          return tests(test.op === 'ne', [{ op: 'eq', operand: operand(test.value, column.type, extra) }]);
        case 'in':
        case 'not-in':
          return tests(
            test.op === 'not-in',
            test.values.map((v): Positive => ({ op: 'eq', operand: operand(v, column.type, extra) })),
          );
        case 'between':
        case 'not-between':
          ordered(column, test.op, extra);
          nonNull(test.min, extra);
          nonNull(test.max, extra);
          return tests(test.op === 'not-between', [
            { op: 'range', low: operand(test.min, column.type, extra), high: operand(test.max, column.type, extra), lowClosed: test.inclusive, highClosed: test.inclusive },
          ]);
        default:
          ordered(column, test.op, extra);
          nonNull(test.value, extra);
          return tests(false, [{ op: test.op, operand: operand(test.value, column.type, extra) }]);
      }
    };
    const assignments = (list: ReadonlyArray<{ output: string; value: ConstantOrFact }>, extra: Partial<Diagnostic>): Operand[] => {
      if (list.length !== outputs.length || outputs.some((o) => !list.some((a) => a.output === o.id)))
        reject('rule.output-count', 'Every output must be assigned exactly once', extra);
      return outputs.map((o) => {
        const assigned = list.find((a) => a.output === o.id);
        return assigned === undefined ? { kind: 'literal', value: { t: 'null' } } : operand(assigned.value, o.type, extra);
      });
    };
    const rules: Rule[] = decision.rules.map((rule) => {
      const extra = { ...at, ruleId: rule.id };
      if (rule.when.length !== columns.length || columns.some((c) => rule.when.filter((w) => w.input === c.id).length !== 1))
        reject('rule.entry-count', 'Every rule tests each input column exactly once (use any for -)', extra);
      const cells = columns.map((column) => {
        const entry = rule.when.find((w) => w.input === column.id);
        return entry === undefined ? ({ kind: 'any' } as Cell) : cellOf(entry.test, column, extra);
      });
      return { id: rule.id, cells, outputs: assignments(rule.then, extra) };
    });
    const defaults = decision.noMatch.kind === 'default' ? assignments(decision.noMatch.then, at) : null;
    return {
      id: decision.id,
      name: decision.name,
      hitPolicy: decision.hitPolicy as 'UNIQUE' | 'FIRST',
      columns,
      outputs,
      scalarResult: false,
      rules,
      defaults,
      requires: [...decision.requires],
    };
  });

  const order: string[] = [];
  const seen = new Set<string>();
  const byId = new Map(model.decisions.map((d) => [d.id, d]));
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    byId.get(id)?.requires.forEach(visit);
    order.push(id);
  };
  for (const d of model.decisions) visit(d.id);
  if (diagnostics.length > 0) return { status: 'rejected', diagnostics };
  const release: BoundedRelease = {
    format: 'rice-flow-bounded-release/1',
    profile: PROFILE,
    source: 'canonical',
    modelId: model.modelId,
    evaluator: { id: pin.id, kind: pin.kind, version: pin.version },
    inputs,
    decisions,
    order,
  };
  return { status: 'valid', release, notices: [] };
}
