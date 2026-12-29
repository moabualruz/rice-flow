// Message correlation buffer, subscriptions and message start uniqueness (ADR 0001 section 7), in one transactional
// core serialized per (tenantId, messageName, correlationKey).
//
// Publish (Camunda `/v2/messages/publication`): the message gets a key and, while its time to live lasts, stays in the
// buffer. It is delivered to every open instance subscription with the same tenant, name and correlation key, at most
// once per process definition id (bpmnProcessId), and starts an instance of every process whose latest version has a
// matching message start event, also at most once per bpmnProcessId. A start with a non-empty correlation key is refused
// while an instance started with that key is active (`releaseStart` ends that). A message published with a `messageId`
// that is still buffered under the same tenant, name and correlation key is a duplicate.
//
// Correlate (`/v2/messages/correlation`): the same targets as publish, never buffered; the result names one primary
// delivery for the response, a new instance first (Camunda prioritizes instance creation), else the oldest subscription.
//
// A subscription takes one delivery at a time: a delivered subscription is reserved until acknowledged or rejected, and
// later messages go to another open subscription of the process or stay buffered. An interrupting subscription (the
// default) is consumed by its first acknowledged or drained message; a non-interrupting one reopens on acknowledge and
// takes the next buffered message not yet correlated to its process.
//
// Deliveries are acknowledged: the router calls the workflow's `deliverMessage` Update (or update-with-start), then
// `acknowledge` on success or `reject` when the workflow refused because the subscription closed. `reject` closes that
// subscription and routes the message to another open subscription of the same process, or back to the buffer. A
// delivery not acknowledged within its lease is returned by `sweep` for redelivery; the workflow deduplicates by
// message key. A buffered message reaches a subscription opened later through `subscribe`, which drains the oldest
// matching unexpired message not yet correlated to that process, in the same transaction.

import type { Subscription as EngineSubscription } from '@moabualruz/rice-flow-bpmn-runtime';
import type { JsonObject } from './jobs.js';
import type { Key, KeyBlock } from './keys.js';

/** The engine's subscription (bpmn-runtime) plus the instance context the adapter adds. `id` is the subscription key
 * (`messageSubscriptionKey` for messages); `correlationKey` is empty for none; `interrupting: false` marks a
 * non-interrupting boundary or event subprocess start, which correlates repeatedly. */
export interface Subscription extends EngineSubscription {
  readonly tenantId: string;
  readonly processDefinitionKey: Key;
  readonly bpmnProcessId: string;
  readonly processDefinitionName?: string | null;
  readonly processDefinitionVersion?: number | null;
  readonly rootProcessInstanceKey?: Key | null;
  readonly businessId?: string | null;
}

/** A message or signal start event of a deployed process definition (latest version only). */
export interface StartSubscription {
  readonly kind: 'message' | 'signal';
  readonly name: string;
  readonly tenantId: string;
  readonly bpmnProcessId: string;
  readonly processDefinitionKey: Key;
  readonly processDefinitionName?: string | null;
  readonly processDefinitionVersion?: number | null;
  readonly elementId: string;
  /** The `messageSubscriptionKey` its search row uses. */
  readonly subscriptionKey: Key;
}

export interface MessageInput {
  readonly name: string;
  readonly correlationKey: string;
  readonly tenantId: string;
  readonly variables: JsonObject;
  readonly timeToLiveMs: number;
  readonly messageId?: string;
  /** A retried publisher's stable id: a second publish with it returns the first message and routes nothing. */
  readonly operationId?: string;
}

export interface MessageRow extends MessageInput {
  readonly messageKey: Key;
  readonly publishedAt: string;
  readonly expiresAt: string;
}

export type DeliveryTarget =
  | { readonly kind: 'instance'; readonly subscription: Subscription }
  /** Start a new instance: `keys.start` is the new process instance key. */
  | { readonly kind: 'start'; readonly start: StartSubscription; readonly keys: KeyBlock };

export interface Delivery {
  readonly deliveryId: Key;
  readonly message: MessageRow;
  readonly target: DeliveryTarget;
}

export interface PublishResult {
  readonly messageKey: Key;
  /** True when an unexpired message with the same messageId exists; nothing else happened. */
  readonly duplicate: boolean;
  readonly deliveries: readonly Delivery[];
  /** True when the message stays in the buffer (time to live above zero). */
  readonly buffered: boolean;
}

export interface CorrelateResult {
  readonly messageKey: Key;
  readonly deliveries: readonly Delivery[];
  /** The delivery whose process instance key the correlate response reports. */
  readonly primary: Delivery;
}

export interface SignalTargets {
  readonly subscriptions: readonly Subscription[];
  readonly starts: readonly StartSubscription[];
}

export interface SweepResult {
  readonly expiredMessages: number;
  /** Deliveries whose lease expired, leased again for redelivery. */
  readonly redeliveries: readonly Delivery[];
}

export interface SubscriptionMigration {
  readonly id: Key;
  readonly elementId: string;
  readonly elementInstanceKey?: Key;
  readonly processDefinitionKey: Key;
  readonly bpmnProcessId: string;
  readonly processDefinitionVersion?: number | null;
  readonly processDefinitionName?: string | null;
}

export interface CorrelationTable {
  publish(message: MessageInput): Promise<PublishResult>;
  /** Undefined when nothing correlates (the API answers not found). */
  correlate(message: Omit<MessageInput, 'timeToLiveMs' | 'messageId'>): Promise<CorrelateResult | undefined>;
  /** Open a subscription (idempotent on id); returns a direct message for an interrupting catch or a leased delivery for a repeating catch. */
  subscribe(subscription: Subscription): Promise<MessageRow | Delivery | undefined>;
  /** Close a subscription (idempotent). */
  unsubscribe(id: Key): Promise<void>;
  /** Apply a process instance migration to an open subscription; undefined when missing or closed. */
  migrate(update: SubscriptionMigration): Promise<Subscription | undefined>;
  /** Returns the next delivery for a reopened non-interrupting subscription, if a buffered message waits. */
  acknowledge(deliveryId: Key): Promise<Delivery | undefined>;
  /** The workflow refused the delivery: close its subscription, then re-route or re-buffer. */
  reject(deliveryId: Key): Promise<Delivery | undefined>;
  /** Replace a process's start subscriptions on deployment of a new latest version. */
  replaceStartSubscriptions(bpmnProcessId: string, tenantId: string, starts: readonly StartSubscription[], owner?: string): Promise<void>;
  /** A signal key freezes both target lists on the first call. */
  signalTargets(name: string, tenantId: string, signalKey?: Key): Promise<SignalTargets>;
  /** The instance started by a keyed message start ended: allow the next start, which may come from the buffer. */
  releaseStart(processInstanceKey: Key): Promise<Delivery | undefined>;
  sweep(): Promise<SweepResult>;
}
