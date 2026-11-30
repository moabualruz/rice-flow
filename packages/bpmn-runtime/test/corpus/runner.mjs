// Execution corpus runner (plan contract C5) against the pure reducer.
//
//   ExecutionCase { id, clause, bpmn, dmn?, inputs: EngineEvent[], expected: TraceEntry[], source: { origin, license } }
//   TraceEntry = { element, transition, instance } | { command, match }
//
// Unit U09 owns the corpus and may replace this runner; until the BPMN compiler lands, a case may carry its IR inline
// (`ir`) instead of a BPMN file. Inputs may name dynamic keys by placeholder strings, resolved against the state before
// the input is applied: `{{job:<elementId>}}`, `{{timer:<elementId>}}`, `{{subscription:<elementId>}}`,
// `{{userTask:<elementId>}}`, `{{decision:<elementId>}}`, `{{child:<elementId>}}`, `{{incident:<elementId>}}` and
// `{{instance:<elementId>}}` (the newest match).
//
// Matching: the element entries must equal the produced element transitions exactly and in order; the command entries
// must appear in order among the produced commands (other commands may sit between them), each `match` being a partial
// deep match of the command.
import { initialState, step } from '../../src/index.ts';
import { testEvaluator } from '../support/feel.mjs';

const TRANSITIONS = new Set(['activated', 'completed', 'terminated', 'compensated', 'errorThrown', 'escalated']);

export const DEFAULT_KEY = { start: '2251799813685248', end: '2251799813785248' };
export const DEFAULT_NOW = '2026-01-01T00:00:00.000Z';

function newest(keys) {
  return [...keys].sort((a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0)).at(-1);
}

export function resolveKey(state, kind, elementId) {
  const byInstance = (index) =>
    newest(
      Object.entries(index)
        .filter(([, instanceKey]) => state.instances[instanceKey]?.elementId === elementId)
        .map(([k]) => k),
    );
  switch (kind) {
    case 'job':
      return byInstance(state.jobs);
    case 'userTask':
      return byInstance(state.userTasks);
    case 'decision':
      return byInstance(state.decisions);
    case 'child':
      return byInstance(state.children);
    case 'timer':
      return newest(
        Object.values(state.triggers)
          .filter((t) => t.kind === 'timer' && t.elementId === elementId)
          .map((t) => t.id),
      );
    case 'subscription':
      return newest(
        Object.values(state.triggers)
          .filter((t) => (t.kind === 'message' || t.kind === 'signal') && t.elementId === elementId)
          .map((t) => t.id),
      );
    case 'incident':
      return newest(
        Object.values(state.incidents)
          .filter((i) => i.elementId === elementId)
          .map((i) => i.incidentKey),
      );
    case 'instance':
      return newest(
        Object.values(state.instances)
          .filter((i) => i.elementId === elementId)
          .map((i) => i.key),
      );
  }
  throw new Error(`unknown placeholder kind ${kind}`);
}

export function resolveInput(state, value) {
  if (typeof value === 'string') {
    const m = /^\{\{(\w+):([^}]+)\}\}$/.exec(value);
    if (!m) return value;
    const key = resolveKey(state, m[1], m[2]);
    if (key === undefined) throw new Error(`placeholder ${value} has no match`);
    return key;
  }
  if (Array.isArray(value)) return value.map((v) => resolveInput(state, v));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveInput(state, v)]));
  return value;
}

// Run inputs; returns the produced trace and the final state.
export function execute(ir, inputs, { feel = testEvaluator, now = DEFAULT_NOW } = {}) {
  let state = initialState();
  const ordinals = new Map();
  const trace = [];
  const commands = [];
  for (const raw of inputs) {
    const input = raw.type === 'start' && !raw.key ? { ...raw, key: DEFAULT_KEY } : raw;
    const event = resolveInput(state, input);
    const result = step(ir, state, event, { now: event.now ?? now, feel });
    state = result.state;
    for (const command of result.commands) {
      if (command.type !== 'project') {
        commands.push(command);
        trace.push({ command: command.type, value: command });
        continue;
      }
      for (const record of command.records) {
        if (record.valueType !== 'elementInstance' || !TRANSITIONS.has(record.intent)) continue;
        const perElement = ordinals.get(record.elementId) ?? new Map();
        ordinals.set(record.elementId, perElement);
        if (!perElement.has(record.key)) perElement.set(record.key, perElement.size + 1);
        trace.push({ element: record.elementId, transition: record.intent, instance: perElement.get(record.key) });
      }
    }
  }
  return { state, trace, commands };
}

export function partialMatch(actual, expected) {
  if (expected === null || typeof expected !== 'object') return JSON.stringify(actual) === JSON.stringify(expected);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => partialMatch(actual[i], e));
  if (actual === null || typeof actual !== 'object') return false;
  return Object.entries(expected).every(([k, v]) => partialMatch(actual[k], v));
}

// Compare a produced trace with the expected entries; returns a list of problems (empty when it matches).
export function compareTrace(actual, expected) {
  const problems = [];
  const actualElements = actual.filter((e) => 'element' in e).map((e) => `${e.element}#${e.instance}:${e.transition}`);
  const expectedElements = expected.filter((e) => 'element' in e).map((e) => `${e.element}#${e.instance}:${e.transition}`);
  if (JSON.stringify(actualElements) !== JSON.stringify(expectedElements)) {
    problems.push(`element trace differs\n  expected: ${expectedElements.join(' ')}\n  actual:   ${actualElements.join(' ')}`);
  }
  const actualCommands = actual.filter((e) => 'command' in e);
  let at = 0;
  for (const want of expected.filter((e) => 'command' in e)) {
    while (at < actualCommands.length && !(actualCommands[at].command === want.command && partialMatch(actualCommands[at].value, want.match ?? {}))) at += 1;
    if (at === actualCommands.length) {
      problems.push(`command ${want.command} ${JSON.stringify(want.match ?? {})} not found in order`);
      break;
    }
    at += 1;
  }
  return problems;
}

export function runCase(testCase, { irFor } = {}) {
  const ir = testCase.ir ?? irFor?.(testCase);
  if (!ir) throw new Error(`case ${testCase.id} has no IR (compile ${testCase.bpmn} first)`);
  const { trace, state } = execute(ir, testCase.inputs);
  return { problems: compareTrace(trace, testCase.expected), trace, state };
}

// Shorthand for element entries: el('task', 'activated') or el('task', 'completed', 2).
export const el = (element, transition, instance = 1) => ({ element, transition, instance });
export const cmd = (command, match = {}) => ({ command, match });
// The opening of most traces: the process and its start event.
export const andThen = (processId, startId) => [el(processId, 'activated'), el(startId, 'activated'), el(startId, 'completed')];
