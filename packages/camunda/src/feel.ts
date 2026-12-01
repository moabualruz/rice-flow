// The FEEL surface ingest needs: compile only, never evaluate. Types come from the C1 contract package.
import type { FeelDiagnostics, FeelEvaluator, FeelProgram } from '@moabualruz/rice-flow-feel';

export type FeelCompiler = Pick<FeelEvaluator, 'identity' | 'compileExpression' | 'compileUnaryTests'>;

export function isFeelDiagnostics(value: FeelProgram | FeelDiagnostics): value is FeelDiagnostics {
  return (value as FeelDiagnostics).kind === 'diagnostics';
}

export function isFeelProgram(value: unknown): value is FeelProgram {
  const kind = typeof value === 'object' && value !== null ? (value as { kind?: unknown }).kind : undefined;
  // XPath, JUEL and unevaluable IR programs also carry a source; only the C1 FEEL kinds are FEEL.
  return (kind === 'expression' || kind === 'unaryTests') && 'source' in (value as object) && 'evaluator' in (value as object);
}
