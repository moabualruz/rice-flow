// Process instance history queries of the Camunda 8.10 API.
//
// Shapes follow the Camunda documentation, the Apache-2.0 Camunda client types (see NOTICE) and the call-hierarchy
// golden recording: root instances return an empty list, and child instances list the ancestry from root down to the
// instance itself.
import { type RiceFlowStore, StoreError, toCamundaItem } from '@moabualruz/rice-flow-store';

export interface SequenceFlowItem {
  readonly sequenceFlowId: string;
  readonly processInstanceKey: string;
  readonly rootProcessInstanceKey: string | null;
  readonly processDefinitionKey: string | null;
  readonly processDefinitionId: string | null;
  readonly elementId: string;
  readonly tenantId: string;
}

export interface CallHierarchyEntry {
  readonly processInstanceKey: string;
  readonly processDefinitionKey: string;
  readonly processDefinitionName: string;
}

/** Bound on the walk: a call chain deeper than this is a data fault, not a real hierarchy. */
const MAX_DEPTH = 1000;

export function createHistoryService(options: { readonly store: RiceFlowStore }) {
  const { store } = options;
  return {
    /** `GET /v2/process-instances/{key}/sequence-flows`: every sequence flow the instance took, in the order taken. */
    async sequenceFlows(processInstanceKey: string): Promise<{ items: SequenceFlowItem[] }> {
      if (!(await store.projections.get('processInstance', processInstanceKey))) throw new StoreError('not-found', `Process instance with key ${processInstanceKey} not found`);
      const page = await store.projections.query('sequenceFlow', {
        where: { kind: 'field', field: 'processInstanceKey', cond: { eq: processInstanceKey } },
        sort: [{ field: 'flowKey', order: 'ASC' }],
        page: { mode: 'offset', from: 0, limit: 10_000 },
        totalCap: 10_000,
      });
      return { items: page.rows.map((row) => toCamundaItem('sequenceFlow', row) as unknown as SequenceFlowItem) };
    },
    /** `GET /v2/process-instances/{key}/call-hierarchy`: the instance's ancestry up to the root instance. */
    async callHierarchy(processInstanceKey: string): Promise<CallHierarchyEntry[]> {
      const chain: CallHierarchyEntry[] = [];
      const seen = new Set<string>();
      let key: string | null = processInstanceKey;
      while (key !== null) {
        if (seen.has(key) || chain.length >= MAX_DEPTH) throw new StoreError('invalid-state', `the call hierarchy of ${processInstanceKey} does not end at a root`);
        seen.add(key);
        const instance = (await store.projections.get('processInstance', key)) as Record<string, unknown> | undefined;
        if (!instance) {
          if (chain.length === 0) throw new StoreError('not-found', `Process instance with key ${processInstanceKey} not found`);
          break;
        }
        const definitionKey = String(instance.processDefinitionKey);
        const definition = (await store.projections.get('processDefinition', definitionKey)) as Record<string, unknown> | undefined;
        chain.push({
          processInstanceKey: key,
          processDefinitionKey: definitionKey,
          processDefinitionName: String(instance.processDefinitionName ?? definition?.name ?? instance.processDefinitionId ?? ''),
        });
        key = (instance.parentProcessInstanceKey as string | null) ?? null;
      }
      return chain.length <= 1 ? [] : chain.reverse();
    },
    /** `POST /v2/process-instances/{key}/deletion`: delete history of a completed or terminated process instance. */
    async deleteProcessInstance(processInstanceKey: string): Promise<boolean> {
      return store.projections.deleteProcessInstance(processInstanceKey);
    },
    /** `POST /v2/decision-instances/{key}/deletion`: delete all decision instance rows of a decision evaluation key. */
    async deleteDecisionInstance(decisionEvaluationKey: string): Promise<number> {
      return store.projections.deleteDecisionInstance(decisionEvaluationKey);
    },
  };
}

export type HistoryService = ReturnType<typeof createHistoryService>;
