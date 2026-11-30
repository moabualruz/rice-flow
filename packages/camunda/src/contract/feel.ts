// Type-only shim of plan contract C1 (rice-flow-feel). It mirrors docs/plans/full-bpmn-dmn-camunda-plan.md and is replaced
// by imports from the feel package once that package lands; only the type guard has behavior.

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export interface EvaluatorIdentity {
  readonly id: string;
  readonly version: string;
  readonly implementationDigest: string;
}

export interface FeelProgram {
  readonly ast: unknown;
  readonly source: string;
  readonly evaluator: EvaluatorIdentity;
}

export interface FeelDiagnostic {
  readonly code: string;
  readonly message: string;
}

export interface FeelDiagnostics {
  readonly diagnostics: readonly FeelDiagnostic[];
}

// The compile half of C1 FeelEvaluator; ingest never evaluates.
export interface FeelCompiler {
  readonly identity: EvaluatorIdentity;
  compileExpression(source: string, names: readonly string[]): FeelProgram | FeelDiagnostics;
  compileUnaryTests(source: string, names: readonly string[]): FeelProgram | FeelDiagnostics;
}

export function isFeelProgram(value: unknown): value is FeelProgram {
  return typeof value === 'object' && value !== null && 'source' in value && 'evaluator' in value;
}
