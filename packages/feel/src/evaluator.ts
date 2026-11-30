// The FeelEvaluator (C1): compiles source to a serializable program and evaluates it purely and deterministically.
import type { Ast } from './ast.js';
import { IMPLEMENTATION_DIGEST, PACKAGE_VERSION } from './identity.generated.js';
import { Interpreter, LimitExceeded, Scope } from './interpreter.js';
import { FeelSyntaxError, parseExpression, parseUnaryTests } from './parser.js';
import type { EvaluatorIdentity, FeelDiagnostics, FeelEnvironment, FeelEvaluator, FeelProgram, FeelResult, FeelValue, Json } from './types.js';

export const FEEL_EVALUATOR_ID = 'rice-flow.feel';

export const feelIdentity: EvaluatorIdentity = Object.freeze({ id: FEEL_EVALUATOR_ID, version: PACKAGE_VERSION, implementationDigest: IMPLEMENTATION_DIGEST });

/** Limits applied when a caller does not choose its own. */
export const DEFAULT_LIMITS = Object.freeze({ maxSteps: 1_000_000, maxListLength: 1_000_000, maxDepth: 512 });

export function isDiagnostics(value: FeelProgram | FeelDiagnostics): value is FeelDiagnostics {
  return value.kind === 'diagnostics';
}

function compile(kind: FeelProgram['kind'], source: string, names: readonly string[]): FeelProgram | FeelDiagnostics {
  try {
    const ast = kind === 'expression' ? parseExpression(source, names) : parseUnaryTests(source, names);
    return Object.freeze({ kind, ast: ast as unknown as Json, source, evaluator: feelIdentity });
  } catch (error) {
    if (error instanceof FeelSyntaxError) {
      return { kind: 'diagnostics', diagnostics: [{ code: 'feel.syntax', message: error.message, from: error.from, to: error.to }] };
    }
    if (error instanceof RangeError) {
      return { kind: 'diagnostics', diagnostics: [{ code: 'feel.too-complex', message: 'the expression nests too deeply to parse', from: 0, to: source.length }] };
    }
    throw error;
  }
}

/** Evaluates a program with an optional unary test input; also the shared entry for hosts that hold an AST. */
export function evaluateProgram(program: FeelProgram, env: FeelEnvironment, input?: FeelValue): FeelResult {
  const interpreter = new Interpreter(env);
  if (program.evaluator.id !== feelIdentity.id) {
    return { value: null, warnings: [], failure: { code: 'feel.evaluator-mismatch', message: `program compiled by ${program.evaluator.id}` } };
  }
  const root = new Scope(env.variables.entries);
  const scope = input === undefined ? root : root.child(new Map([['?', input]]));
  try {
    const value = interpreter.eval(program.ast as unknown as Ast, scope);
    return { value, warnings: interpreter.warnings };
  } catch (error) {
    if (error instanceof LimitExceeded) return { value: null, warnings: interpreter.warnings, failure: { code: error.code, message: error.message } };
    if (error instanceof RangeError) return { value: null, warnings: interpreter.warnings, failure: { code: 'feel.limit.stack', message: 'evaluation exhausted the stack' } };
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
