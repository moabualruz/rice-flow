// The FEEL contract types the IR depends on (plan contract C1), re-exported from the feel package. Type-only: no
// runtime closure.

import type { FeelEvaluator } from '@moabualruz/rice-flow-feel';

export type { EvaluatorIdentity, FeelDiagnostic, FeelDiagnostics, FeelEvaluator, FeelProgram, Json } from '@moabualruz/rice-flow-feel';

/** The compile half of the C1 `FeelEvaluator`; the BPMN compiler needs nothing else. */
export type FeelCompiler = Pick<FeelEvaluator, 'identity' | 'compileExpression' | 'compileUnaryTests'>;
