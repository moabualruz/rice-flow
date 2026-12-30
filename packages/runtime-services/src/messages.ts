// Message correlation router and signal broadcaster (ADR 0001 section 7).
//
// The store decides targets transactionally (buffer, once per process, start uniqueness); the router carries each
// delivery to its workflow and reports the result back:
// - to an instance through the acknowledged `deliverMessage` Update: accepted acknowledges, rejected (the subscription
//   closed concurrently, for example an event-based gateway whose timer won) re-routes or re-buffers;
// - to a message start event by starting `pi-<key>` with the message variables; the key block is fixed in the delivery,
//   so a redelivery starts the same workflow id again and Temporal answers it as already started.
// A delivery that fails in transit stays pending with a lease; `sweep` redelivers it, and the workflow deduplicates by
// the delivery id it receives as input id. Acknowledging a non-interrupting subscription can hand back the next buffered
// message, which the router delivers in turn.

import type { EngineOptions, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { DEFAULT_TENANT } from '@moabualruz/rice-flow-bpmn-temporal';
import { type Delivery, isStoreError, primaryDelivery, type RiceFlowStore } from '@moabualruz/rice-flow-store';
import type { ProcessInstanceGateway } from './ports.js';

export interface PublishRequest {
  readonly name: string;
  readonly correlationKey?: string;
  readonly timeToLive?: number;
  readonly messageId?: string;
  readonly variables?: JsonObject;
  readonly tenantId?: string;
}

export interface PublishResponse {
  readonly tenantId: string;
  readonly messageKey: string;
}

export interface CorrelateResponse {
  readonly tenantId: string;
  readonly messageKey: string;
  readonly processInstanceKey: string;
}

export interface SignalRequest {
  readonly signalName: string;
  readonly variables?: JsonObject;
  readonly tenantId?: string;
}

export interface SignalResponse {
  readonly tenantId: string;
  readonly signalKey: string;
}

/** Camunda's default tenant id (plan contract C8). */
export { DEFAULT_TENANT };

/** Raised by `publish` for a message id already buffered (Camunda answers 409 ALREADY_EXISTS). */
export class DuplicateMessageError extends Error {
  readonly messageKey: string;
  constructor(messageKey: string) {
    super('a message with this id is already buffered');
    this.name = 'DuplicateMessageError';
    this.messageKey = messageKey;
  }
}

/** Raised by `correlate` when no subscription and no start event takes the message (Camunda answers 404). */
export class NotCorrelatedError extends Error {
  constructor() {
    super('the message was not correlated to any process instance or start event');
    this.name = 'NotCorrelatedError';
  }
}

/** Definition metadata a message or signal start needs (the deployment service provides it). */
export interface StartResolver {
  definition(processDefinitionKey: string): Promise<
    | {
        readonly irSha256: string;
        readonly bpmnProcessId: string;
        readonly processDefinitionVersion: number;
        readonly deploymentKey?: string;
        readonly options?: EngineOptions;
      }
    | undefined
  >;
}

export interface MessageRouterOptions {
  readonly store: RiceFlowStore;
  readonly gateway: ProcessInstanceGateway;
  readonly starts: StartResolver;
  /** Errors of background deliveries (a sweep retries them). */
  readonly onError?: (error: unknown, delivery: Delivery) => void;
}

export interface MessageRouter {
  /** A retry with the same operationId returns the same key or repeats the duplicate error, even after expiry. */
  publish(request: PublishRequest, operationId?: string): Promise<PublishResponse>;
  correlate(request: Omit<PublishRequest, 'timeToLive' | 'messageId'>): Promise<CorrelateResponse>;
  /** `operationId`: a retried broadcaster's stable id, so a retry reuses the signal key, recipients and started instance keys. */
  broadcastSignal(request: SignalRequest, operationId?: string): Promise<SignalResponse>;
  /** Carry one delivery to its workflow, following re-routes; resolves with the delivery that was accepted, if any. */
  dispatch(delivery: Delivery): Promise<Delivery | undefined>;
  /** Expire messages and redeliver deliveries whose lease ran out. Run it periodically. */
  sweep(): Promise<{ readonly expiredMessages: number; readonly redelivered: number }>;
}

export const SIGNAL_START_KEY_BLOCK = 1000;

export function createMessageRouter(options: MessageRouterOptions): MessageRouter {
  const { store, gateway } = options;

  async function reserve(definitionKey: string, instanceKey: string) {
    try {
      await store.projections.reserveStart(definitionKey, instanceKey);
      return true;
    } catch (error) {
      if (isStoreError(error, 'not-found') || isStoreError(error, 'invalid-state')) return false;
      throw error;
    }
  }

  async function carry(delivery: Delivery): Promise<'accepted' | 'rejected'> {
    const variables = delivery.message.variables as JsonObject;
    if (delivery.target.kind === 'instance') {
      const sub = delivery.target.subscription;
      return gateway.deliverMessage(sub.processInstanceKey, { inputId: delivery.deliveryId, subscriptionId: sub.id, messageKey: delivery.message.messageKey, variables });
    }
    // A message start begins the instance with the message's variables. The key block is fixed in the delivery, so a
    // redelivery starts the same `pi-<key>` again, which Temporal answers as already started: idempotent.
    const start = delivery.target.start;
    const definition = await options.starts.definition(start.processDefinitionKey);
    if (!definition || !(await reserve(start.processDefinitionKey, delivery.target.keys.start))) return 'rejected';
    const clock = await store.projections.readClock();
    await gateway.startInstance({
      ...(clock.revision ? { clock } : {}),
      processDefinitionVersion: definition.processDefinitionVersion,
      definitionKey: start.processDefinitionKey,
      irSha256: definition.irSha256,
      bpmnProcessId: start.bpmnProcessId,
      tenantId: start.tenantId,
      keyBlock: delivery.target.keys,
      variables,
      startEvent: start.elementId,
      ...(definition.options ? { options: definition.options } : {}),
    });
    return 'accepted';
  }

  async function dispatch(first: Delivery): Promise<Delivery | undefined> {
    let next: Delivery | undefined = first;
    while (next) {
      const delivery: Delivery = next;
      if ((await carry(delivery)) === 'accepted') {
        // A reopened non-interrupting subscription may take the next buffered message; that one goes out on its own.
        const more = await store.correlation.acknowledge(delivery.deliveryId);
        if (more) void dispatch(more).catch((error) => options.onError?.(error, more));
        return delivery;
      }
      next = await store.correlation.reject(delivery.deliveryId);
    }
    return undefined;
  }

  async function dispatchAll(deliveries: readonly Delivery[]) {
    const results = await Promise.allSettled(deliveries.map(dispatch));
    // Failed deliveries stay pending under their leases for a sweep.
    results.forEach((result, i) => {
      if (result.status === 'rejected') options.onError?.(result.reason, deliveries[i]);
    });
    return results;
  }

  return {
    async publish(request, operationId) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const result = await store.correlation.publish({
        name: request.name,
        correlationKey: request.correlationKey ?? '',
        tenantId,
        variables: request.variables ?? {},
        timeToLiveMs: request.timeToLive ?? 0,
        ...(request.messageId !== undefined && request.messageId !== '' ? { messageId: request.messageId } : {}),
        ...(operationId !== undefined ? { operationId } : {}),
      });
      if (result.duplicate) throw new DuplicateMessageError(result.messageKey);
      await dispatchAll(result.deliveries);
      return { tenantId, messageKey: result.messageKey };
    },
    async correlate(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const result = await store.correlation.correlate({ name: request.name, correlationKey: request.correlationKey ?? '', tenantId, variables: request.variables ?? {} });
      if (!result) throw new NotCorrelatedError();
      const results = await dispatchAll(result.deliveries);
      const accepted = results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
      if (!accepted.length) {
        const failed = results.find((r) => r.status === 'rejected');
        if (failed) throw failed.reason;
        throw new NotCorrelatedError();
      }
      const target = primaryDelivery(accepted).target;
      return {
        tenantId,
        messageKey: result.messageKey,
        processInstanceKey: target.kind === 'instance' ? target.subscription.processInstanceKey : target.keys.start,
      };
    },
    async broadcastSignal(request, operationId) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const variables = request.variables ?? {};
      const signalKey = (await store.projections.allocateKeys(1, operationId === undefined ? undefined : `${operationId}/signal`)).start;
      const targets = await store.correlation.signalTargets(request.signalName, tenantId, operationId === undefined ? undefined : signalKey);
      // Every instance dedupes the signal by its input id, which derives from the (stable) signal key.
      const signals = targets.subscriptions.map((sub) => gateway.signal(sub.processInstanceKey, { inputId: `signal-${signalKey}`, name: request.signalName, variables }));
      const starts = targets.starts.map(async (start) => {
        const definition = await options.starts.definition(start.processDefinitionKey);
        if (!definition) return;
        // Stable per signal and start event: a retried broadcast starts the same `pi-<key>`, already started.
        const keyBlock = await store.projections.allocateKeys(SIGNAL_START_KEY_BLOCK, `signal-start/${signalKey}/${start.processDefinitionKey}/${start.elementId}`);
        if (!(await reserve(start.processDefinitionKey, keyBlock.start))) return;
        const clock = await store.projections.readClock();
        await gateway.startInstance({
          ...(clock.revision ? { clock } : {}),
          processDefinitionVersion: definition.processDefinitionVersion,
          definitionKey: start.processDefinitionKey,
          irSha256: definition.irSha256,
          bpmnProcessId: start.bpmnProcessId,
          tenantId,
          keyBlock,
          variables,
          startEvent: start.elementId,
          ...(definition.options ? { options: definition.options } : {}),
        });
      });
      await Promise.all([...signals, ...starts]);
      return { tenantId, signalKey };
    },
    dispatch,
    async sweep() {
      const swept = await store.correlation.sweep();
      await dispatchAll(swept.redeliveries);
      return { expiredMessages: swept.expiredMessages, redelivered: swept.redeliveries.length };
    },
  };
}
