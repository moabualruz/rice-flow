// Correlation rules shared by every primary store: input validation, target selection and the message subscription
// search rows. Selection is pure over the candidate sets the caller loaded under the partition lock.
import type { Delivery, DeliveryTarget, MessageInput, MessageRow, PublishResult, StartSubscription, Subscription, SubscriptionMigration } from '../correlation.js';
import type { EntityRow } from '../entities.js';
import { StoreError } from '../errors.js';
import { assertKey, compareKeys } from '../keys.js';
import { iso } from './jobs.js';

export function partition(tenantId: string, name: string, correlationKey: string): string {
  return JSON.stringify([tenantId, name, correlationKey]);
}

export function publicationOutcome(input: MessageInput, messageKey: string, duplicate: boolean): Omit<PublishResult, 'deliveries'> {
  return { messageKey, duplicate, buffered: duplicate || input.timeToLiveMs > 0 };
}

export function replayPublication(saved: unknown, input: MessageInput): PublishResult {
  // Older records hold just the key of a new publication.
  const outcome = typeof saved === 'string' ? publicationOutcome(input, saved, false) : (saved as Omit<PublishResult, 'deliveries'>);
  return { ...outcome, deliveries: [] };
}

export function checkMessage(message: MessageInput, requireTtl = true): void {
  if (message === null || typeof message !== 'object') throw new StoreError('invalid-argument', 'a message must be an object');
  if (typeof message.name !== 'string' || message.name.length === 0) throw new StoreError('invalid-argument', 'message name is required');
  if (typeof message.correlationKey !== 'string') throw new StoreError('invalid-argument', 'correlationKey must be a string');
  if (typeof message.tenantId !== 'string' || message.tenantId.length === 0) throw new StoreError('invalid-argument', 'tenantId is required');
  if (message.variables === null || typeof message.variables !== 'object' || Array.isArray(message.variables))
    throw new StoreError('invalid-argument', 'variables must be an object');
  if (requireTtl && (!Number.isSafeInteger(message.timeToLiveMs) || message.timeToLiveMs < 0))
    throw new StoreError('invalid-argument', 'timeToLiveMs must be a non-negative integer');
  if (message.messageId !== undefined && typeof message.messageId !== 'string') throw new StoreError('invalid-argument', 'messageId must be a string');
}

export function checkSubscription(sub: Subscription): void {
  if (sub === null || typeof sub !== 'object') throw new StoreError('invalid-argument', 'a subscription must be an object');
  assertKey(sub.id, 'subscription id');
  if (sub.kind !== 'message' && sub.kind !== 'signal') throw new StoreError('invalid-argument', 'subscription kind must be message or signal');
  if (typeof sub.name !== 'string' || sub.name.length === 0) throw new StoreError('invalid-argument', 'subscription name is required');
  if (sub.correlationKey !== undefined && typeof sub.correlationKey !== 'string') throw new StoreError('invalid-argument', 'correlationKey must be a string');
  if (typeof sub.tenantId !== 'string' || sub.tenantId.length === 0) throw new StoreError('invalid-argument', 'tenantId is required');
  assertKey(sub.processInstanceKey, 'processInstanceKey');
  assertKey(sub.elementInstanceKey, 'elementInstanceKey');
  assertKey(sub.processDefinitionKey, 'processDefinitionKey');
  if (typeof sub.bpmnProcessId !== 'string' || sub.bpmnProcessId.length === 0) throw new StoreError('invalid-argument', 'bpmnProcessId is required');
}

export function checkStart(start: StartSubscription, bpmnProcessId: string, tenantId: string): void {
  if (start === null || typeof start !== 'object') throw new StoreError('invalid-argument', 'a start subscription must be an object');
  if (start.kind !== 'message' && start.kind !== 'signal') throw new StoreError('invalid-argument', 'start kind must be message or signal');
  if (start.bpmnProcessId !== bpmnProcessId || start.tenantId !== tenantId) throw new StoreError('invalid-argument', 'start subscriptions must belong to the replaced process');
  assertKey(start.processDefinitionKey, 'processDefinitionKey');
  assertKey(start.subscriptionKey, 'subscriptionKey');
}

export function checkSubscriptionMigration(update: SubscriptionMigration): void {
  if (update === null || typeof update !== 'object') throw new StoreError('invalid-argument', 'subscription migration must be an object');
  assertKey(update.id, 'subscription id');
  if (typeof update.elementId !== 'string' || update.elementId.length === 0) throw new StoreError('invalid-argument', 'elementId is required');
  if (update.elementInstanceKey !== undefined) assertKey(update.elementInstanceKey, 'elementInstanceKey');
  assertKey(update.processDefinitionKey, 'processDefinitionKey');
  if (typeof update.bpmnProcessId !== 'string' || update.bpmnProcessId.length === 0) throw new StoreError('invalid-argument', 'bpmnProcessId is required');
}

export function migrateSubscription(sub: Subscription, update: SubscriptionMigration): Subscription {
  return {
    ...sub,
    elementId: update.elementId,
    ...(update.elementInstanceKey !== undefined ? { elementInstanceKey: update.elementInstanceKey } : {}),
    processDefinitionKey: update.processDefinitionKey,
    bpmnProcessId: update.bpmnProcessId,
    ...(update.processDefinitionVersion !== undefined ? { processDefinitionVersion: update.processDefinitionVersion } : {}),
    ...(update.processDefinitionName !== undefined ? { processDefinitionName: update.processDefinitionName } : {}),
  };
}

/** Canonical comparison for subscription idempotence. */
export function sameSubscription(a: Subscription, b: Subscription): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(sub: Subscription): Subscription {
  return Object.fromEntries(
    Object.entries({ ...sub, correlationKey: sub.correlationKey ?? '' })
      .filter(([, v]) => v !== undefined)
      .sort(([x], [y]) => (x < y ? -1 : 1)),
  ) as unknown as Subscription;
}

/** The oldest open subscription per bpmnProcessId, skipping processes already correlated. */
export function selectInstanceTargets(open: readonly Subscription[], correlated: ReadonlySet<string>): Subscription[] {
  const sorted = [...open].sort((a, b) => compareKeys(a.id, b.id));
  const out: Subscription[] = [];
  const taken = new Set(correlated);
  for (const sub of sorted) {
    if (taken.has(sub.bpmnProcessId)) continue;
    taken.add(sub.bpmnProcessId);
    out.push(sub);
  }
  return out;
}

/** Starts eligible for a message: not already correlated to the process, and no active keyed instance. */
export function selectStarts(starts: readonly StartSubscription[], correlated: ReadonlySet<string>, correlationKey: string, active: ReadonlySet<string>): StartSubscription[] {
  return [...starts]
    .filter((s) => s.kind === 'message' && !correlated.has(s.bpmnProcessId) && (correlationKey === '' || !active.has(s.bpmnProcessId)))
    .sort((a, b) => (a.bpmnProcessId < b.bpmnProcessId ? -1 : a.bpmnProcessId > b.bpmnProcessId ? 1 : 0));
}

export function isAlive(message: MessageRow, now: number): boolean {
  return message.timeToLiveMs > 0 && Date.parse(message.expiresAt) > now;
}

export function messageRow(input: MessageInput, messageKey: string, now: number): MessageRow {
  const row: MessageRow = {
    messageKey,
    name: input.name,
    correlationKey: input.correlationKey,
    tenantId: input.tenantId,
    variables: input.variables,
    timeToLiveMs: input.timeToLiveMs,
    publishedAt: iso(now),
    expiresAt: iso(now + input.timeToLiveMs),
  };
  return input.messageId === undefined ? row : { ...row, messageId: input.messageId };
}

export function subscriptionSearchRow(sub: Subscription, state: string, now: number): EntityRow<'messageSubscription'> {
  return {
    businessId: sub.businessId ?? null,
    messageSubscriptionKey: sub.id,
    processDefinitionId: sub.bpmnProcessId,
    processDefinitionKey: sub.processDefinitionKey,
    processInstanceKey: sub.processInstanceKey,
    rootProcessInstanceKey: sub.rootProcessInstanceKey ?? null,
    elementId: sub.elementId,
    elementInstanceKey: sub.elementInstanceKey,
    messageSubscriptionState: state,
    lastUpdatedDate: iso(now),
    messageName: sub.name,
    correlationKey: sub.correlationKey ?? '',
    messageSubscriptionType: 'PROCESS_EVENT',
    toolProperties: {},
    processDefinitionName: sub.processDefinitionName ?? null,
    processDefinitionVersion: sub.processDefinitionVersion ?? null,
    toolName: null,
    inboundConnectorType: null,
    tenantId: sub.tenantId,
  };
}

export function startSearchRow(start: StartSubscription, state: string, now: number): EntityRow<'messageSubscription'> {
  return {
    businessId: null,
    messageSubscriptionKey: start.subscriptionKey,
    processDefinitionId: start.bpmnProcessId,
    processDefinitionKey: start.processDefinitionKey,
    processInstanceKey: null,
    rootProcessInstanceKey: null,
    elementId: start.elementId,
    elementInstanceKey: null,
    messageSubscriptionState: state,
    lastUpdatedDate: iso(now),
    messageName: start.name,
    correlationKey: null,
    messageSubscriptionType: 'START_EVENT',
    toolProperties: {},
    processDefinitionName: start.processDefinitionName ?? null,
    processDefinitionVersion: start.processDefinitionVersion ?? null,
    toolName: null,
    inboundConnectorType: null,
    tenantId: start.tenantId,
  };
}

export function isInterrupting(sub: Subscription): boolean {
  return sub.interrupting !== false;
}

/** The correlate response target: a new instance first, else the oldest subscription. */
export function primaryDelivery(deliveries: readonly Delivery[]): Delivery {
  return deliveries.find((d) => d.target.kind === 'start') ?? deliveries[0];
}

/** Camunda reports one partition; rice-flow has no partitions. PROVISIONAL until a recording shows the value. */
export const CORRELATION_PARTITION = 1;

/** The search row of a message correlated to a delivery target (a subscription, or a start event's new instance). */
export function correlatedRow(correlationId: string, message: MessageRow, target: DeliveryTarget, now: number): EntityRow<'correlatedMessageSubscription'> {
  const sub = target.kind === 'instance' ? target.subscription : undefined;
  const start = target.kind === 'start' ? target.start : undefined;
  return {
    businessId: sub?.businessId ?? null,
    correlationKey: message.correlationKey === '' ? null : message.correlationKey,
    correlationTime: iso(now),
    elementId: sub?.elementId ?? start?.elementId ?? '',
    elementInstanceKey: sub?.elementInstanceKey ?? null,
    messageKey: message.messageKey,
    messageName: message.name,
    partitionId: CORRELATION_PARTITION,
    processDefinitionId: sub?.bpmnProcessId ?? start?.bpmnProcessId ?? '',
    processDefinitionKey: sub?.processDefinitionKey ?? start?.processDefinitionKey ?? null,
    processInstanceKey: sub?.processInstanceKey ?? (target.kind === 'start' ? target.keys.start : ''),
    rootProcessInstanceKey: sub?.rootProcessInstanceKey ?? null,
    subscriptionKey: sub?.id ?? start?.subscriptionKey ?? '',
    tenantId: message.tenantId,
    correlationId,
  };
}
