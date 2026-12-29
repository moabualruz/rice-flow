// `rf.decision`, the activity a business rule task runs (ADR 0001 section 5): evaluate a deployed decision with the DMN
// evaluator (plan contract C2) in an activity, so the result is recorded in history and replay never re-evaluates, then
// write the Camunda decision instance rows. The evaluator is injected (rice-flow-dmn, U04).
import type { Json, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import type { DecisionActivityInput, DecisionActivityResult } from '@moabualruz/rice-flow-bpmn-temporal';
import { createDmnEvaluator } from '@moabualruz/rice-flow-dmn';
import {
  createFeelEvaluator,
  DEFAULT_LIMITS,
  type FeelContext,
  type FeelDateTime,
  type FeelEvaluator,
  fromJson,
  isDiagnostics,
  parseDateTime,
  toJson,
} from '@moabualruz/rice-flow-feel';
import { parseDmn } from '@moabualruz/rice-flow-interchange';
import type { DmnDecisionTable, DmnDefinitions } from '@moabualruz/rice-flow-interchange/dmn/types';
import { type EntityRow, type RiceFlowStore, StoreError } from '@moabualruz/rice-flow-store';
import { deploymentMembers } from './membership.js';
import type { DecisionEvaluation, DecisionEvaluator } from './ports.js';

export type { DecisionActivityInput, DecisionActivityResult };

export function createDecisionActivity(options: { readonly store: RiceFlowStore; readonly evaluator?: DecisionEvaluator }) {
  const { store } = options;
  return async function decide(input: DecisionActivityInput): Promise<DecisionActivityResult> {
    const scope = input.processInstanceKey ?? input.processDefinitionKey ?? 'none';
    const evaluationKey = (await store.projections.allocateKeys(1, `decision/${JSON.stringify([input.tenantId, scope, input.requestId])}`)).start;
    const result = ({ decisionEvaluationKey, output, failure }: DecisionActivityResult): DecisionActivityResult => ({
      decisionEvaluationKey,
      output,
      ...(failure !== undefined ? { failure } : {}),
    });
    const saved = await store.projections.decision(evaluationKey);
    if (saved) return result(saved);
    if (!options.evaluator) throw new StoreError('unavailable', 'no DMN evaluator is configured');
    let key = input.decisionDefinitionKey;
    if (!key && input.binding?.mode === 'deployment') {
      const parent = input.processDefinitionKey ? await store.projections.get('processDefinition', input.processDefinitionKey) : undefined;
      const members = await deploymentMembers(store, input.tenantId, parent?.deploymentKey);
      key = members?.find((m) => m.decisionDefinition?.decisionDefinitionId === input.decisionId)?.decisionDefinition?.decisionDefinitionKey;
      if (!key) throw new StoreError('not-found', `no decision ${input.decisionId} matches the deployment binding`);
    }
    const definition = key
      ? ((await store.projections.get('decisionDefinition', key)) as Record<string, unknown> | undefined)
      : await store.projections.latestVersion('decisionDefinition', input.decisionId, input.tenantId);
    if (!definition) throw new StoreError('not-found', `decision ${input.decisionId} is not deployed`);
    const drg = (await store.projections.get('decisionRequirements', String(definition.decisionRequirementsKey))) as Record<string, unknown> | undefined;
    if (!drg || typeof drg.xml !== 'string') throw new StoreError('not-found', `decision requirements of ${input.decisionId} not found`);
    const evaluation = await options.evaluator.evaluate({
      decisionRequirementsXml: drg.xml,
      decisionId: String(definition.decisionDefinitionId),
      input: input.variables,
      now: input.now,
    });
    const rows = evaluation.decisions.map((d, i) => ({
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
    })) as EntityRow<'decisionInstance'>[];
    return result(
      await store.projections.commitDecision(
        {
          decisionEvaluationKey: evaluationKey,
          decisionDefinitionKey: String(definition.decisionDefinitionKey),
          decisionDefinitionVersion: Number(definition.version),
          output: evaluation.failure ? null : evaluation.output,
          ...(evaluation.failure ? { failure: evaluation.failure.message } : {}),
        },
        rows,
      ),
    );
  };
}

function evalFeelJson(feel: FeelEvaluator, text: string | undefined, scopeVars: JsonObject, now: FeelDateTime): Json {
  if (text === undefined || text.trim() === '') return null;
  const program = feel.compileExpression(text, Object.keys(scopeVars));
  if (isDiagnostics(program)) return null;
  const res = feel.evaluate(program, { variables: fromJson(scopeVars) as FeelContext, now, limits: DEFAULT_LIMITS });
  return res.failure ? null : (toJson(res.value) as Json);
}

function rawTablesById(definitions: DmnDefinitions): Map<string, DmnDecisionTable> {
  const tables = new Map<string, DmnDecisionTable>();
  for (const el of definitions.drgElements) {
    if (el.kind === 'decision' && el.id && el.decisionLogic?.kind === 'decisionTable') tables.set(el.id, el.decisionLogic);
  }
  return tables;
}

/** Evaluates deployed DMN 1.5 requirements XML with `@moabualruz/rice-flow-dmn`. */
export function createDmnDecisionEvaluator(feel: FeelEvaluator = createFeelEvaluator()): DecisionEvaluator {
  const dmn = createDmnEvaluator(feel);
  return {
    async evaluate({ decisionRequirementsXml, decisionId, input, now }): Promise<DecisionEvaluation> {
      const { definitions } = await parseDmn(decisionRequirementsXml);
      const compiled = dmn.compile(definitions, []);
      if (compiled.kind === 'diagnostics') {
        return {
          output: null,
          decisions: [],
          failure: { decisionId, message: compiled.diagnostics.map((d) => d.message).join('; ') },
        };
      }
      const instant = parseDateTime(now);
      if (!instant) throw new StoreError('invalid-argument', `invalid DMN evaluation timestamp: ${now}`);
      const evaluated = dmn.evaluateDecisionById(compiled, decisionId, fromJson(input) as FeelContext, { now: instant, limits: DEFAULT_LIMITS });
      const model = compiled.models[compiled.namespace];
      const tables = rawTablesById(definitions);
      const traceIdMap = new Map<string, string>();
      for (const [id, element] of Object.entries(model.elements)) {
        if (element.kind === 'decision') traceIdMap.set(element.name, id);
      }
      const scopeVars: Record<string, Json> = Object.assign(Object.create(null), input);
      let firstFailure: { decisionId: string; message: string } | undefined;
      const decisions = evaluated.decisions.map((trace) => {
        const xmlId = traceIdMap.get(trace.id) ?? model.byName[trace.id] ?? trace.id;
        const element = model.elements[xmlId];
        const logic = element?.kind === 'decision' ? element.logic : undefined;
        const type = logic?.kind === 'decisionTable' || tables.has(xmlId) ? 'DECISION_TABLE' : logic?.kind === 'literal' ? 'LITERAL_EXPRESSION' : 'UNSPECIFIED';
        const rawTable = tables.get(xmlId);
        const inputs = (rawTable?.inputs ?? []).map((clause, index) => ({
          inputId: clause.id ?? `input-${index + 1}`,
          inputName: clause.label ?? clause.inputExpression?.text ?? clause.id ?? '',
          inputValue: JSON.stringify(evalFeelJson(feel, clause.inputExpression?.text, scopeVars, instant)),
        }));
        const rules = logic?.kind === 'decisionTable' ? logic.rules : [];
        const indexes = new Map<string, number>();
        rules.forEach(({ id }, index) => {
          if (!indexes.has(id)) indexes.set(id, index);
        });
        const matchedRules = trace.matchedRules.map((ruleId, matchIndex) => {
          const index = indexes.get(ruleId) ?? -1;
          const ruleIndex = index >= 0 ? index + 1 : 0;
          if (rawTable?.hitPolicy === 'FIRST' && matchIndex > 0) return { ruleId, ruleIndex, evaluatedOutputs: [] };
          const rawRule = index >= 0 ? rawTable?.rules[index] : undefined;
          const evaluatedOutputs = (rawTable?.outputs ?? []).map((outClause, outIndex) => ({
            outputId: outClause.id ?? `output-${outIndex + 1}`,
            outputName: outClause.label ?? outClause.name ?? outClause.id ?? '',
            outputValue: JSON.stringify(evalFeelJson(feel, rawRule?.outputEntries[outIndex]?.text, scopeVars, instant)),
            ruleId,
            ruleIndex,
          }));
          return { ruleId, ruleIndex, evaluatedOutputs };
        });
        const resultJson = toJson(trace.result) as Json;
        if (element?.name) scopeVars[element.name] = resultJson;
        if (!firstFailure && trace.errors.length > 0) {
          firstFailure = { decisionId: xmlId, message: trace.errors.join('; ') };
        }
        return {
          id: xmlId,
          name: element?.name ?? trace.id,
          type,
          result: resultJson,
          matchedRules,
          inputs,
        };
      });
      const output = toJson(evaluated.outputs[decisionId] ?? null) as Json;
      return firstFailure ? { output: null, decisions, failure: firstFailure } : { output, decisions };
    },
  };
}
