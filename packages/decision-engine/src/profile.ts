// Profile constants consumed from the PR01 contract authority (@moabualruz/rice-flow-model, generated from
// packages/models/profile/rice-flow-bounded-v1.json). Nothing here restates a bound value: every
// numeric limit is read from MODEL_BOUNDS so a profile revision changes the adapter in one place.
import { MODEL_BOUNDS, MODEL_EVALUATORS, MODEL_PROFILE, MODEL_ROUTES } from '@moabualruz/rice-flow-model';

export const PROFILE = Object.freeze({ id: MODEL_PROFILE.id, configurationVersion: MODEL_PROFILE.configurationVersion });

export const BOUNDS = Object.freeze({
  maxDecisions: MODEL_BOUNDS['decision.release.maxDecisions'],
  maxDependencyDepth: MODEL_BOUNDS['decision.drg.maxDependencyDepth'],
  maxRules: MODEL_BOUNDS['decision.table.maxRules'],
  maxInputColumns: MODEL_BOUNDS['decision.table.maxInputColumns'],
  maxOutputColumns: MODEL_BOUNDS['decision.table.maxOutputColumns'],
  maxInputData: MODEL_BOUNDS['decision.release.maxInputData'],
  maxXmlBytes: MODEL_BOUNDS['decision.release.maxXmlBytes'],
  maxExpressionChars: MODEL_BOUNDS['feel.expression.maxChars'],
  maxAstNodes: MODEL_BOUNDS['feel.expression.maxAstNodes'],
  maxAstDepth: MODEL_BOUNDS['feel.expression.maxDepth'],
  maxListItems: MODEL_BOUNDS['feel.list.maxLiteralItems'],
  maxTimeMs: MODEL_BOUNDS['decision.evaluation.maxTimeMs'],
  maxHeapMiB: MODEL_BOUNDS['decision.evaluation.maxHeapMiB'],
  maxDiagnostics: MODEL_BOUNDS['decision.evaluation.maxDiagnostics'],
  maxResultBytes: MODEL_BOUNDS['decision.evaluation.maxResultBytes'],
  maxStringChars: MODEL_BOUNDS['model.maxStringLiteralChars'],
  maxFactPathChars: MODEL_BOUNDS['model.maxFactPathChars'],
});

/**
 * Adapter-local bounds that the profile does not name. Reported to the profile owner as proposals;
 * each is conservative (exceeding it fails closed with an error outcome, never a permit).
 */
export const ADAPTER_BOUNDS = Object.freeze({
  /** Nesting of plain fact objects (declared fact paths are at most this deep). */
  maxFactDepth: 8,
  /** Total nodes in one submitted fact document. */
  maxFactNodes: 1024,
  /** Nesting of DMN item definition components. */
  maxItemDepth: 8,
  /** Concurrently queued evaluations per pool before new requests fail closed. */
  maxQueued: 1000,
  /** Releases cached per worker. */
  maxCachedReleases: 64,
});

/** Required plus additional decision outcomes, from the contract route table (closes oq.decision-outcome-enum). */
export const DECISION_OUTCOMES = Object.freeze([...MODEL_ROUTES.decisionOutcomes.required, ...MODEL_ROUTES.decisionOutcomes.additional]) as ReadonlyArray<string>;

/**
 * The one shared definition of the decision outcome column, used by the canonical compiler, the DMN importer
 * and the evaluator: exactly one output may identify the disposition, and both its id and name are outcome.
 * Canonical outputs use their id as their name. A one-sided spelling is rejected instead of being ignored.
 */
export const OUTCOME_OUTPUT = 'outcome';
type OutcomeColumn = { readonly id: string; readonly name: string };
export const isOutcomeColumn = (column: OutcomeColumn): boolean => column.id === OUTCOME_OUTPUT && column.name === OUTCOME_OUTPUT;
export function outcomeColumnProblem(columns: ReadonlyArray<OutcomeColumn>): { readonly code: string; readonly message: string } | null {
  const candidates = columns.filter((column) => column.id === OUTCOME_OUTPUT || column.name === OUTCOME_OUTPUT);
  if (candidates.some((column) => !isOutcomeColumn(column))) return { code: 'outcome.ambiguous-column', message: 'An outcome output must have both id and name outcome' };
  if (candidates.length > 1) return { code: 'outcome.duplicate-column', message: 'A decision has at most one outcome output' };
  return null;
}

/** Outcomes a reviewed table may author in its `outcome` output. conflict and error are adapter-only. */
export const AUTHORED_OUTCOMES = Object.freeze(['permit', 'deny', 'unknown', 'require-evidence', 'hold'] as const);

/** The only accepted DMN model namespace: the proven DMN 1.5 subset. */
export const DMN15_MODEL_NS = 'https://www.omg.org/spec/DMN/20230324/MODEL/';
export const DMN15_FEEL_NS = 'https://www.omg.org/spec/DMN/20230324/FEEL/';
/** Layout namespaces: DMNDI content is kept apart from semantics and never evaluated. */
export const LAYOUT_NAMESPACES = Object.freeze([
  'https://www.omg.org/spec/DMN/20230324/DMNDI/',
  'http://www.omg.org/spec/DMN/20180521/DI/',
  'http://www.omg.org/spec/DMN/20180521/DC/',
]);

function profileEvaluator(id: string, kind: string, role: string) {
  const entry = MODEL_EVALUATORS.find((e) => e.id === id && e.kind === kind);
  // Fail closed at load: the engine identities must be exactly the profile's dmn.evaluator-identity entries.
  if (entry === undefined || entry.role !== role) throw new Error(`Evaluator ${id} ${kind} is not a ${role} identity of the profile`);
  return Object.freeze({ id: entry.id, kind: entry.kind, version: entry.version });
}

/** Implementation release, distinct from the immutable profile's evaluator contract version (1.0.0).
 * 1.0.1 binds caller-side resource and result admission to the implementation digest. The profile's
 * 100 ms decision-evaluation wall-time bound is measured inside the worker, including release cache
 * installation and evaluation. IPC, queueing and caller-thread stalls are not evaluation. The separate
 * safety kill bounds a non-answering worker; it never admits an evaluation measured over 100 ms.
 * No profile capability, bound, evaluator contract version or model identity changes in this release.
 */
export const OWNED_IMPLEMENTATION_VERSION = '1.0.1';

/** Owned bounded evaluator identity (profile role activatable). */
export const OWNED_EVALUATOR = profileEvaluator('@moabualruz/rice-flow-decision-engine', 'bounded-table', 'activatable');
/** Pinned third-party candidate identity (profile role differential-oracle; never activatable). */
export const FLOKEN_EVALUATOR = profileEvaluator('@floken-io/dmn', 'floken-guarded', 'differential-oracle');
