// The boundary between the C1 values (types.ts: tagged plain data, lists and contexts as `{ kind, items }` and
// `{ kind, entries }`) and the forked interpreter's internal values (JavaScript arrays, plain objects, the feelin
// wrapper classes, decimal numbers). Every public entry point converts here, once on the way in and once on the way out.

import { FeelFunction, isInvocationFailure } from './feelin/function.js';
import { createRange, type FeelRange } from './feelin/range.js';
import { FeelDate, FeelDateTime, FeelDuration, FeelTime } from './feelin/temporal.js';
import { getType } from './feelin/types.js';
import { Num, parseNumber } from './number.js';
import type { FeelContext, FeelInvocationContext, FeelValue, FeelFunction as PublicFunction } from './types.js';

// biome-ignore lint/suspicious/noExplicitAny: the internal representation is dynamically typed, as upstream's
export type Internal = any;

/** A C1 value as the interpreter's internal value. */
export function toInternal(value: FeelValue | undefined): Internal {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') return value ?? null;
  switch (value.kind) {
    case 'number':
      return value instanceof Num ? value : (parseNumber(value.decimal) ?? null);
    case 'date':
      return new FeelDate(value);
    case 'time':
      return new FeelTime(value);
    case 'dateTime':
      return new FeelDateTime(value);
    case 'daysTimeDuration':
    case 'yearsMonthsDuration':
      return new FeelDuration(value);
    case 'list':
      return value.items.map(toInternal);
    case 'context':
      return contextObject(value);
    case 'range':
      return value.operator
        ? createRange(toInternal(value.start), toInternal(value.start), true, true, value.operator)
        : createRange(
            value.start === undefined ? undefined : toInternal(value.start),
            value.end === undefined ? undefined : toInternal(value.end),
            value.startIncluded,
            value.endIncluded,
          );
    case 'function':
      return internalFunction(value);
  }
}

function contextObject(value: FeelContext): Record<string, Internal> {
  const out: Record<string, Internal> = {};
  for (const [key, entry] of value.entries) Object.defineProperty(out, key, { value: toInternal(entry), enumerable: true, writable: true, configurable: true });
  return out;
}

const publicFunctions = new WeakMap<object, PublicFunction>();
const internalFunctions = new WeakMap<object, FeelFunction>();

function internalFunction(fn: PublicFunction): FeelFunction {
  const known = internalFunctions.get(fn);
  if (known) return known;
  const ctx: FeelInvocationContext = { env: undefined as never, warn: () => {} };
  const wrapped = new FeelFunction(
    (...args: Internal[]) => toInternal(fn.invoke(args.map(toPublic), ctx)),
    fn.parameters.map((p) => p.name),
    fn.parameters.map((p) => p.type),
  );
  internalFunctions.set(fn, wrapped);
  publicFunctions.set(wrapped, fn);
  return wrapped;
}

/** An internal value as a C1 value. */
export function toPublic(value: Internal): FeelValue {
  if (value === null || value === undefined) return null;
  if (isInvocationFailure(value)) return null;
  switch (getType(value)) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      return value as Num;
    case 'date':
    case 'time':
    case 'date time':
    case 'duration':
      return value.data;
    case 'list':
      return { kind: 'list', items: value.map(toPublic) };
    case 'context':
      return { kind: 'context', entries: new Map(Object.entries(value).map(([k, v]) => [k, toPublic(v)])) };
    case 'range': {
      const r = value as FeelRange;
      return {
        kind: 'range',
        start: r.start === undefined ? undefined : toPublic(r.start),
        end: r.end === undefined ? undefined : toPublic(r.end),
        startIncluded: r['start included'],
        endIncluded: r['end included'],
        ...(r.operator ? { operator: r.operator } : {}),
      };
    }
    case 'function':
      return publicFunction(value as FeelFunction);
    default:
      return null;
  }
}

function publicFunction(fn: FeelFunction): PublicFunction {
  const known = publicFunctions.get(fn);
  if (known) return known;
  const wrapped: PublicFunction = {
    kind: 'function',
    ...(typeof (fn as { name?: unknown }).name === 'string' ? { name: (fn as unknown as { name: string }).name } : {}),
    parameters: fn.parameterNames.map((name, i) => {
      const type = fn.parameterTypes?.[i];
      return type ? { name, type } : { name };
    }),
    invoke: (args, ctx) => {
      const result = fn.invoke(args.map(toInternal));
      if (isInvocationFailure(result)) {
        ctx.warn({ code: 'feel.invalid-arguments', message: result.template });
        return null;
      }
      return toPublic(result);
    },
  };
  publicFunctions.set(wrapped, wrapped);
  publicFunctions.set(fn, wrapped);
  internalFunctions.set(wrapped, fn);
  return wrapped;
}
