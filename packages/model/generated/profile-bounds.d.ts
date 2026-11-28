/* Generated from the canonical model schema and the rice-flow-bounded-v1 profile. Do not edit; run npm run generate -w @moabualruz/rice-flow-model. */
export declare const MODEL_PROFILE: {
  readonly id: "rice-flow-bounded-v1";
  readonly formatVersion: 1;
  readonly configurationVersion: 1;
  readonly scope: string;
  readonly inputsSha256: string;
};
export type ModelBoundId =
  | "workflow.model.maxNodes"
  | "workflow.model.maxEdges"
  | "workflow.model.maxNestingDepth"
  | "workflow.subflow.maxDepth"
  | "workflow.parallel.maxBranches"
  | "workflow.choice.maxPredicates"
  | "workflow.execution.maxConcurrentActivities"
  | "workflow.repeat.maxIterations"
  | "workflow.timer.maxHorizonSeconds"
  | "workflow.wait.maxDeadlineSeconds"
  | "workflow.inbox.maxBufferedEvents"
  | "workflow.model.maxSemanticJsonBytes"
  | "workflow.layout.maxJsonBytes"
  | "workflow.model.maxIdChars"
  | "workflow.model.maxLabelChars"
  | "workflow.payload.maxActivityPayloadBytes"
  | "workflow.execution.continueAsNewAtHistoryEvents"
  | "workflow.execution.continueAsNewAtHistoryBytes"
  | "temporal.historyCountSuggestContinueAsNew"
  | "temporal.historySizeSuggestContinueAsNew"
  | "temporal.historyCountWarn"
  | "temporal.historyCountError"
  | "temporal.historySizeWarn"
  | "temporal.historySizeError"
  | "temporal.blobSizeWarnBytes"
  | "temporal.blobSizeWarnBytesDocumented"
  | "temporal.blobSizeErrorBytes"
  | "api.command.maxPayloadBytes"
  | "api.command.maxModelPayloadBytes"
  | "evidence.metadata.maxBytes"
  | "evidence.upload.maxBytes"
  | "validation.report.maxDiagnostics"
  | "decision.release.maxDecisions"
  | "decision.drg.maxDependencyDepth"
  | "decision.table.maxRules"
  | "decision.table.maxInputColumns"
  | "decision.table.maxOutputColumns"
  | "decision.release.maxInputData"
  | "decision.release.maxXmlBytes"
  | "feel.expression.maxChars"
  | "feel.expression.maxAstNodes"
  | "feel.expression.maxDepth"
  | "feel.list.maxLiteralItems"
  | "decision.evaluation.maxTimeMs"
  | "decision.evaluation.maxHeapMiB"
  | "decision.evaluation.maxDiagnostics"
  | "decision.evaluation.maxResultBytes"
  | "editor.ios.minTargetPt"
  | "editor.android.minTargetDp"
  | "editor.web.minTargetCssPx"
  | "editor.frameBudgetMs"
  | "editor.phone.openMaxModelMs"
  | "editor.tablet.openMaxModelMs"
  | "editor.commandFeedbackMs"
  | "editor.native.maxAuthoringMemoryMiB"
  | "workflow.model.maxDecisionReleases"
  | "workflow.model.maxInputs"
  | "workflow.model.maxBindings"
  | "model.maxBindingNameChars"
  | "model.maxFactPathChars"
  | "model.maxStringLiteralChars"
  | "model.maxEnumValues";
export declare const MODEL_BOUNDS: Readonly<Record<ModelBoundId, number>>;
export declare const MODEL_LOCAL_BOUNDS: Readonly<Record<string, number>>;
export declare const MODEL_ROUTES: {
  readonly requiredRoutes: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly decisionOutcomes: { readonly required: ReadonlyArray<string>; readonly additional: ReadonlyArray<string> };
};
export type ModelEvaluatorRole = "activatable" | "differential-oracle";
export interface ModelEvaluatorIdentity {
  readonly id: string;
  readonly kind: string;
  readonly version: string;
  readonly role: ModelEvaluatorRole;
}
export declare const MODEL_EVALUATORS: ReadonlyArray<ModelEvaluatorIdentity>;
export declare const MODEL_STABLE_ID: { readonly pattern: string; readonly maxLength: number };
