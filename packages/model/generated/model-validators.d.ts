/* Generated from the canonical model schema and the rice-flow-bounded-v1 profile. Do not edit; run npm run generate -w @moabualruz/rice-flow-model. */
import type { WorkflowModel } from './workflow-model.js';
import type { DecisionModel } from './decision-model.js';

export interface ModelSchemaError {
  readonly instancePath: string;
  readonly schemaPath: string;
  readonly keyword: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly message?: string;
}

export interface GeneratedModelValidator<T> {
  (value: unknown): value is T;
  errors?: ReadonlyArray<ModelSchemaError> | null;
}

export declare const validateWorkflowModel: GeneratedModelValidator<WorkflowModel>;
export declare const validateDecisionModel: GeneratedModelValidator<DecisionModel>;
