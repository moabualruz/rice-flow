// Type-level check, compiled by test/runtime.test.mjs: the JUEL language evaluator satisfies the token engine's
// `LanguageEvaluator<IrJuelProgram>` (copied here from rice-flow-bpmn-runtime src/expressions.ts so this package keeps no
// dependency on it).
import { createJuelLanguageEvaluator, type IrJuelProgram, type Json, juelLanguageEvaluator } from '../../src/index.js';

type JsonObject = { readonly [key: string]: Json };
type ExpressionResult = { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly message: string };
interface LanguageEvaluator<P> {
  evaluate(program: P, context: { readonly variables: JsonObject; readonly now: string }): ExpressionResult;
}

export const asDefault: LanguageEvaluator<IrJuelProgram> = juelLanguageEvaluator;
export const asConfigured: LanguageEvaluator<IrJuelProgram> = createJuelLanguageEvaluator({ limits: { maxSteps: 10, maxDepth: 10, maxStringLength: 10 } });
