// Release evaluation: dependency order, the unknown-fact rule, hit policies and the outcome mapping.
// The orchestration is shared by every engine; only TableCore.evaluateTable differs between the owned
// bounded core (below) and the measured third-party core. Synchronous and pure: callers run it inside
// the worker boundary (boundary/worker.ts), never on a request thread.

import { type FactSlot, type SanitizedFacts, validateFacts } from './facts.js';
import { AUTHORED_OUTCOMES, BOUNDS, isOutcomeColumn, outcomeColumnProblem, PROFILE } from './profile.js';
import type {
  BoundedRelease,
  Cell,
  DecisionOutcome,
  DecisionResult,
  DecisionStatus,
  DecisionTable,
  Diagnostic,
  EvaluatorIdentity,
  JsonValue,
  Operand,
  Positive,
  Ref,
  TableCore,
  TableEnvironment,
  TableResult,
  TraceEntry,
  UnknownPolicy,
  Value,
} from './types.js';
import { compare, conforms, equals, IncomparableError, order, type Tri, toJson, triNot, triOr } from './values.js';

class CellError extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message);
  }
}

function operandValue(operand: Operand, env: TableEnvironment): Value | 'absent' {
  return operand.kind === 'literal' ? operand.value : env.resolve(operand.ref);
}

function positive(test: Positive, input: Value, env: TableEnvironment): Tri {
  if (test.op === 'range') {
    const low = operandValue(test.low, env);
    const high = operandValue(test.high, env);
    if (low === 'absent' || high === 'absent') return null;
    const lower = order(test.lowClosed ? 'ge' : 'gt', input, low);
    const upper = order(test.highClosed ? 'le' : 'lt', input, high);
    if (lower === false || upper === false) return false;
    return lower === null || upper === null ? null : true;
  }
  // An optional fact operand that was not supplied makes the comparison unknown (never true, even negated).
  const operand = operandValue(test.operand, env);
  if (operand === 'absent') return null;
  return test.op === 'eq' ? equals(input, operand) : order(test.op, input, operand);
}

function cellMatches(cell: Cell, input: Value | 'absent', env: TableEnvironment, at: { decisionId: string; ruleId: string }): boolean {
  if (cell.kind === 'any') return true;
  // An optional fact that was not supplied satisfies only '-': no test can match an absent value.
  if (input === 'absent') return false;
  try {
    const any = triOr(cell.tests.map((test) => positive(test, input, env)));
    return (cell.negated ? triNot(any) : any) === true;
  } catch (error) {
    if (error instanceof IncomparableError)
      throw new CellError({ code: error.code, severity: 'error', message: error.message, decisionId: at.decisionId, ruleId: at.ruleId, detail: error.detail });
    throw error;
  }
}

function outputValues(table: DecisionTable, operands: ReadonlyArray<Operand>, env: TableEnvironment, ruleId: string | null): Value[] {
  return table.outputs.map((column, index) => {
    // A fact output whose optional input was not supplied yields null (feel.output.constant-or-fact).
    const resolved = operandValue(operands[index] as Operand, env);
    const value: Value = resolved === 'absent' ? { t: 'null' } : resolved;
    if (value.t !== 'null' && !conforms(value, column.type)) {
      throw new CellError({
        code: 'output.type',
        severity: 'error',
        message: `Output ${column.name} does not conform to its declared type or value set`,
        decisionId: table.id,
        ...(ruleId ? { ruleId } : {}),
      });
    }
    return value;
  });
}

/** Owned bounded core: exact typed unary tests, UNIQUE/FIRST, default only after no match. */
export const OWNED_CORE: TableCore = {
  evaluateTable(_release, table, env): TableResult {
    try {
      const inputs = table.columns.map((column) => env.resolve(column.ref));
      table.columns.forEach((column, index) => {
        const value = inputs[index] as Value | 'absent';
        if (value !== 'absent' && value.t !== 'null' && column.type.allowed !== undefined && !conforms(value, column.type)) {
          throw new CellError({ code: 'input.not-allowed', severity: 'error', message: `Input ${column.id} value is outside its allowed input values`, decisionId: table.id });
        }
      });
      const matched: string[] = [];
      for (const rule of table.rules) {
        const at = { decisionId: table.id, ruleId: rule.id };
        if (rule.cells.every((cell, index) => cellMatches(cell, inputs[index] as Value | 'absent', env, at))) {
          matched.push(rule.id);
          if (table.hitPolicy === 'FIRST') break;
        }
      }
      if (matched.length === 0) {
        return table.defaults === null ? { status: 'no-match' } : { status: 'default', outputs: outputValues(table, table.defaults, env, null) };
      }
      if (table.hitPolicy === 'UNIQUE' && matched.length > 1) return { status: 'conflict', matchedRules: matched };
      const selected = table.rules.find((rule) => rule.id === matched[0]);
      if (selected === undefined) throw new Error('Selected rule vanished');
      return { status: 'decided', matchedRules: matched, selectedRule: selected.id, outputs: outputValues(table, selected.outputs, env, selected.id) };
    } catch (error) {
      if (error instanceof CellError) return { status: 'error', diagnostics: [error.diagnostic] };
      throw error;
    }
  },
};

const POLICY_RANK: Record<UnknownPolicy, number> = { hold: 0, deny: 1, error: 2 };
/** Strictness of a non-deciding disposition; a blocked dependent takes the strictest of all its blockers. */
const BLOCK_RANK: Readonly<Record<string, number>> = { hold: 1, unknown: 1, deny: 2, conflict: 3, error: 4 };
const strictest = (outcomes: ReadonlyArray<DecisionOutcome>): DecisionOutcome =>
  outcomes.reduce((worst, next) => ((BLOCK_RANK[next] ?? 4) > (BLOCK_RANK[worst] ?? 4) ? next : worst));

function refsOf(table: DecisionTable): Ref[] {
  const refs: Ref[] = table.columns.map((column) => column.ref);
  const operand = (o: Operand) => {
    if (o.kind === 'ref') refs.push(o.ref);
  };
  for (const rule of table.rules) {
    for (const cell of rule.cells) {
      if (cell.kind === 'any') continue;
      for (const test of cell.tests) {
        if (test.op === 'range') {
          operand(test.low);
          operand(test.high);
        } else operand(test.operand);
      }
    }
    rule.outputs.forEach(operand);
  }
  table.defaults?.forEach(operand);
  return refs;
}

interface DecisionState {
  readonly status: DecisionStatus;
  readonly outcome: DecisionOutcome;
  readonly outputs: ReadonlyArray<Value> | null;
}

function encodeOutputs(table: DecisionTable, outputs: ReadonlyArray<Value>): JsonValue {
  if (table.scalarResult) return toJson(outputs[0] as Value);
  const record: Record<string, JsonValue> = {};
  table.outputs.forEach((column, index) => {
    record[column.name] = toJson(outputs[index] as Value);
  });
  return record;
}

function authoredOutcome(table: DecisionTable, outputs: ReadonlyArray<Value>, diagnostics: Diagnostic[]): DecisionOutcome {
  const index = table.outputs.findIndex(isOutcomeColumn);
  if (index < 0) {
    diagnostics.push({
      code: 'outcome.not-declared',
      severity: 'info',
      message: 'Decision has no outcome output; its typed value is returned with an unknown disposition',
      decisionId: table.id,
    });
    return 'unknown';
  }
  const value = outputs[index] as Value;
  if (value.t === 'string' && (AUTHORED_OUTCOMES as ReadonlyArray<string>).includes(value.v)) return value.v as DecisionOutcome;
  diagnostics.push({ code: 'outcome.invalid', severity: 'error', message: 'Decision outcome output is not an authored disposition', decisionId: table.id });
  return 'error';
}

export interface EvaluationRequest {
  readonly release: BoundedRelease;
  readonly decision: string;
  readonly facts: SanitizedFacts;
}

/** Evaluates one decision (and its acyclic dependency closure) with the given core. */
export function evaluateRelease(request: EvaluationRequest, core: TableCore, evaluator: EvaluatorIdentity): DecisionResult {
  const { release } = request;
  const diagnostics: Diagnostic[] = [];
  const trace: TraceEntry[] = [];
  const target = release.decisions.find((decision) => decision.id === request.decision) ?? release.decisions.find((decision) => decision.name === request.decision);
  const result = (decisionId: string, status: DecisionStatus, outcome: DecisionOutcome, value: JsonValue | null): DecisionResult => ({
    decisionId,
    outcome,
    status,
    value,
    trace,
    diagnostics: diagnostics.slice(0, BOUNDS.maxDiagnostics),
    evaluator,
    profile: PROFILE,
  });
  if (target === undefined) {
    diagnostics.push({ code: 'decision.unknown', severity: 'error', message: 'The release has no decision with this id or name' });
    return result(request.decision, 'error', 'error', null);
  }
  const facts = validateFacts(release, request.facts);
  if (facts.diagnostics.length > 0) {
    diagnostics.push(...facts.diagnostics);
    return result(target.id, 'error', 'error', null);
  }
  const byId = new Map(release.decisions.map((decision) => [decision.id, decision]));
  const closure = new Set<string>();
  const collect = (id: string) => {
    if (closure.has(id)) return;
    closure.add(id);
    const decision = byId.get(id);
    decision?.requires.forEach(collect);
    if (decision !== undefined) for (const ref of refsOf(decision)) if (ref.kind === 'decision') collect(ref.decision);
  };
  collect(target.id);
  const states = new Map<string, DecisionState>();
  for (const id of release.order) {
    if (!closure.has(id)) continue;
    const table = byId.get(id) as DecisionTable;
    const problem = outcomeColumnProblem(table.outputs);
    if (problem !== null) {
      diagnostics.push({ ...problem, severity: 'error', decisionId: table.id });
      return result(target.id, 'error', 'error', null);
    }
    const entry = (status: DecisionStatus, extra: Partial<TraceEntry> = {}) =>
      trace.push({ decisionId: table.id, name: table.name, hitPolicy: table.hitPolicy, status, matchedRules: [], selectedRule: null, unknownInputs: [], ...extra });
    const refs = refsOf(table);
    const blockers = [...new Set([...table.requires, ...refs.flatMap((ref) => (ref.kind === 'decision' ? [ref.decision] : []))])]
      .map((dependency) => states.get(dependency) as DecisionState)
      .filter((state) => state.status !== 'decided' && state.status !== 'default');
    if (blockers.length > 0) {
      // Independent of the order of requires: the strictest blocking disposition propagates.
      const propagated = strictest(blockers.map((state) => state.outcome));
      diagnostics.push({ code: 'decision.blocked', severity: 'warning', message: 'A required decision did not decide; its disposition propagates', decisionId: table.id });
      states.set(id, { status: 'blocked', outcome: propagated, outputs: null });
      entry('blocked');
      continue;
    }
    const unknownInputs = [...new Set(refs.flatMap((ref) => (ref.kind === 'input' && facts.unknown.has(ref.input) ? [ref.input] : [])))];
    if (unknownInputs.length > 0) {
      const policies = unknownInputs.map((name): UnknownPolicy => release.inputs.find((input) => input.name === name)?.unknown ?? 'hold');
      const route = policies.reduce((worst, policy) => (POLICY_RANK[policy] > POLICY_RANK[worst] ? policy : worst), 'hold' as UnknownPolicy);
      for (const name of unknownInputs) {
        diagnostics.push({
          code: facts.unknown.get(name) === 'null' ? 'fact.null-unknown' : 'fact.missing',
          severity: 'warning',
          message: `Required fact ${name} is unknown; the declared non-permissive route applies`,
          decisionId: table.id,
          input: name,
        });
      }
      states.set(id, { status: 'unknown', outcome: route, outputs: null });
      entry('unknown', { unknownInputs });
      continue;
    }
    const env: TableEnvironment = {
      resolve(ref: Ref): Value | 'absent' {
        if (ref.kind === 'input') {
          const slot: FactSlot | undefined = facts.values.get(ref.input);
          if (slot === undefined) throw new Error(`Unresolved input ${ref.input}`);
          return slot;
        }
        const dependency = byId.get(ref.decision) as DecisionTable;
        const outputs = states.get(ref.decision)?.outputs;
        if (!outputs) throw new Error(`Unresolved decision ${ref.decision}`);
        const index = ref.output === null ? 0 : dependency.outputs.findIndex((column) => column.name === ref.output);
        return outputs[index] as Value;
      },
    };
    const tableResult = core.evaluateTable(release, table, env);
    switch (tableResult.status) {
      case 'decided':
        states.set(id, { status: 'decided', outcome: 'unknown', outputs: tableResult.outputs });
        entry('decided', { matchedRules: tableResult.matchedRules, selectedRule: tableResult.selectedRule });
        break;
      case 'default':
        diagnostics.push({ code: 'decision.default-applied', severity: 'info', message: 'No rule matched; the reviewed default output applied', decisionId: table.id });
        states.set(id, { status: 'default', outcome: 'unknown', outputs: tableResult.outputs });
        entry('default');
        break;
      case 'no-match':
        diagnostics.push({ code: 'decision.no-match', severity: 'warning', message: 'No rule matched and the table has no default; the decision holds', decisionId: table.id });
        states.set(id, { status: 'no-match', outcome: 'hold', outputs: null });
        entry('no-match');
        break;
      case 'conflict':
        diagnostics.push({
          code: 'decision.unique-conflict',
          severity: 'error',
          message: 'UNIQUE table matched more than one rule',
          decisionId: table.id,
          detail: { matchedRules: tableResult.matchedRules },
        });
        states.set(id, { status: 'conflict', outcome: 'conflict', outputs: null });
        entry('conflict', { matchedRules: tableResult.matchedRules });
        break;
      case 'error':
        diagnostics.push(...tableResult.diagnostics);
        states.set(id, { status: 'error', outcome: 'error', outputs: null });
        entry('error', { matchedRules: tableResult.matchedRules ?? [] });
        break;
    }
  }
  const final = states.get(target.id) as DecisionState;
  if (final.status === 'decided' || final.status === 'default') {
    const outputs = final.outputs as ReadonlyArray<Value>;
    const outcome = authoredOutcome(target, outputs, diagnostics);
    // An outcome output that is not an authored disposition is an evaluation error, never a decided result.
    if (outcome === 'error') return result(target.id, 'error', 'error', null);
    try {
      return result(target.id, final.status, outcome, encodeOutputs(target, outputs));
    } catch {
      diagnostics.push({ code: 'output.range', severity: 'error', message: 'Output value cannot be encoded exactly', decisionId: target.id });
      return result(target.id, 'error', 'error', null);
    }
  }
  return result(target.id, final.status, final.outcome, null);
}

/** Input names read by a decision and its dependency closure (for conformance filtering). */
export function closureInputs(release: BoundedRelease, decision: string): ReadonlySet<string> | null {
  const target = release.decisions.find((d) => d.id === decision) ?? release.decisions.find((d) => d.name === decision);
  if (target === undefined) return null;
  const byId = new Map(release.decisions.map((d) => [d.id, d]));
  const seen = new Set<string>();
  const inputs = new Set<string>();
  const visit = (table: DecisionTable) => {
    if (seen.has(table.id)) return;
    seen.add(table.id);
    for (const ref of refsOf(table)) {
      if (ref.kind === 'input') inputs.add(ref.input);
      else visit(byId.get(ref.decision) as DecisionTable);
    }
    for (const dependency of table.requires) visit(byId.get(dependency) as DecisionTable);
  };
  visit(target);
  return inputs;
}

/** Exposed for tests of exact comparison semantics. */
export const semantics = { compare, equals, order };
