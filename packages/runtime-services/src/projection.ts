// `rf.project`, the local activity the process instance workflow runs at the end of each workflow task: it applies the
// engine's projection records, opens and closes subscriptions, and releases a keyed message start when the instance
// ended. It never waits for an update to its own workflow. Repeating catches get leased background deliveries.
// Interrupting catches return the message directly.
import type { ProjectionRecord } from '@moabualruz/rice-flow-bpmn-runtime';
import type { ApplyContext, ApplyResult, MessageRow, RiceFlowStore, Subscription } from '@moabualruz/rice-flow-store';
import { type FormRef, resolveFormKey } from './forms.js';
import type { MessageRouter } from './messages.js';
import type { ResourceService } from './resources.js';

export interface ProjectionBatch {
  readonly records: readonly ProjectionRecord[];
  readonly context: ApplyContext;
  /** Subscriptions opened since the previous batch, with the store's instance context. */
  readonly opened?: readonly Subscription[];
  /** Subscription ids closed since the previous batch. */
  readonly closed?: readonly string[];
}

export interface ProjectionResult extends ApplyResult {
  /** Buffered messages drained by opened subscriptions, in subscription order: deliver each to the engine. */
  readonly drained: readonly { readonly subscriptionId: string; readonly message: MessageRow }[];
}

const ENDED = new Set(['completed', 'terminated']);

export function createProjectionActivity(options: {
  readonly store: RiceFlowStore;
  readonly router: MessageRouter;
  readonly resources?: Pick<ResourceService, 'instanceEnded'>;
  readonly onError?: (error: unknown) => void;
}) {
  const { store, router } = options;

  /** A user task that links a form by id gets the key of the form its binding resolves to, as Camunda records it. */
  async function withFormKeys(records: readonly ProjectionRecord[], context: ApplyContext): Promise<readonly ProjectionRecord[]> {
    if (!records.some((r) => r.valueType === 'userTask' && r.intent === 'created')) return records;
    const definition = (await store.projections.get('processDefinition', context.processDefinitionKey)) as Record<string, unknown> | undefined;
    const deploymentKey = (definition?.deploymentKey as string | null | undefined) ?? null;
    const out: ProjectionRecord[] = [];
    for (const r of records) {
      const value = r.value as Record<string, unknown> | undefined;
      const form = value?.form as FormRef | undefined;
      if (r.valueType !== 'userTask' || r.intent !== 'created' || form?.kind !== 'formId') {
        out.push(r);
        continue;
      }
      const key = await resolveFormKey(store, form, context.tenantId, deploymentKey);
      out.push({ ...r, value: { ...value, form: key ? { kind: 'formKey', value: key } : null } } as ProjectionRecord);
    }
    return out;
  }

  async function applyMigratedRows(records: readonly ProjectionRecord[], context: ApplyContext): Promise<void> {
    const migrated = records.filter((r) => r.intent === 'migrated' && (r.valueType === 'job' || r.valueType === 'messageSubscription' || r.valueType === 'signalSubscription'));
    if (migrated.length === 0) return;
    let processDefinitionName = context.processDefinitionName;
    if (processDefinitionName === undefined) {
      const def = (await store.projections.get('processDefinition', context.processDefinitionKey)) as Record<string, unknown> | undefined;
      if (def && 'name' in def) processDefinitionName = (def.name as string | null) ?? null;
    }
    for (const r of migrated) {
      if (!r.elementId) continue;
      if (r.valueType === 'job') {
        await store.jobs.migrate({
          jobKey: r.key,
          elementId: r.elementId,
          ...(r.elementInstanceKey ? { elementInstanceKey: r.elementInstanceKey } : {}),
          processDefinitionKey: context.processDefinitionKey,
          processDefinitionId: context.processDefinitionId,
          processDefinitionVersion: context.processDefinitionVersion,
        });
      } else {
        await store.correlation.migrate({
          id: r.key,
          elementId: r.elementId,
          ...(r.elementInstanceKey ? { elementInstanceKey: r.elementInstanceKey } : {}),
          processDefinitionKey: context.processDefinitionKey,
          bpmnProcessId: context.processDefinitionId,
          processDefinitionVersion: context.processDefinitionVersion,
          ...(processDefinitionName !== undefined ? { processDefinitionName } : {}),
        });
      }
    }
  }

  return async function project(batch: ProjectionBatch): Promise<ProjectionResult> {
    const applied = await store.projections.apply(await withFormKeys(batch.records, batch.context), batch.context);
    await applyMigratedRows(batch.records, batch.context);
    const openedIds = new Set((batch.opened ?? []).map((s) => s.id));
    const closedIds = new Set(batch.closed ?? []);
    for (const id of closedIds) if (!openedIds.has(id)) await store.correlation.unsubscribe(id);
    const drained: { subscriptionId: string; message: MessageRow }[] = [];
    for (const sub of batch.opened ?? []) {
      if (closedIds.has(sub.id)) continue;
      const message = await store.correlation.subscribe(sub);
      if (message && 'deliveryId' in message) void router.dispatch(message).catch((error) => options.onError?.(error));
      else if (message) drained.push({ subscriptionId: sub.id, message });
    }
    const ended = batch.records.find((r) => r.valueType === 'processInstance' && ENDED.has(r.intent));
    if (ended) {
      const next = await store.correlation.releaseStart(ended.processInstanceKey);
      // A buffered keyed start starts another instance: carried in the background (never this workflow), and the
      // delivery lease brings it back through the sweep if this process dies first.
      if (next) void router.dispatch(next).catch((error) => options.onError?.(error));
      // A draining definition goes once its last instance ended.
      await options.resources?.instanceEnded(batch.context.processDefinitionKey);
    }
    return { ...applied, drained };
  };
}
