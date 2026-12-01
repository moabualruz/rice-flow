// `rf.project`, the local activity the process instance workflow runs at the end of each workflow task: it applies the
// engine's projection records, opens and closes subscriptions, and releases a keyed message start when the instance
// ended. It never calls back into the calling workflow (that would wait on the workflow task this activity holds open):
// a buffered message an opened subscription drains is returned for the workflow to apply as a message event.
import type { ProjectionRecord } from '@moabualruz/rice-flow-bpmn-runtime';
import type { ApplyContext, ApplyResult, MessageRow, RiceFlowStore, Subscription } from '@moabualruz/rice-flow-store';
import type { MessageRouter } from './messages.js';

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

export function createProjectionActivity(options: { readonly store: RiceFlowStore; readonly router: MessageRouter; readonly onError?: (error: unknown) => void }) {
  const { store, router } = options;
  return async function project(batch: ProjectionBatch): Promise<ProjectionResult> {
    const applied = await store.projections.apply(batch.records, batch.context);
    for (const id of batch.closed ?? []) await store.correlation.unsubscribe(id);
    const drained: { subscriptionId: string; message: MessageRow }[] = [];
    for (const sub of batch.opened ?? []) {
      const message = await store.correlation.subscribe(sub);
      if (message) drained.push({ subscriptionId: sub.id, message });
    }
    const ended = batch.records.find((r) => r.valueType === 'processInstance' && ENDED.has(r.intent));
    if (ended) {
      const next = await store.correlation.releaseStart(ended.processInstanceKey);
      // A buffered keyed start starts another instance: carried in the background (never this workflow), and the
      // delivery lease brings it back through the sweep if this process dies first.
      if (next) void router.dispatch(next).catch((error) => options.onError?.(error));
    }
    return { ...applied, drained };
  };
}
