import * as feel from '../dist/index.js';

export { feel };
export const evaluator = feel.createFeelEvaluator();
export const NOW = feel.parseDateTime('2026-11-30T10:15:00Z');

export function env(variables = {}, overrides = {}) {
  return {
    variables: feel.context(Object.entries(variables)),
    now: NOW,
    limits: feel.DEFAULT_LIMITS,
    externalFunctions: feel.javaLangRegistry,
    ...overrides,
  };
}

/** Compiles and evaluates an expression; returns the whole result. */
export function run(source, variables = {}, overrides = {}) {
  const program = evaluator.compileExpression(source, Object.keys(variables));
  if (program.kind === 'diagnostics') throw new Error(`syntax: ${program.diagnostics[0].message}`);
  return evaluator.evaluate(program, env(variables, overrides));
}

/** The FEEL literal text of an expression's value (strings quoted, null as null). */
export function show(source, variables = {}) {
  return feel.literal(run(source, variables).value);
}

export function test(source, input, variables = {}) {
  const program = evaluator.compileUnaryTests(source, Object.keys(variables));
  if (program.kind === 'diagnostics') throw new Error(`syntax: ${program.diagnostics[0].message}`);
  return evaluator.evaluate(program, env(variables), input).value;
}

export const n = (text) => feel.parseNumber(text);
