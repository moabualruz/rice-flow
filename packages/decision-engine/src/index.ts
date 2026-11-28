// @moabualruz/rice-flow-decision-engine: bounded decision evaluation for the rice-flow-bounded-v1 profile.
// Every evaluation runs inside the killable worker boundary; this entry never evaluates in-process
// and never imports a third-party evaluator (that happens only inside a worker started for that
// explicit identity).

export { DEFAULT_SAFETY_MARGIN_MS, EvaluatorPool, evaluatorIdentity, implementationFiles, type PoolOptions, type PoolStats } from './boundary/pool.js';
export type { EngineKind } from './boundary/protocol.js';
export { type CompileResult, compileDecisionModel } from './canonical.js';
export { ExportError, type ExportOptions, type ExportResult, exportDmnXml } from './dmn-export.js';
export { type ImportResult, importDmnXml } from './dmn-import.js';
export { createDecisionEvaluator, type DecisionEvaluator, type DecisionEvaluatorOptions, type EvaluatorEngine, type EvaluatorPurpose } from './evaluator.js';
export { type FactValidation, isSupportedZone, type SanitizedFacts, sanitizeFacts, validateFacts } from './facts.js';
export { AUTHORED_OUTCOMES, BOUNDS, DECISION_OUTCOMES, FLOKEN_EVALUATOR, OWNED_EVALUATOR, OWNED_IMPLEMENTATION_VERSION, PROFILE } from './profile.js';
export { type DecisionReleaseRef, DecisionReleaseRegistry, type InterchangeResult, type RegisterResult, type ReleaseRole, type ResolveResult, semanticHashOf } from './release.js';
export type {
  BoundedRelease,
  DecisionOutcome,
  DecisionResult,
  DecisionStatus,
  Diagnostic,
  EvaluatorIdentity,
  EvaluatorPin,
  JsonValue,
  TraceEntry,
} from './types.js';
export { localDateAt } from './zones.js';
