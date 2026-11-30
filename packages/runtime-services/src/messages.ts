// Message correlation router and signal broadcaster (ADR 0001 section 7).
//
// The store decides targets transactionally (buffer, once per process, start uniqueness); the router carries each
// delivery to its workflow and reports the result back:
// - to an instance through the acknowledged `deliverMessage` Update: accepted acknowledges, rejected (the subscription
//   closed concurrently, for example an event-based gateway whose timer won) re-routes or re-buffers;
// - to a message start event through update-with-start of `pi-<key>`, so the start message is delivered atomically.
// A delivery that fails in transit stays pending with a lease; `sweep` redelivers it, and the workflow deduplicates by
// the delivery id it receives as input id. Acknowledging a non-interrupting subscription can hand back the next buffered
// message, which the router delivers in turn.
import type { JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import type { Delivery, RiceFlowStore } from '@moabualruz/rice-flow-store';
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

/** Camunda's default tenant id. Kept here until rice-flow-bpmn-temporal exports it; then this re-exports that one. */
export const DEFAULT_TENANT = '<default>';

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
  definition(
    processDefinitionKey: string,
  ): Promise<{ readonly irSha256: string; readonly bpmnProcessId: string; readonly processDefinitionVersion: number } | undefined>;
}

export interface MessageRouterOptions {
  readonly store: RiceFlowStore;
  readonly gateway: ProcessInstanceGateway;
  readonly starts: StartResolver;
  /** Errors of background deliveries (a sweep retries them). */
  readonly onError?: (error: unknown, delivery: Delivery) => void;
}

export interface MessageRouter {
  publish(request: PublishRequest): Promise<PublishResponse>;
  correlate(request: Omit<PublishRequest, 'timeToLive' | 'messageId'>): Promise<CorrelateResponse>;
  broadcastSignal(request: SignalRequest): Promise<SignalResponse>;
  /** Carry one delivery to its workflow and report back; follows re-routes and reopened subscriptions. */
  dispatch(delivery: Delivery): Promise<void>;
  /** Expire messages and redeliver deliveries whose lease ran out. Run it periodically. */
  sweep(): Promise<{ readonly expiredMessages: number; readonly redelivered: number }>;
}

export function createMessageRouter(options: MessageRouterOptions): MessageRouter {
  const { store, gateway } = options;

  async function carry(delivery: Delivery): Promise<'accepted' | 'rejected'> {
    const message = { inputId: delivery.deliveryId, messageKey: delivery.message.messageKey, variables: delivery.message.variables as JsonObject };
    if (delivery.target.kind === 'instance') {
      const sub = delivery.target.subscription;
      return gateway.deliverMessage(sub.processInstanceKey, { ...message, subscriptionId: sub.id });
    }
    const start = delivery.target.start;
    const definition = await options.starts.definition(start.processDefinitionKey);
    if (!definition) return 'rejected';
    await gateway.startInstance(
      {
        processDefinitionVersion: definition.processDefinitionVersion,
        definitionKey: start.processDefinitionKey,
        irSha256: definition.irSha256,
        bpmnProcessId: start.bpmnProcessId,
        tenantId: start.tenantId,
        keyBlock: delivery.target.keys,
        variables: {},
        startEvent: start.elementId,
      },
      { ...message, subscriptionId: start.subscriptionKey },
    );
    return 'accepted';
  }

  async function dispatch(first: Delivery): Promise<void> {
    let next: Delivery | undefined = first;
    while (next) {
      const delivery: Delivery = next;
      const result = await carry(delivery);
      next = result === 'accepted' ? await store.correlation.acknowledge(delivery.deliveryId) : await store.correlation.reject(delivery.deliveryId);
    }
  }

  async function dispatchAll(deliveries: readonly Delivery[]): Promise<void> {
    await Promise.all(
      deliveries.map((d) =>
        dispatch(d).catch((error) => {
          // The delivery stays pending under its lease; a sweep carries it again.
          options.onError?.(error, d);
        }),
      ),
    );
  }

  return {
    async publish(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const result = await store.correlation.publish({
        name: request.name,
        correlationKey: request.correlationKey ?? '',
        tenantId,
        variables: request.variables ?? {},
        timeToLiveMs: request.timeToLive ?? 0,
        ...(request.messageId !== undefined && request.messageId !== '' ? { messageId: request.messageId } : {}),
      });
      if (result.duplicate) throw new DuplicateMessageError(result.messageKey);
      await dispatchAll(result.deliveries);
      return { tenantId, messageKey: result.messageKey };
    },
    async correlate(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const result = await store.correlation.correlate({ name: request.name, correlationKey: request.correlationKey ?? '', tenantId, variables: request.variables ?? {} });
      if (!result) throw new NotCorrelatedError();
      const others = result.deliveries.filter((d) => d.deliveryId !== result.primary.deliveryId);
      // The response waits for the primary target; the others go out in parallel and fall back to the sweep.
      await Promise.all([dispatch(result.primary), dispatchAll(others)]);
      const target = result.primary.target;
      return {
        tenantId,
        messageKey: result.messageKey,
        processInstanceKey: target.kind === 'instance' ? target.subscription.processInstanceKey : target.keys.start,
      };
    },
    async broadcastSignal(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      const variables = request.variables ?? {};
      const signalKey = (await store.projections.allocateKeys(1)).start;
      const targets = await store.correlation.signalTargets(request.signalName, tenantId);
      const signals = targets.subscriptions.map((sub) => gateway.signal(sub.processInstanceKey, { inputId: `signal-${signalKey}`, name: request.signalName, variables }));
      const starts = targets.starts.map(async (start) => {
        const definition = await options.starts.definition(start.processDefinitionKey);
        if (!definition) return;
        const keyBlock = await store.projections.allocateKeys(1000);
        await gateway.startInstance({
          processDefinitionVersion: definition.processDefinitionVersion,
          definitionKey: start.processDefinitionKey,
          irSha256: definition.irSha256,
          bpmnProcessId: start.bpmnProcessId,
          tenantId,
          keyBlock,
          variables,
          startEvent: start.elementId,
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
