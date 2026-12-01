// The expression languages the test workers run, wired the way a production worker wires them: the pinned rice-flow-feel
// evaluator (U01) behind the engine's FEEL codec. Portable: it runs inside the workflow bundle.
//
// Pending, per the coordinator's wiring ruling: when `byLanguage` (rice-flow-bpmn-runtime), `xpathLanguageEvaluator`
// (rice-flow-xpath) and the JUEL language evaluator (U13/U14) land, this module returns
// `byLanguage({ feel, xpath: xpathLanguageEvaluator, juel })`, and `compile.mjs` passes the matching compilers, so the
// MIWG run proof covers every language a model uses.
import { DEFAULT_LIMITS, type ExpressionEvaluator, type FeelCodec, fromFeelEvaluator, type Json, type JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { createFeelEvaluator, fromJson, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import type { FeelContext, FeelDateTime } from '@moabualruz/rice-flow-feel';

const codec: FeelCodec = {
  toJson: (value) => toJson(value) as Json,
  context: (variables: JsonObject) => fromJson(variables) as FeelContext,
  dateTime: (iso: string) => {
    const value = parseDateTime(iso);
    if (!value) throw new RangeError(`not an ISO 8601 date and time: ${iso}`);
    return value as FeelDateTime;
  },
};

export const feel = createFeelEvaluator();

export const expressions: ExpressionEvaluator = fromFeelEvaluator(feel, codec, DEFAULT_LIMITS);
