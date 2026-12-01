// The FeelEvaluator (C1) over the feelin fork: compiles source to the JSON compiled form (the syntax tree of the
// forked lezer-feel grammar without skipped nodes) and evaluates it purely and deterministically under limits.
import { toInternal, toPublic } from './boundary.js';
import { type CompiledNode, compile as compileSource, SyntaxError as FeelinSyntaxError, LimitExceeded, run } from './feelin/interpreter.js';
import { IMPLEMENTATION_DIGEST, PACKAGE_VERSION } from './identity.generated.js';
import type { EvaluatorIdentity, FeelDiagnostics, FeelEnvironment, FeelEvaluator, FeelProgram, FeelResult, FeelValue, Json } from './types.js';
import { typeEnvironment } from './values.js';

export const FEEL_EVALUATOR_ID = 'rice-flow.feel';

export const feelIdentity: EvaluatorIdentity = Object.freeze({ id: FEEL_EVALUATOR_ID, version: PACKAGE_VERSION, implementationDigest: IMPLEMENTATION_DIGEST });

/** Limits applied when a caller does not choose its own. */
export const DEFAULT_LIMITS = Object.freeze({ maxSteps: 1_000_000, maxListLength: 1_000_000, maxDepth: 512 });

export function isDiagnostics(value: FeelProgram | FeelDiagnostics): value is FeelDiagnostics {
  return value.kind === 'diagnostics';
}

function compile(kind: FeelProgram['kind'], source: string, names: readonly string[]): FeelProgram | FeelDiagnostics {
  try {
    const tree = compileSource(source, kind, names);
    return Object.freeze({ kind, ast: tree as unknown as Json, source, evaluator: feelIdentity });
  } catch (error) {
    if (error instanceof FeelinSyntaxError) {
      return { kind: 'diagnostics', diagnostics: [{ code: 'feel.syntax', message: error.message, from: error.position.from, to: error.position.to }] };
    }
    if (error instanceof RangeError) {
      return { kind: 'diagnostics', diagnostics: [{ code: 'feel.too-complex', message: 'the expression nests too deeply to parse', from: 0, to: source.length }] };
    }
    throw error;
  }
}

const warningCode = (type: string) => `feel.${type.toLowerCase().replace(/_/g, '-')}`;

/** Evaluates a program; unary tests receive the tested value as `input`. */
export function evaluateProgram(program: FeelProgram, env: FeelEnvironment, input?: FeelValue): FeelResult {
  if (program.evaluator.id !== feelIdentity.id) {
    return { value: null, warnings: [], failure: { code: 'feel.evaluator-mismatch', message: `program compiled by ${program.evaluator.id}` } };
  }
  const variables: Record<string, unknown> = {};
  for (const [key, value] of env.variables.entries) Object.defineProperty(variables, key, { value: toInternal(value), enumerable: true, writable: true, configurable: true });
  if (input !== undefined) variables['?'] = toInternal(input);
  const registry = env.externalFunctions;
  try {
    const result = run(program.ast as unknown as CompiledNode, program.source, program.kind, variables, {
      limits: env.limits,
      clock: env.now,
      types: typeEnvironment(env.types),
      externalFunction: registry
        ? (definition) => {
            const external = registry.resolve(toPublic(definition) as never);
            return external ? (...args: unknown[]) => toInternal(external(args.map(toPublic))) : undefined;
          }
        : undefined,
    });
    return { value: toPublic(result.value), warnings: result.warnings.map((w) => ({ code: warningCode(w.type), message: w.message })) };
  } catch (error) {
    if (error instanceof LimitExceeded) return { value: null, warnings: [], failure: { code: error.code, message: error.message } };
    if (error instanceof RangeError) return { value: null, warnings: [], failure: { code: 'feel.limit.stack', message: 'evaluation exhausted the stack' } };
    throw error;
  }
}

export function createFeelEvaluator(): FeelEvaluator {
  return {
    identity: feelIdentity,
    compileExpression: (source, names) => compile('expression', source, names),
    compileUnaryTests: (source, names) => compile('unaryTests', source, names),
    evaluate: evaluateProgram,
  };
}
