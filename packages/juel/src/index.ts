// @moabualruz/rice-flow-juel: Jakarta Expression Language 2.2 as Camunda 7 models use it (plan contract C10).

export { type CamundaFunctionOptions, camundaFunctions } from './camunda.js';
export { compileJuelCollection, juelCollectionSource } from './collection.js';
export {
  compileJuel,
  createJuelEvaluator,
  DEFAULT_JUEL_LIMITS,
  evaluateProgram,
  JUEL_EVALUATOR_ID,
  type JuelRangedDiagnostics,
  juelCompiler,
  juelIdentity,
  juelToFeel,
} from './evaluator.js';
export { analyzeJuelAst, expectedTypeOf, type JuelAstFacts, toIrJuelProgram, toJuelProgram } from './ir.js';
export { METHOD_TABLE } from './methods.js';
export {
  beanResolver,
  createJuelLanguageEvaluator,
  executionResolver,
  type JuelLanguageContext,
  type JuelLanguageEvaluator,
  type JuelLanguageEvaluatorOptions,
  type JuelLanguageResult,
  juelLanguageEvaluator,
  readOnlyExecution,
  withFallbackResolver,
} from './runtime.js';
export type * from './types.js';
export { fromJson, hostValue, toJson } from './values.js';
