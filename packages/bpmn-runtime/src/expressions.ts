// The engine's view of expressions: JSON variables in, a JSON value or a failure out. Engine state is JSON, so the engine
// never holds FEEL values; `fromFeelEvaluator` adapts a contract C1 evaluator with a codec between JSON and FEEL values, and
// `byLanguage` dispatches FEEL, XPath and JUEL programs (ADR 0001 ruling 2026-12-01) so the engine never switches on kind.
import type { FeelContext, FeelDateTime, FeelEvaluator, FeelLimits, FeelValue, FeelWarning } from '@moabualruz/rice-flow-feel';
import type { FeelProgram, IrJuelProgram, IrProgram, IrXPathProgram } from './ir.js';
import type { Json, JsonObject } from './types.js';

export type ExpressionResult = { readonly ok: true; readonly value: Json; readonly warnings?: readonly FeelWarning[] } | { readonly ok: false; readonly message: string };

// `variables` is the visible set (the scope chain, inner scopes shadowing outer ones); `local`, when given, holds only the
// evaluating scope's own variables, so a language with local reads (JUEL `getVariableLocal`) can tell them apart.
export interface ExpressionContext {
  readonly variables: JsonObject;
  readonly now: string;
  readonly local?: JsonObject;
}

export interface ExpressionEvaluator {
  evaluate(program: IrProgram, context: ExpressionContext): ExpressionResult;
}

// JSON to FEEL and back (contract C1 `toJson` and `fromJson`), plus the two shapes the environment needs.
export interface FeelCodec {
  toJson(value: FeelValue): Json;
  context(variables: JsonObject): FeelContext;
  dateTime(iso: string): FeelDateTime;
}

export const DEFAULT_LIMITS: FeelLimits = Object.freeze({ maxSteps: 100_000, maxListLength: 100_000, maxDepth: 64 });

export function fromFeelEvaluator(feel: Pick<FeelEvaluator, 'evaluate'>, codec: FeelCodec, limits: FeelLimits = DEFAULT_LIMITS): ExpressionEvaluator {
  return {
    evaluate(program, { variables, now }) {
      if (program.kind !== 'expression' && program.kind !== 'unaryTests') return { ok: false, message: `${program.kind} program given to the FEEL evaluator` };
      const result = feel.evaluate(program, { variables: codec.context(variables), now: codec.dateTime(now), limits });
      if (result.failure) return { ok: false, message: `${result.failure.code}: ${result.failure.message}` };
      return { ok: true, value: codec.toJson(result.value), ...(result.warnings.length ? { warnings: result.warnings } : {}) };
    },
  };
}

/** Evaluates one language's programs; rice-flow-xpath and rice-flow-juel provide them. */
export interface LanguageEvaluator<P> {
  evaluate(program: P, context: ExpressionContext): ExpressionResult;
}

/**
 * One evaluator for every IR program kind. A program whose language has no evaluator, and an unevaluable program (valid in
 * no supported language), fails, which the engine raises as an incident.
 */
export function byLanguage(languages: {
  readonly feel: ExpressionEvaluator;
  readonly xpath?: LanguageEvaluator<IrXPathProgram>;
  readonly juel?: LanguageEvaluator<IrJuelProgram>;
}): ExpressionEvaluator {
  return {
    evaluate(program, context) {
      switch (program.kind) {
        case 'xpath':
          return languages.xpath ? languages.xpath.evaluate(program, context) : { ok: false, message: 'no XPath evaluator is configured' };
        case 'juel':
          return languages.juel ? languages.juel.evaluate(program, context) : { ok: false, message: 'no JUEL evaluator is configured' };
        case 'variable':
          return { ok: true, value: Object.hasOwn(context.variables, program.source) ? (context.variables[program.source] ?? null) : null };
        case 'unevaluable':
          return { ok: false, message: `expression ${JSON.stringify(program.source)} compiles in no supported language (${program.reason})` };
        default:
          return languages.feel.evaluate(program as FeelProgram, context);
      }
    },
  };
}
