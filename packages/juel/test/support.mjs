// Shared helpers for the JUEL tests: compile and evaluate in one call, and host objects that record what they were asked.
import assert from 'node:assert/strict';
import { createJuelEvaluator, DEFAULT_JUEL_LIMITS } from '../dist/index.js';

export const juel = createJuelEvaluator();

/** Compiles and evaluates; throws when the source does not compile. */
export function run(source, variables = {}, { expectedType, resolver, functions, limits = DEFAULT_JUEL_LIMITS } = {}) {
  const program = juel.compileExpression(source, expectedType ? { expectedType } : undefined);
  assert.equal(program.kind, 'juel', `${source}: ${JSON.stringify(program)}`);
  return juel.evaluate(program, { variables, resolver, functions, limits });
}

/** A host object backed by plain functions; `log` records every get and invoke. */
export function hostObject(type, { properties = {}, methods = {} } = {}, log = []) {
  return {
    type,
    get(property) {
      log.push(`${type}.${property}`);
      if (!(property in properties)) return { ok: false, failure: { code: 'juel.property-not-found', message: `${type}.${property}` } };
      const value = properties[property];
      return { ok: true, value: typeof value === 'function' ? value() : value };
    },
    invoke(method, args) {
      log.push(`${type}.${method}(${args.length})`);
      const impl = methods[method];
      if (!impl) return { ok: false, failure: { code: 'juel.method-not-found', message: `${type}.${method}` } };
      return impl(...args);
    },
  };
}

export const ok = (value, effects) => ({ ok: true, value, ...(effects ? { effects } : {}) });
