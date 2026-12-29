// Engine state helpers: the initial state, key allocation and read-only views the adapter's queries and update validators
// use. Pure; no host time, randomness or Node built-ins.
import { ENGINE_STATE_SCHEMA, type EngineState, type Json, type JsonObject } from './types.js';

export function initialState(): EngineState {
  return {
    schema: ENGINE_STATE_SCHEMA,
    irSha256: '',
    bpmnProcessId: '',
    processInstanceKey: '',
    status: 'new',
    keys: { next: '0', end: '0', requested: false },
    sequence: 0,
    order: 0,
    instances: {},
    variables: {},
    triggers: {},
    jobs: {},
    userTasks: {},
    decisions: {},
    children: {},
    compensation: [],
    incidents: {},
    dedupe: [],
    options: {},
  };
}

export const KEY_LOW_WATERMARK = 256n;
export const KEY_REQUEST_COUNT = 4096;

export class EngineFault extends Error {
  constructor(
    readonly code: 'KEY_BLOCK_EXHAUSTED' | 'NOT_STARTED' | 'RUNAWAY',
    message: string,
  ) {
    super(message);
    this.name = 'EngineFault';
  }
}

// Numeric order of 64-bit decimal key strings (shorter is smaller; same length compares as text).
export function compareKeys(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortedKeys(record: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(record).sort(compareKeys);
}

export function remainingKeys(state: EngineState): bigint {
  return BigInt(state.keys.end) - BigInt(state.keys.next);
}

// Can a message be delivered to this subscription now? The `deliverMessage` update validator calls this, so a message
// whose subscription closed (for example an event-based gateway whose timer won) is rejected and re-buffered.
export function canDeliver(state: EngineState, subscriptionId: string): boolean {
  const trigger = state.triggers[subscriptionId];
  return state.status === 'active' && trigger?.kind === 'message';
}

export interface TokenView {
  readonly elementId: string;
  readonly scopeKey: string | null;
  readonly elementInstanceKey?: string;
  readonly waitingAtJoin?: { readonly flowId: string; readonly count: number };
}

// Every token: one per active leaf element instance, plus each arrival waiting at a joining gateway.
export function tokens(state: EngineState): TokenView[] {
  const parents = new Set(Object.values(state.instances).map((i) => i.parentKey));
  const out: TokenView[] = [];
  for (const key of sortedKeys(state.instances)) {
    const instance = state.instances[key];
    if (!instance) continue;
    if (!parents.has(key) && instance.role !== 'process') out.push({ elementId: instance.elementId, scopeKey: instance.parentKey, elementInstanceKey: key });
    for (const [gateway, flows] of Object.entries(instance.joins ?? {})) {
      for (const [flowId, count] of Object.entries(flows)) if (count > 0) out.push({ elementId: gateway, scopeKey: key, waitingAtJoin: { flowId, count } });
    }
  }
  return out;
}

export interface ElementInstanceView {
  readonly key: string;
  readonly elementId: string;
  readonly parentKey: string | null;
  readonly status: string;
  readonly incidentKey?: string;
}

export function elementInstances(state: EngineState): ElementInstanceView[] {
  const incidentByElement = new Map(Object.values(state.incidents).map((i) => [i.elementInstanceKey, i.incidentKey]));
  return sortedKeys(state.instances).map((key) => {
    const i = state.instances[key];
    const view: ElementInstanceView = { key, elementId: i?.elementId ?? '', parentKey: i?.parentKey ?? null, status: i?.status ?? '' };
    const incidentKey = incidentByElement.get(key);
    return incidentKey ? { ...view, incidentKey } : view;
  });
}

// A JSON round trip restores Object.prototype on every scope. Variable names can also be "__proto__".
export function ownValue<T>(scope: Readonly<Record<string, T>> | undefined, name: string): T | undefined {
  return scope && Object.hasOwn(scope, name) ? scope[name] : undefined;
}

export function setOwn<T>(scope: Record<string, T>, name: string, value: T): void {
  Object.defineProperty(scope, name, { value, writable: true, enumerable: true, configurable: true });
}

// Variables visible from a scope (root first, inner scopes override), or the root scope's when no key is given.
export function visibleVariables(state: EngineState, scopeKey?: string): JsonObject {
  const chain: string[] = [];
  let at: string | null = scopeKey ?? state.processInstanceKey;
  while (at !== null) {
    chain.push(at);
    at = state.instances[at]?.parentKey ?? null;
  }
  const out: Record<string, Json> = {};
  for (const key of chain.reverse()) for (const [name, v] of Object.entries(state.variables[key] ?? {})) setOwn(out, name, v.value);
  return out;
}
