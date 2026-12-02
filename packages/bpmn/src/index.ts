// Portable root export of rice-flow-bpmn: the compiled BPMN IR (`rice-flow.bpmn-ir/1`) types, its canonical hash and its
// validator. No Node built-ins, DOM or host globals; the same module runs at deploy time and in the Temporal workflow
// sandbox.

export {
  BOUNDED_EXPORT_CODES,
  type BoundedExportResult,
  type ExportBoundedOptions,
  exportBoundedModelToIr,
} from './bounded.js';
export { BPMN_COMPILE_CODES, type BpmnCompileCode, type BpmnCompileCodeClass, compileCodeClass } from './compiler/codes.js';
export {
  type CompileOptions,
  compileBpmn,
  FEEL_LANGUAGE,
  isDmnModelLanguage,
  isFeelLanguage,
  isJuelLanguage,
  isXPathLanguage,
  type JuelCompiler,
  type ModdleNode,
  type ProcessCompileResult,
  unwrapDmnLiteralExpression,
  XPATH_LANGUAGE,
  type XPathCompiler,
} from './compiler/compile.js';
export { type CronDialect, type CronExpression, type CronResult, isCron, nextCron, parseCron } from './cron.js';
export type { EvaluatorIdentity, FeelCompiler, FeelDiagnostic, FeelDiagnostics, FeelProgram, Json } from './feel-contract.js';
export { computeIrHash, sealIr, type UnsealedBpmnIr } from './hash.js';
export * from './ir.js';
export { IR_VALIDATION_CODES, isValidIr, validateIr } from './validate.js';
