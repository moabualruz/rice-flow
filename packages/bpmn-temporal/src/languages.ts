// The expression languages a BPMN worker runs, wired once for the workflow bundle, the runtime services worker (U12) and
// the end-to-end harness (U19): the pinned rice-flow-feel evaluator behind the engine's FEEL codec. Portable.
//
// The compile side (`bpmnCompilerLanguages`) and the run side (`bpmnExpressionEvaluator`) come from one place, so a
// deployment never compiles a program for an evaluator the worker does not run.
//
// XPath and JUEL join here through the engine's `byLanguage` dispatcher when rice-flow-xpath and the JUEL language
// evaluator land (owner ruling: every expression language a model uses runs).
import {
  DEFAULT_LIMITS,
  type ExpressionEvaluator,
  type FeelCodec,
  fromFeelEvaluator,
  type Json,
  type JsonObject,
} from '@moabualruz/rice-flow-bpmn-runtime';
import { createFeelEvaluator, type FeelContext, type FeelDateTime, type FeelEvaluator, fromJson, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';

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
}

/** The languages of this build. One call per worker or deployment service; evaluators are stateless. */
export function bpmnLanguages(): BpmnLanguages {
  return { feel: createFeelEvaluator() };
}

/** What the BPMN compiler (`compileBpmn` options) takes from the languages of this build. */
export function bpmnCompilerLanguages(languages: BpmnLanguages = bpmnLanguages()) {
  return { feel: languages.feel };
}

/** The engine's `env.feel`: every program kind of the IR, evaluated by the languages of this build. */
export function bpmnExpressionEvaluator(languages: BpmnLanguages = bpmnLanguages()): ExpressionEvaluator {
  return fromFeelEvaluator(languages.feel, feelCodec, DEFAULT_LIMITS);
}
