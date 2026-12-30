// The instance activities that are not job, decision or projection work: key allocation, child process preparation,
// and the message and signal throws of a running instance. Inputs are the process instance workflow's activity shapes
// (rice-flow-bpmn-temporal); results use the store's half-open key blocks.
import type { EngineOptions } from '@moabualruz/rice-flow-bpmn-runtime';
import type { AllocatedInstance, AllocateInstanceInput, BroadcastInput, PrepareChildInput } from '@moabualruz/rice-flow-bpmn-temporal';
import { type KeyBlock, type RiceFlowStore, StoreError, searchAll } from '@moabualruz/rice-flow-store';
import { deploymentMembers } from './membership.js';
import { DEFAULT_TENANT, DuplicateMessageError, type MessageRouter } from './messages.js';

/** Keys handed to a new instance; the reducer asks for more through `rf.allocateKeys` when they run low. */
export const INSTANCE_KEY_BLOCK = 1000;

export type AllocatedInstanceResult = AllocatedInstance;

export interface PreparedChildResult {
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly bpmnProcessId: string;
  readonly processDefinitionVersion: number;
  readonly keyBlock: KeyBlock;
  readonly options?: EngineOptions;
}

type Binding = { readonly mode: 'latest' | 'deployment' } | { readonly mode: 'versionTag'; readonly versionTag: string } | { readonly mode: 'version'; readonly version: number };

/** The child's binding: the reducer's `ResourceBinding`, or the older string form with a separate `version`. */
function bindingOf(child: Record<string, unknown>): Binding {
  const binding = child.binding;
  if (binding && typeof binding === 'object') return binding as Binding;
  if (binding === 'deployment') return { mode: 'deployment' };
  if (binding === 'version' && typeof child.version === 'number') return { mode: 'version', version: child.version };
  return { mode: 'latest' };
}

export function createInstanceActivities(options: { readonly store: RiceFlowStore; readonly router: MessageRouter }) {
  const { store, router } = options;
  const definitionRow = async (key: string) => (await store.projections.get('processDefinition', key)) as Record<string, unknown> | undefined;

  async function resolveCalled(bpmnProcessId: string, tenantId: string, binding: Binding, parentDeploymentKey: unknown): Promise<Record<string, unknown>> {
    // Like the API: a definition that is being deleted starts nothing.
    if (binding.mode === 'deployment') {
      const members = await deploymentMembers(store, tenantId, parentDeploymentKey);
      if (members) {
        const key = members.find((m) => m.processDefinition?.processDefinitionId === bpmnProcessId)?.processDefinition?.processDefinitionKey;
        const row = key && (await definitionRow(key));
        if (row && row.state === 'ACTIVE' && row.tenantId === tenantId && row.processDefinitionId === bpmnProcessId) return row;
        throw new StoreError('not-found', `no process ${bpmnProcessId} matches the deployment binding`);
      }
    }
    const filter: Record<string, unknown> = { processDefinitionId: bpmnProcessId, tenantId, state: 'ACTIVE' };
    if (binding.mode === 'version') filter.version = binding.version;
    if (binding.mode === 'versionTag') filter.versionTag = binding.versionTag;
    const newest = { filter, sort: [{ field: 'version', order: 'DESC' }], pageSize: binding.mode === 'deployment' ? 1000 : 1 } as const;
    for await (const candidate of searchAll(store.projections, 'processDefinition', newest)) {
      const row = await definitionRow(String(candidate.processDefinitionKey));
      if (!row) continue;
      if (binding.mode === 'deployment' && row.deploymentKey !== parentDeploymentKey) continue;
      return row;
    }
    throw new StoreError('not-found', `no process ${bpmnProcessId} matches the ${binding.mode} binding`);
  }

  return {
    async allocateInstance(input: AllocateInstanceInput, operationId?: string, intent?: 'timer'): Promise<AllocatedInstanceResult> {
      const row = await definitionRow(input.definitionKey);
      if (!row) throw new StoreError('not-found', `process definition ${input.definitionKey} not found`);
      const keyBlock = await store.projections.allocateKeys(INSTANCE_KEY_BLOCK, operationId);
      const clock = await store.projections.readClock();
      await store.projections.reserveStart(input.definitionKey, keyBlock.start, intent);
      return { ...(clock.revision ? { clock } : {}), processInstanceKey: keyBlock.start, keyBlock, processDefinitionVersion: Number(row.version) };
    },
    async allocateKeys(input: { readonly count?: number }): Promise<KeyBlock> {
      return store.projections.allocateKeys(input?.count ?? INSTANCE_KEY_BLOCK);
    },
    async prepareChild(input: PrepareChildInput, operationId?: string): Promise<PreparedChildResult> {
      const child = input.child as unknown as Record<string, unknown>;
      const bpmnProcessId = typeof child.bpmnProcessId === 'string' ? child.bpmnProcessId : undefined;
      if (!bpmnProcessId) throw new StoreError('invalid-argument', 'the call activity resolved no process id');
      const parent = await definitionRow(input.parentDefinitionKey);
      if (!parent) throw new StoreError('not-found', `parent definition ${input.parentDefinitionKey} not found`);
      const keyBlock = await store.projections.allocateKeys(INSTANCE_KEY_BLOCK, operationId);
      const reserved = operationId ? await store.projections.reservedDefinition(keyBlock.start) : undefined;
      const row = reserved ? await definitionRow(reserved) : await resolveCalled(bpmnProcessId, input.tenantId ?? DEFAULT_TENANT, bindingOf(child), parent.deploymentKey);
      if (!row) throw new StoreError('not-found', 'reserved child definition not found');
      await store.projections.reserveStart(String(row.processDefinitionKey), keyBlock.start);
      const options = (row.options as EngineOptions | null | undefined) ?? undefined;
      return {
        definitionKey: String(row.processDefinitionKey),
        irSha256: String(row.irSha256),
        bpmnProcessId,
        processDefinitionVersion: Number(row.version),
        keyBlock,
        ...(options ? { options } : {}),
      };
    },
    /** A signal throw event or signal end event: broadcast like `POST /v2/signals/broadcast`. */
    async broadcastSignal(input: BroadcastInput, operationId?: string): Promise<void> {
      const payload = (input.payload ?? {}) as { name?: unknown; variables?: unknown };
      if (typeof payload.name !== 'string' || payload.name.length === 0) throw new StoreError('invalid-argument', 'a signal throw needs a name');
      await router.broadcastSignal(
        {
          signalName: payload.name,
          variables: (payload.variables ?? {}) as Record<string, never>,
          tenantId: input.tenantId ?? DEFAULT_TENANT,
        },
        operationId,
      );
    },
    /** A message throw event, end event or send task without a job: publish like `POST /v2/messages/publication`. */
    async publishMessage(input: BroadcastInput, operationId?: string): Promise<void> {
      const payload = (input.payload ?? {}) as { name?: unknown; correlationKey?: unknown; variables?: unknown; timeToLive?: unknown; messageId?: unknown };
      if (typeof payload.name !== 'string' || payload.name.length === 0) throw new StoreError('invalid-argument', 'a message throw needs a name');
      try {
        await router.publish(
          {
            name: payload.name,
            ...(payload.correlationKey !== undefined && payload.correlationKey !== null ? { correlationKey: String(payload.correlationKey) } : {}),
            ...(typeof payload.timeToLive === 'number' ? { timeToLive: payload.timeToLive } : {}),
            ...(typeof payload.messageId === 'string' ? { messageId: payload.messageId } : {}),
            variables: (payload.variables ?? {}) as Record<string, never>,
            tenantId: input.tenantId ?? DEFAULT_TENANT,
          },
          operationId,
        );
      } catch (error) {
        // A retried activity republishing its own message id finds the first one buffered: already done.
        if (!(error instanceof DuplicateMessageError)) throw error;
      }
    },
  };
}
