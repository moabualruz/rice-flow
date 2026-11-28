import type { TypedBinding, WorkflowNode } from '@moabualruz/rice-flow-model';
import { isInstant, isLocalDate } from '@moabualruz/rice-flow-model';
import type { Json, Values } from '../interpreter/contracts.js';
import { InterpreterFault } from '../interpreter/contracts.js';
import { digest } from './plan.js';

export const utf8Bytes = (s: string): number => {
  let count = 0;
  for (const c of s) {
    const n = c.codePointAt(0)!;
    count += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
  }
  return count;
};
export function validateValue(type: TypedBinding['type'], value: Json, nullable = false, values?: readonly string[]): void {
  if (value === null && nullable) return;
  const ok =
    type === 'boolean'
      ? typeof value === 'boolean'
      : type === 'integer'
        ? typeof value === 'number' && Number.isSafeInteger(value)
        : type === 'instant'
          ? typeof value === 'string' && isInstant(value)
          : type === 'local-date'
            ? typeof value === 'string' && isLocalDate(value)
            : type === 'money-exact-decimal'
              ? value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                typeof (value as Record<string, Json>).currency === 'string' &&
                typeof (value as Record<string, Json>).minorUnits === 'number' &&
                Number.isSafeInteger((value as Record<string, Json>).minorUnits) &&
                Number((value as Record<string, Json>).minorUnits) >= 0
              : type === 'enum'
                ? typeof value === 'string' && values !== undefined && values.includes(value)
                : typeof value === 'string';
  if (!ok) throw new InterpreterFault('validation', 'workflow.typed-value');
}
export function bind(list: readonly TypedBinding[], initial: Values, outputs: Readonly<Record<string, Values>>): Values {
  const values: Record<string, Json> = {};
  for (const b of list) {
    const s = b.source;
    const value = s.kind === 'literal' ? literalValue(s.value) : s.kind === 'input' ? initial[s.input] : outputs[s.nodeId]?.[s.output];
    if (value === undefined) throw new InterpreterFault('validation', 'workflow.binding-unavailable');
    // Enum membership is checked by the actual owning request/decision codec in its activity.
    if (b.type !== 'enum') validateValue(b.type, value, value === null);
    values[b.name] = value;
  }
  return values;
}
function literalValue(value: Extract<TypedBinding['source'], { kind: 'literal' }>['value']): Json {
  if (value.type === 'null') return null;
  if (value.type === 'money-exact-decimal') return { currency: value.value.currency, minorUnits: value.value.minorUnits };
  return value.value;
}
export function predicate(p: Extract<WorkflowNode, { kind: 'repeat' }>['exitWhen'], facts: Values): boolean {
  const actual = facts[p.binding],
    expected = p.value.type === 'null' ? null : p.value.value;
  if (actual === undefined) throw new InterpreterFault('validation', 'workflow.predicate-unknown');
  if (p.op === 'eq' || p.op === 'ne') {
    const equal = digest(actual) === digest(expected);
    return p.op === 'eq' ? equal : !equal;
  }
  if (p.value.type === 'null' || p.value.type === 'boolean' || p.value.type === 'string' || p.value.type === 'enum' || p.value.type === 'time-zone')
    throw new InterpreterFault('validation', 'workflow.unordered-predicate');
  validateValue(p.value.type, actual);
  let a: number | string, b: number | string;
  if (p.value.type === 'money-exact-decimal') {
    const money = actual as { readonly currency: string; readonly minorUnits: number };
    if (money.currency !== p.value.value.currency) throw new InterpreterFault('validation', 'workflow.currency-mismatch');
    a = money.minorUnits;
    b = p.value.value.minorUnits;
  } else if (p.value.type === 'instant') {
    a = Date.parse(String(actual));
    b = Date.parse(p.value.value);
  } else {
    a = actual as number | string;
    b = p.value.value;
  }
  return p.op === 'lt' ? a < b : p.op === 'le' ? a <= b : p.op === 'gt' ? a > b : a >= b;
}
export function mergeFacts(initial: Values, outputs: Readonly<Record<string, Values>>): Values {
  const result: Record<string, Json> = { ...initial };
  const owners = new Map<string, string>();
  for (const node of Object.keys(outputs).sort())
    for (const [key, value] of Object.entries(outputs[node]!)) {
      if (owners.has(key) && digest(result[key]) !== digest(value)) throw new InterpreterFault('validation', 'workflow.ambiguous-predicate-binding');
      // A registered result updates its declared progress binding. Different nodes cannot race to own it.
      owners.set(key, node);
      result[key] = value;
    }
  return result;
}
