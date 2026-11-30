// The FEEL surface ingest needs: compile only, never evaluate. Types come from the C1 contract package.
import type { FeelDiagnostics, FeelEvaluator, FeelProgram } from '@moabualruz/rice-flow-feel';

export type FeelCompiler = Pick<FeelEvaluator, 'identity' | 'compileExpression' | 'compileUnaryTests'>;

export function isFeelDiagnostics(value: FeelProgram | FeelDiagnostics): value is FeelDiagnostics {
  return (value as FeelDiagnostics).kind === 'diagnostics';
}

export function isFeelProgram(value: unknown): value is FeelProgram {
  return typeof value === 'object' && value !== null && 'source' in value && 'evaluator' in value && (value as { kind?: unknown }).kind !== 'diagnostics';
}
