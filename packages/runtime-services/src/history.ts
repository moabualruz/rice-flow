// Process instance history queries of the Camunda 8.10 API.
//
// Shapes follow the Camunda documentation and the Apache-2.0 Camunda client types (see NOTICE). PROVISIONAL until the
// golden recordings settle it: the call hierarchy lists the root instance first and ends with the instance itself.
import { type RiceFlowStore, StoreError } from '@moabualruz/rice-flow-store';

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
      return chain.reverse();
    },
  };
}

export type HistoryService = ReturnType<typeof createHistoryService>;
