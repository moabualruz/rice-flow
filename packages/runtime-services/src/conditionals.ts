// Root-level conditional start event evaluation (`POST /v2/conditionals/evaluation`): evaluates each active
// process definition's root conditional start events (latest active version per definition id, or a targeted
// `processDefinitionKey`) against the supplied variables and starts one process instance per matching start event.

import type { BpmnIr, IrEventDefinition } from '@moabualruz/rice-flow-bpmn';
import type { EngineOptions, ExpressionEvaluator, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { bpmnExpressionEvaluator, DEFAULT_TENANT, withJuelResolver } from '@moabualruz/rice-flow-bpmn-temporal';
import { type RiceFlowStore, StoreError } from '@moabualruz/rice-flow-store';
import type { JuelBeanService } from './juel.js';
import type { ProcessInstanceGateway } from './ports.js';

export interface EvaluateConditionalsRequest {
  readonly variables: JsonObject;
  readonly tenantId?: string;
  readonly processDefinitionKey?: string;
  readonly now?: string;
  /** Optional idempotency key so retries reuse the evaluation key and started instance key blocks. */
  readonly operationId?: string;
  readonly clock?: { readonly offsetMs?: number; readonly pinnedAtMs?: number | null };
}

export interface EvaluatedConditionalInstance {
  readonly processDefinitionKey: string;
  readonly processInstanceKey: string;
}

export interface EvaluateConditionalsResponse {
  readonly conditionalEvaluationKey: string;
  readonly tenantId: string;
  readonly processInstances: readonly EvaluatedConditionalInstance[];
}

export interface ConditionalEvaluationService {
  evaluate(request: EvaluateConditionalsRequest): Promise<EvaluateConditionalsResponse>;
}

export interface ConditionalEvaluationServiceOptions {
  readonly store: RiceFlowStore;
  readonly gateway: ProcessInstanceGateway;
  readonly evaluator?: ExpressionEvaluator;
  readonly juel?: Pick<JuelBeanService, 'resolver'>;
  readonly now?: () => Date;
  readonly keyBlockSize?: number;
}

const DEFAULT_KEY_BLOCK_SIZE = 1000;

interface ConditionalStart {
  readonly elementId: string;
  readonly def: Extract<IrEventDefinition, { readonly type: 'conditional' }>;
}

function rootConditionalStarts(ir: BpmnIr): readonly ConditionalStart[] {
  const processScope = ir.scopes.find((s) => s.kind === 'process');
  const out: ConditionalStart[] = [];
  for (const element of ir.elements) {
    if (element.kind !== 'startEvent' || element.scope !== processScope?.id) continue;
    const defs: readonly IrEventDefinition[] = element.event.type === 'multiple' ? element.event.definitions : [element.event];
    for (const def of defs) {
      if (def.type === 'conditional') out.push({ elementId: element.id, def });
    }
  }
  return out;
}

export function createConditionalEvaluationService(options: ConditionalEvaluationServiceOptions): ConditionalEvaluationService {
  const { store, gateway } = options;
  const baseEvaluator = options.evaluator ?? bpmnExpressionEvaluator();
  const keyBlockSize = options.keyBlockSize ?? DEFAULT_KEY_BLOCK_SIZE;

  async function candidateDefinitions(tenantId: string, processDefinitionKey: string | undefined): Promise<Record<string, unknown>[]> {
    if (processDefinitionKey !== undefined) {
      const row = (await store.projections.get('processDefinition', processDefinitionKey)) as Record<string, unknown> | undefined;
      if (!row || String(row.tenantId) !== tenantId || row.state === 'DELETED') {
        throw new StoreError('not-found', `Expected to evaluate conditional for process definition key '${processDefinitionKey}', but no such process was found.`);
      }
      if (row.state !== 'ACTIVE') {
        throw new StoreError('invalid-state', `Expected to evaluate conditional for process definition key '${processDefinitionKey}', but it is being deleted.`);
      }
      return [row];
    }

    const latestById = new Map<string, { key: string; version: number }>();
    const pageLimit = 1000;
    for (let from = 0; ; from += pageLimit) {
      const page = await store.projections.search('processDefinition', {
        filter: { tenantId, state: 'ACTIVE' },
        sort: [{ field: 'processDefinitionKey', order: 'ASC' }],
        page: { from, limit: pageLimit },
      });
      for (const item of page.items) {
        const id = String(item.processDefinitionId);
        const version = Number(item.version);
        const prev = latestById.get(id);
        if (!prev || version > prev.version) latestById.set(id, { key: String(item.processDefinitionKey), version });
      }
      if (page.items.length < pageLimit) break;
    }

    const keys = [...latestById.values()].map((v) => v.key).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
    const rows = await Promise.all(keys.map(async (key) => (await store.projections.get('processDefinition', key)) as Record<string, unknown> | undefined));
    return rows.filter((row): row is Record<string, unknown> => row !== undefined && row.state === 'ACTIVE');
  }

  return {
    async evaluate(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const now = request.now ?? (options.now?.() ?? new Date()).toISOString();
      const candidates = await candidateDefinitions(tenantId, request.processDefinitionKey);
      const conditionalEvaluationKey = (await store.projections.allocateKeys(1, request.operationId ? `${request.operationId}/conditional` : undefined)).start;
      const processInstances: EvaluatedConditionalInstance[] = [];

      for (const row of candidates) {
        const ir = row.ir as BpmnIr | undefined;
        if (!ir) continue;
        const starts = rootConditionalStarts(ir);
        if (starts.length === 0) continue;

        const definitionKey = String(row.processDefinitionKey);
        const evaluator = options.juel
          ? withJuelResolver(
              baseEvaluator,
              options.juel.resolver({
                tenantId,
                processDefinitionKey: definitionKey,
                processDefinitionId: String(row.processDefinitionId),
                ...(typeof row.deploymentKey === 'string' ? { deploymentKey: row.deploymentKey } : {}),
              }),
            )
          : baseEvaluator;
        const opts = (row.options as EngineOptions | null | undefined) ?? undefined;

        for (const start of starts) {
          if (!start.def.condition) continue;
          if (start.def.variableNames?.length && !start.def.variableNames.some((name) => Object.hasOwn(request.variables, name))) continue;
          const verdict = evaluator.evaluate(start.def.condition, { variables: request.variables, now });
          if (!verdict.ok || verdict.value !== true) continue;

          const keyBlock = await store.projections.allocateKeys(
            keyBlockSize,
            request.operationId ? `conditional-start/${conditionalEvaluationKey}/${definitionKey}/${start.elementId}` : undefined,
          );
          await gateway.startInstance({
            definitionKey,
            processDefinitionVersion: Number(row.version),
            irSha256: String(row.irSha256),
            bpmnProcessId: String(row.processDefinitionId),
            tenantId,
            keyBlock,
            variables: request.variables,
            startEvent: start.elementId,
            ...(opts ? { options: opts } : {}),
            ...(request.clock ? { clock: request.clock } : {}),
          });
          processInstances.push({ processDefinitionKey: definitionKey, processInstanceKey: keyBlock.start });
        }
      }

      return { conditionalEvaluationKey, tenantId, processInstances };
    },
  };
}
