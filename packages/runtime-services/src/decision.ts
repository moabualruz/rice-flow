// `rf.decision`, the activity a business rule task runs (ADR 0001 section 5): evaluate a deployed decision with the DMN
// evaluator (plan contract C2) in an activity, so the result is recorded in history and replay never re-evaluates, then
// write the Camunda decision instance rows. The evaluator is injected (rice-flow-dmn, U04).
import type { Json, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { type RiceFlowStore, type RowWrite, StoreError } from '@moabualruz/rice-flow-store';
import type { DecisionEvaluator } from './ports.js';

export interface DecisionActivityInput {
  readonly requestId: string;
  readonly tenantId: string;
  readonly decisionId: string;
  /** `latest` (default) or a pinned decision definition key. */
  readonly decisionDefinitionKey?: string;
  readonly variables: JsonObject;
  /** Workflow time (ISO 8601) the evaluation reads as now(). */
  readonly now: string;
  readonly processInstanceKey?: string | null;
  readonly processDefinitionKey?: string | null;
  readonly elementInstanceKey?: string | null;
  readonly rootProcessInstanceKey?: string | null;
  readonly businessId?: string | null;
}

export interface DecisionActivityResult {
  readonly decisionEvaluationKey: string;
  readonly output: Json;
  /** Set when evaluation failed; the workflow raises a DECISION_EVALUATION_ERROR incident. */
  readonly failure?: string;
}

export function createDecisionActivity(options: { readonly store: RiceFlowStore; readonly evaluator?: DecisionEvaluator }) {
  const { store } = options;
  return async function decide(input: DecisionActivityInput): Promise<DecisionActivityResult> {
    if (!options.evaluator) throw new StoreError('unavailable', 'no DMN evaluator is configured');
    const definition = input.decisionDefinitionKey
      ? ((await store.projections.get('decisionDefinition', input.decisionDefinitionKey)) as Record<string, unknown> | undefined)
      : ((
          await store.projections.search('decisionDefinition', {
            filter: { decisionDefinitionId: input.decisionId, tenantId: input.tenantId },
            sort: [{ field: 'version', order: 'DESC' }],
            page: { limit: 1 },
          })
        ).items[0] as Record<string, unknown> | undefined);
    if (!definition) throw new StoreError('not-found', `decision ${input.decisionId} is not deployed`);
    const drg = (await store.projections.get('decisionRequirements', String(definition.decisionRequirementsKey))) as Record<string, unknown> | undefined;
    if (!drg || typeof drg.xml !== 'string') throw new StoreError('not-found', `decision requirements of ${input.decisionId} not found`);
    const evaluation = await options.evaluator.evaluate({
      decisionRequirementsXml: drg.xml,
      decisionId: String(definition.decisionDefinitionId),
      input: input.variables,
      now: input.now,
    });
    // Stable per request: a retried activity reuses the evaluation key and rewrites the same decision instance rows.
    const scope = input.processInstanceKey ?? 'none';
    const evaluationKey = (await store.projections.allocateKeys(1, `decision/${scope}/${input.requestId}`)).start;
    const writes: RowWrite[] = evaluation.decisions.map((d, i) => ({
      entity: 'decisionInstance',
      row: {
        businessId: input.businessId ?? null,
        decisionDefinitionId: d.id,
        decisionDefinitionKey: String(definition.decisionDefinitionKey),
        decisionDefinitionName: d.name,
        decisionDefinitionType: d.type,
        decisionDefinitionVersion: Number(definition.version),
        decisionEvaluationInstanceKey: `${evaluationKey}-${i + 1}`,
        decisionEvaluationKey: evaluationKey,
        elementInstanceKey: input.elementInstanceKey ?? null,
        evaluationDate: input.now,
        evaluationFailure: evaluation.failure && evaluation.failure.decisionId === d.id ? evaluation.failure.message : null,
        processDefinitionKey: input.processDefinitionKey ?? null,
        processInstanceKey: input.processInstanceKey ?? null,
        result: JSON.stringify(d.result),
        rootDecisionDefinitionKey: String(definition.decisionDefinitionKey),
        rootProcessInstanceKey: input.rootProcessInstanceKey ?? null,
        state: evaluation.failure && evaluation.failure.decisionId === d.id ? 'FAILED' : 'EVALUATED',
        tenantId: input.tenantId,
        decisionRequirementsKey: String(definition.decisionRequirementsKey),
        evaluatedInputs: d.inputs as unknown as Json,
        matchedRules: d.matchedRules as unknown as Json,
      },
    })) as RowWrite[];
    if (writes.length > 0) await store.projections.write(writes);
    return evaluation.failure
      ? { decisionEvaluationKey: evaluationKey, output: null, failure: evaluation.failure.message }
      : { decisionEvaluationKey: evaluationKey, output: evaluation.output };
  };
}
