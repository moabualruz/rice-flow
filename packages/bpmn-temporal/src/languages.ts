// The expression languages a BPMN worker runs, wired once for the workflow bundle, the runtime services worker (U12) and
// the end-to-end harness (U19): FEEL (rice-flow-feel), XPath 1.0 (rice-flow-xpath) and JUEL (rice-flow-juel), behind the
// engine's `byLanguage` dispatcher. Owner ruling: every expression language a model uses runs. Portable.
//
// The compile side (`bpmnCompilerLanguages`) and the run side (`bpmnExpressionEvaluator`) come from one place, so a
// deployment never compiles a program for an evaluator the worker does not run.
import { byLanguage, DEFAULT_LIMITS, type ExpressionEvaluator, type FeelCodec, fromFeelEvaluator, type Json, type JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { createFeelEvaluator, type FeelContext, type FeelDateTime, type FeelEvaluator, fromJson, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import { type JuelLanguageEvaluator, juelCompiler, juelLanguageEvaluator } from '@moabualruz/rice-flow-juel';
import { xpathCompiler, xpathLanguageEvaluator } from '@moabualruz/rice-flow-xpath';

/** JSON variables and ISO 8601 workflow time to FEEL values, and FEEL results back to JSON. */
export const feelCodec: FeelCodec = {
  toJson: (value) => toJson(value) as Json,
  context: (variables: JsonObject) => fromJson(variables) as FeelContext,
  dateTime: (iso: string) => {
    const value = parseDateTime(iso);
    if (!value) throw new RangeError(`not an ISO 8601 date and time: ${iso}`);
    return value as FeelDateTime;
  },
};

export interface BpmnLanguages {
  /** The FEEL evaluator; it compiles at deploy time and evaluates in the workflow. */
  readonly feel: FeelEvaluator;
  /** Optional JUEL evaluator (for example with bean bindings); defaults to `juelLanguageEvaluator`. */
  readonly juel?: JuelLanguageEvaluator;
}

/** The languages of this build. One call per worker or deployment service; evaluators are stateless. */
export function bpmnLanguages(): BpmnLanguages {
  return { feel: createFeelEvaluator() };
}

/** The compiler options (`compileBpmn`) of the languages of this build: FEEL plus the XPath and JUEL compilers. */
export function bpmnCompilerLanguages(languages: BpmnLanguages = bpmnLanguages()) {
  return { feel: languages.feel, languages: { xpath: xpathCompiler, juel: juelCompiler } } as const;
}

/** The engine's `env.feel`: every program kind of the IR, evaluated by the languages of this build. */
export function bpmnExpressionEvaluator(languages: BpmnLanguages = bpmnLanguages()): ExpressionEvaluator {
  return byLanguage({ feel: fromFeelEvaluator(languages.feel, feelCodec, DEFAULT_LIMITS), xpath: xpathLanguageEvaluator, juel: languages.juel ?? juelLanguageEvaluator });
}
