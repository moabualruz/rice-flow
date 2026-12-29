// Scopes of the token engine (plan unit U08): embedded, event and transaction subprocesses, boundary events, error and
// escalation propagation, compensation, cancel, multi-instance and standard loops, and call activities. `Engine` extends
// the core reducer (`Run`) through its hooks; it keeps the same JSON state and the same purity rules.
import { Run } from './engine.js';
import { type Graph, graphOf } from './graph.js';
import type { BpmnIr, IrElement, IrEvent, IrEventDefinition, IrFlow, IrSingleEventDefinition, IrSubProcess } from './ir.js';
import { ownValue } from './state.js';
import type { CompensationEntry, ElementInstanceState, EngineState, Json, JsonObject, LoopState, TriggerState } from './types.js';

type Catch =
  | { readonly kind: 'boundary'; readonly activity: ElementInstanceState; readonly element: IrEvent }
  | { readonly kind: 'eventSub'; readonly scope: ElementInstanceState; readonly eventSub: string; readonly start: IrEvent };

// One queued compensation step: the compensated activity instance, its handler and its compensation boundary event.
type CompensationStep = { readonly elementId: string; readonly instanceKey: string; readonly handler: string };

const ARMABLE = new Set(['timer', 'message', 'signal', 'conditional']);

export const isActivity = (e: IrElement): boolean => e.kind === 'task' || e.kind === 'subProcess' || e.kind === 'callActivity';

function singles(def: IrEventDefinition): readonly IrSingleEventDefinition[] {
  return def.type === 'multiple' ? def.definitions : [def];
}

export function armable(def: IrEventDefinition): boolean {
  return singles(def).every((d) => ARMABLE.has(d.type));
}

export class Engine extends Run {
  // ---- scope activation ----

  override activate(instance: ElementInstanceState): void {
    if (instance.role === 'body') {
      this.startBody(instance);
      return;
    }
    const element = this.graph.element(instance.elementId);
    const parent = instance.parentKey === null ? undefined : this.instance(instance.parentKey);
    if (instance.role === 'element' && isActivity(element) && parent?.role !== 'body' && !this.armBoundaries(instance)) return;
    super.activate(instance);
  }

  // Arm the timer, message, signal and conditional boundary events of an activity (or of its loop body). Returns false when
  // an incident was raised.
  armBoundaries(owner: ElementInstanceState): boolean {
    this.closeTriggersOf(owner.key);
    for (const boundary of this.graph.boundaries(owner.elementId)) {
      if (boundary.kind !== 'boundaryEvent' || !armable(boundary.event)) continue;
      const armed = this.armEvent(owner, boundary.id, boundary.event, boundary.interrupting !== false, owner.key, false);
      if (!armed.ok) {
        this.closeTriggersOf(owner.key);
        this.raise(owner, armed.type, armed.message, { kind: 'activate', key: owner.key });
        return false;
      }
    }
    this.variablesChanged = true;
    return true;
  }

  // Event subprocess start events of a scope: timer, message, signal and conditional starts are armed on the scope
  // instance. Error, escalation and compensation starts are found when such an event is thrown.
  override armScopeTriggers(scope: ElementInstanceState, scopeId: string): boolean {
    for (const sub of this.graph.elementsIn(scopeId)) {
      if (sub.kind !== 'subProcess' || !sub.triggeredByEvent) continue;
      for (const start of this.graph.elementsIn(sub.inner)) {
        if (start.kind !== 'startEvent' || !armable(start.event) || start.event.type === 'none') continue;
        const armed = this.armEvent(scope, start.id, start.event, start.interrupting !== false, scope.key, false);
        if (!armed.ok) {
          this.raise(scope, armed.type, armed.message, { kind: 'activate', key: scope.key });
          return false;
        }
      }
    }
    this.variablesChanged = true;
    return true;
  }

  override subProcess(instance: ElementInstanceState, element: IrElement): void {
    if (element.kind !== 'subProcess') return;
    if (element.adHoc) {
      this.startAdHoc(instance, element);
      return;
    }
    if (element.triggeredByEvent) {
      this.raise(instance, 'UNSUPPORTED_ELEMENT', `event subprocess '${element.id}' cannot be entered by a sequence flow`, { kind: 'none' });
      return;
    }
    if (!this.initScope(instance, element.inner)) return;
    if (this.graph.elementsIn(element.inner).length === 0) {
      this.completeSoon(instance);
      return;
    }
    this.startScope(instance, element.inner);
  }

  override callActivity(instance: ElementInstanceState, element: IrElement): void {
    if (element.kind !== 'callActivity') return;
    const vars = this.visible(instance.key);
    const local = this.localValues(instance.key);
    const called = this.text(element.called, vars, 'called element', local);
    if (!called.ok) {
      this.raise(instance, 'CALLED_ELEMENT_ERROR', called.message, { kind: 'activate', key: instance.key });
      return;
    }
    const mapped = this.mapEntries(element.propagate.inputs, vars, vars, local, 'inputs');
    if (!mapped.ok) {
      this.raise(instance, mapped.type, mapped.message, { kind: 'activate', key: instance.key });
      return;
    }
    const toChild = element.propagate.propagateAll?.toChild ?? true;
    const childKey = this.nextKey();
    this.state.children[childKey] = instance.key;
    instance.status = 'waiting';
    instance.wait = { kind: 'child', childKey, bpmnProcessId: called.value };
    this.commands.push({
      type: 'startChild',
      child: {
        childKey,
        processInstanceKey: this.state.processInstanceKey,
        elementInstanceKey: instance.key,
        elementId: element.id,
        bpmnProcessId: called.value,
        binding: element.binding,
        variables: { ...(toChild ? vars : {}), ...mapped.value.target },
      },
    });
  }

  // ---- triggers ----

  override keepsTrigger(trigger: TriggerState, element: IrElement): boolean {
    return !trigger.interrupting && trigger.kind !== 'timer' && (element.kind === 'boundaryEvent' || element.kind === 'startEvent');
  }

  override fireScoped(owner: ElementInstanceState, trigger: TriggerState, element: IrElement, payload: JsonObject): void {
    if (element.kind === 'boundaryEvent') {
      this.catchAtBoundary(owner, element, payload, trigger.interrupting);
      return;
    }
    if (element.kind === 'startEvent') {
      const eventSub = this.graph.scope(element.scope).owner;
      if (eventSub !== undefined) this.startEventSub(owner, eventSub, element, payload, trigger.interrupting);
    }
  }

  catchAtBoundary(activity: ElementInstanceState, boundary: IrEvent, payload: JsonObject, interrupting: boolean): void {
    const parentKey = activity.parentKey;
    if (parentKey === null) return;
    if (interrupting) {
      this.terminate(activity);
      this.queue.push({ op: 'scopeCheck', key: parentKey });
    }
    this.completeSoon(this.createInstance(boundary.id, parentKey), payload);
  }

  startEventSub(scope: ElementInstanceState, eventSubId: string, start: IrEvent, payload: JsonObject, interrupting: boolean): void {
    if (interrupting) {
      for (const child of this.childrenOf(scope.key).reverse()) this.terminate(child);
      delete scope.joins;
      delete scope.complexReset;
      // No other event subprocess of this scope can start once an interrupting one runs.
      this.closeTriggersOf(scope.key, (t) => this.graph.element(t.elementId).kind !== 'startEvent');
    }
    const sub = this.createInstance(eventSubId, scope.key);
    const element = this.graph.element(eventSubId) as IrSubProcess;
    if (!this.initScope(sub, element.inner)) return;
    this.completeSoon(this.createInstance(start.id, sub.key), payload);
  }

  // ---- error and escalation ----

  // Find the innermost catch for an error or escalation thrown at `source`: at each level the event subprocesses of a
  // scope (inside) come before the boundary events of the activity (outside), and a matching code before a catch-all.
  findCatch(source: ElementInstanceState, type: 'error' | 'escalation', code: string): Catch | undefined {
    const path = new Set<string>();
    let at: ElementInstanceState | undefined = source;
    let first = true;
    while (at) {
      path.add(at.elementId);
      const parent: ElementInstanceState | undefined = at.parentKey === null ? undefined : this.instance(at.parentKey);
      const element = at.role === 'process' ? undefined : this.graph.element(at.elementId);
      if (!first || (element && isActivity(element))) {
        const scopeId = at.role === 'process' ? this.graph.rootScope : at.role === 'element' && element?.kind === 'subProcess' ? element.inner : undefined;
        if (scopeId !== undefined && !first) {
          const found = this.eventSubCatch(scopeId, type, code, path, at);
          if (found) return { kind: 'eventSub', scope: at, ...found };
        }
        const ownsBoundaries = at.role === 'body' || (at.role === 'element' && parent?.role !== 'body');
        if (ownsBoundaries) {
          const boundary = this.bestMatch(
            this.graph.boundaries(at.elementId).filter((b): b is IrEvent => b.kind === 'boundaryEvent'),
            type,
            code,
            at.key,
          );
          if (boundary) return { kind: 'boundary', activity: at, element: boundary };
        }
      }
      first = false;
      at = parent;
    }
    return undefined;
  }

  eventSubCatch(scopeId: string, type: 'error' | 'escalation', code: string, path: Set<string>, scope: ElementInstanceState): { eventSub: string; start: IrEvent } | undefined {
    const starts: IrEvent[] = [];
    const owners = new Map<string, string>();
    for (const sub of this.graph.elementsIn(scopeId)) {
      if (sub.kind !== 'subProcess' || !sub.triggeredByEvent || path.has(sub.id)) continue;
      for (const start of this.graph.elementsIn(sub.inner)) {
        if (start.kind === 'startEvent') {
          starts.push(start);
          owners.set(start.id, sub.id);
        }
      }
    }
    const start = this.bestMatch(starts, type, code, scope.key);
    return start ? { eventSub: owners.get(start.id) as string, start } : undefined;
  }

  bestMatch(candidates: readonly IrEvent[], type: 'error' | 'escalation', code: string, scopeKey: string): IrEvent | undefined {
    let fallback: IrEvent | undefined;
    for (const candidate of candidates) {
      const def = candidate.event;
      if (def.type !== type) continue;
      const ref = def.type === 'error' ? def.error : def.type === 'escalation' ? def.escalation : undefined;
      const target = ref === undefined ? undefined : (type === 'error' ? this.ir.errors : this.ir.escalations).find((e) => e.id === ref);
      if (target?.code === undefined) {
        fallback ??= candidate;
        continue;
      }
      const v = this.value(target.code, this.visible(scopeKey), this.localValues(scopeKey));
      if (v.ok && String(v.value) === code) return candidate;
    }
    return fallback;
  }

  codeOf(type: 'error' | 'escalation', ref: string | undefined, scopeKey: string): string {
    if (ref === undefined) return '';
    const target = (type === 'error' ? this.ir.errors : this.ir.escalations).find((e) => e.id === ref);
    if (target?.code === undefined) return '';
    const v = this.value(target.code, this.visible(scopeKey), this.localValues(scopeKey));
    return v.ok && v.value !== null ? String(v.value) : '';
  }

  recordTransition(instance: ElementInstanceState, intent: 'errorThrown' | 'escalated' | 'compensated'): void {
    this.record('elementInstance', intent, instance.key, { elementId: instance.elementId, ...(instance.parentKey !== null ? { scopeKey: instance.parentKey } : {}) });
  }

  // A job, a child or an error end event threw a BPMN error.
  override throwError(source: ElementInstanceState, code: string, message: string, variables: JsonObject): void {
    const found = this.findCatch(source, 'error', code);
    if (!found) {
      this.raise(source, 'UNHANDLED_ERROR_EVENT', `unhandled BPMN error '${code}'${message ? `: ${message}` : ''}`, { kind: 'activate', key: source.key });
      return;
    }
    this.recordTransition(source, 'errorThrown');
    if (this.graph.element(source.elementId).kind === 'endEvent') this.finishThrower(source);
    this.applyCatch(found, variables, true);
  }

  applyCatch(found: Catch, variables: JsonObject, interrupting: boolean): void {
    if (found.kind === 'boundary') this.catchAtBoundary(found.activity, found.element, variables, interrupting);
    else this.startEventSub(found.scope, found.eventSub, found.start, variables, interrupting);
  }

  // A throw event that has done its work completes without taking flows (its scope reacts to what it threw).
  finishThrower(instance: ElementInstanceState): void {
    this.closeTriggersOf(instance.key);
    this.resolveIncidentsOf(instance);
    instance.wait = undefined;
    this.recordElement('completed', instance);
    this.removeInstance(instance);
    if (instance.parentKey !== null) this.queue.push({ op: 'scopeCheck', key: instance.parentKey });
  }

  override throwScopeEvent(instance: ElementInstanceState, element: IrElement, def: IrEventDefinition): void {
    switch (def.type) {
      case 'error':
        this.throwError(instance, this.codeOf('error', def.error, instance.key), '', {});
        return;
      case 'escalation':
        this.throwEscalation(instance, this.codeOf('escalation', def.escalation, instance.key));
        return;
      case 'compensation':
        this.compensate(instance, instance.parentKey ?? this.state.processInstanceKey, def.activity, def.waitForCompletion ? 'complete' : 'detach');
        return;
      case 'cancel':
        this.cancelTransaction(instance);
        return;
      default:
        this.raise(instance, 'UNSUPPORTED_ELEMENT', `a ${def.type} event cannot be thrown by '${element.id}'`, { kind: 'activate', key: instance.key });
    }
  }

  // An escalation: a catch handles it (interrupting or not); uncaught, the throw just completes.
  throwEscalation(source: ElementInstanceState, code: string): void {
    this.recordTransition(source, 'escalated');
    const found = this.findCatch(source, 'escalation', code);
    if (!found) {
      this.completeSoon(source);
      return;
    }
    const interrupting = (found.kind === 'boundary' ? found.element : found.start).interrupting !== false;
    if (interrupting) {
      this.finishThrower(source);
      this.applyCatch(found, {}, true);
      return;
    }
    this.applyCatch(found, {}, false);
    this.completeSoon(source);
  }

  // ---- compensation ----

  // Completed activities with a compensation handler, and completed scopes holding such activities, enter the log.
  override afterComplete(instance: ElementInstanceState): void {
    const element = this.graph.element(instance.elementId);
    const compensating = instance.attrs?.compensating;
    if (typeof compensating === 'string') {
      this.record('elementInstance', 'compensated', compensating, { elementId: String(instance.attrs?.compensatedElement ?? '') });
      this.compensationStepDone(String(instance.attrs?.compensationOwner ?? ''));
      return;
    }
    if (instance.role === 'process') return;
    const parent = instance.parentKey === null ? undefined : this.instance(instance.parentKey);
    if (parent?.role === 'body' && parent.loop) parent.loop.completed += 1;
    if (!isActivity(element) || ('isForCompensation' in element && element.isForCompensation)) return;
    if (element.kind === 'subProcess' && element.triggeredByEvent) return;
    const scopeKey = instance.parentKey ?? this.state.processInstanceKey;
    const handler =
      instance.role === 'body'
        ? undefined
        : ((element.kind === 'task' || element.kind === 'subProcess' || element.kind === 'callActivity' ? element.compensation : undefined) ?? this.compensationEventSub(element));
    const inner = this.state.compensation.some((e) => e.scopeKey === instance.key);
    if (handler !== undefined) {
      if (inner) this.dropEntries(instance.key);
      this.logCompensation({ elementId: element.id, elementInstanceKey: instance.key, scopeKey, handler });
    } else if (inner) {
      this.logCompensation({ elementId: element.id, elementInstanceKey: instance.key, scopeKey });
    }
  }

  logCompensation(entry: Omit<CompensationEntry, 'order'>): void {
    this.state.order += 1;
    this.state.compensation.push({ ...entry, order: this.state.order });
  }

  dropEntries(scopeKey: string): void {
    const drop = this.state.compensation.filter((e) => e.scopeKey === scopeKey);
    this.state.compensation = this.state.compensation.filter((e) => e.scopeKey !== scopeKey);
    for (const e of drop) this.dropEntries(e.elementInstanceKey);
  }

  // The steps that compensate a scope (or one activity in it), most recent first; scopes without their own handler
  // contribute their inner entries in their place. Taken entries leave the log.
  takeCompensation(scopeKey: string, activity?: string): CompensationStep[] {
    const selected = this.state.compensation.filter((e) => e.scopeKey === scopeKey && (activity === undefined || e.elementId === activity)).sort((a, b) => b.order - a.order);
    const taken = new Set(selected);
    this.state.compensation = this.state.compensation.filter((e) => !taken.has(e));
    const steps: CompensationStep[] = [];
    for (const entry of selected) {
      if (entry.handler !== undefined) steps.push({ elementId: entry.elementId, instanceKey: entry.elementInstanceKey, handler: entry.handler });
      else steps.push(...this.takeCompensation(entry.elementInstanceKey));
    }
    return steps;
  }

  // Run the compensation of a scope one handler at a time in reverse completion order. `then` says what the owner does
  // when every handler finished: complete (a waiting throw), cancel (a transaction's cancel end event) or nothing.
  compensate(owner: ElementInstanceState, scopeKey: string, activity: string | undefined, then: 'complete' | 'cancel' | 'detach'): void {
    const steps = this.takeCompensation(scopeKey, activity);
    if (then === 'detach') {
      const hostKey = owner.parentKey ?? this.state.processInstanceKey;
      for (const s of steps) this.runHandler(s, hostKey, '');
      this.completeSoon(owner);
      return;
    }
    owner.status = 'waiting';
    owner.wait = { kind: 'compensation' };
    owner.attrs = { ...(owner.attrs ?? {}), compensationQueue: steps as unknown as Json, compensationThen: then };
    this.compensationStepDone(owner.key);
  }

  compensationStepDone(ownerKey: string): void {
    const owner = this.instance(ownerKey);
    if (!Array.isArray(owner?.attrs?.compensationQueue)) return;
    const queue = (owner.attrs.compensationQueue as unknown as CompensationStep[]).slice();
    const next = queue.shift();
    owner.attrs = { ...(owner.attrs ?? {}), compensationQueue: queue as unknown as Json };
    if (next) {
      this.runHandler(next, owner.parentKey ?? this.state.processInstanceKey, owner.key);
      return;
    }
    owner.wait = undefined;
    const then = owner.attrs?.compensationThen;
    if (then === 'cancel') this.finishCancel(owner);
    else this.completeSoon(owner);
  }

  // A subprocess whose scope holds an event subprocess with a compensation start event is compensated by running that event
  // subprocess (BPMN 2.0.2 13.5.5), in place of compensating its inner activities one by one.
  compensationEventSub(element: IrElement): string | undefined {
    if (element.kind !== 'subProcess' || element.triggeredByEvent) return undefined;
    return this.graph
      .elementsIn(element.inner)
      .find((e) => e.kind === 'subProcess' && e.triggeredByEvent && this.graph.elementsIn(e.inner).some((s) => s.kind === 'startEvent' && s.event.type === 'compensation'))?.id;
  }

  runHandler(s: CompensationStep, hostKey: string, ownerKey: string): void {
    const boundary = this.graph.boundaries(s.elementId).find((b) => b.kind === 'boundaryEvent' && b.event.type === 'compensation');
    if (boundary) {
      const mark = this.createInstance(boundary.id, hostKey, 'element');
      this.recordElement('completed', mark);
      this.removeInstance(mark);
    }
    const handler = this.createInstance(s.handler, hostKey, 'element');
    handler.attrs = { compensating: s.instanceKey, compensatedElement: s.elementId, compensationOwner: ownerKey };
    const element = this.graph.element(s.handler);
    if (element.kind === 'subProcess' && element.triggeredByEvent) {
      // A compensation event subprocess runs from its compensation start event.
      const startEvent = this.graph.elementsIn(element.inner).find((e) => e.kind === 'startEvent' && e.event.type === 'compensation');
      if (!startEvent || !this.initScope(handler, element.inner)) return;
      this.completeSoon(this.createInstance(startEvent.id, handler.key), {});
      return;
    }
    this.activate(handler);
  }

  // ---- transactions ----

  // A cancel end event: every other token of the transaction ends, its completed activities are compensated, then the
  // transaction is terminated and its cancel boundary event fires.
  cancelTransaction(end: ElementInstanceState): void {
    let at = end.parentKey === null ? undefined : this.instance(end.parentKey);
    while (at && !(at.role === 'element' && this.isTransaction(at.elementId))) at = at.parentKey === null ? undefined : this.instance(at.parentKey);
    if (!at) {
      this.raise(end, 'UNSUPPORTED_ELEMENT', `cancel end event '${end.elementId}' is not inside a transaction`, { kind: 'none' });
      return;
    }
    for (const child of this.childrenOf(at.key).reverse()) if (child.key !== end.key) this.terminate(child);
    delete at.joins;
    delete at.complexReset;
    this.compensate(end, at.key, undefined, 'cancel');
  }

  isTransaction(elementId: string): boolean {
    const element = this.graph.element(elementId);
    return element.kind === 'subProcess' && element.transaction;
  }

  finishCancel(end: ElementInstanceState): void {
    const transaction = end.parentKey === null ? undefined : this.instance(end.parentKey);
    this.finishThrower(end);
    let tx = transaction;
    while (tx && !(tx.role === 'element' && this.isTransaction(tx.elementId))) tx = tx.parentKey === null ? undefined : this.instance(tx.parentKey);
    if (!tx || tx.parentKey === null) return;
    const parentKey = tx.parentKey;
    const boundary = this.graph.boundaries(tx.elementId).find((b): b is IrEvent => b.kind === 'boundaryEvent' && b.event.type === 'cancel');
    this.terminate(tx);
    this.queue.push({ op: 'scopeCheck', key: parentKey });
    if (boundary) this.completeSoon(this.createInstance(boundary.id, parentKey), {});
  }

  // ---- loops and multi-instance ----

  startBody(body: ElementInstanceState): void {
    const element = this.graph.element(body.elementId);
    const loop = 'loop' in element ? element.loop : undefined;
    if (!loop) return;
    if (!this.armBoundaries(body)) return;
    const vars = this.visible(body.key);
    const local = this.localValues(body.key);
    if (loop.kind === 'standard') {
      body.loop = { counter: 0, completed: 0, active: 0 };
      if (loop.testBefore && !this.loopContinues(body)) {
        this.completeSoon(body);
        return;
      }
      this.spawnInner(body);
      return;
    }
    let total: number;
    let items: Json[] | undefined;
    if (loop.inputCollection) {
      const v = this.evaluate(loop.inputCollection, vars, local);
      if (!v.ok || !Array.isArray(v.value)) {
        this.raise(body, 'EXTRACT_VALUE_ERROR', v.ok ? `input collection of '${element.id}' is not a list: ${JSON.stringify(v.value)}` : v.message, {
          kind: 'activate',
          key: body.key,
        });
        return;
      }
      items = [...(v.value as Json[])];
      total = items.length;
    } else if (loop.cardinality) {
      const evaluated = this.evaluate(loop.cardinality, vars, local);
      // A cardinality written as text (Camunda 7 `loopCardinality` bodies such as "5") counts as its integer.
      const v =
        evaluated.ok && typeof evaluated.value === 'string' && /^\d+$/.test(evaluated.value.trim()) ? { ok: true as const, value: Number(evaluated.value.trim()) } : evaluated;
      if (!v.ok || typeof v.value !== 'number' || !Number.isInteger(v.value) || v.value < 0) {
        this.raise(body, 'EXTRACT_VALUE_ERROR', v.ok ? `loop cardinality of '${element.id}' is not a non-negative integer: ${JSON.stringify(v.value)}` : v.message, {
          kind: 'activate',
          key: body.key,
        });
        return;
      }
      total = v.value;
    } else {
      // Neither a collection nor a cardinality (a marker modelled without data, as in interchange models): one instance.
      total = 1;
    }
    const state: LoopState = { counter: 0, total, completed: 0, active: 0 };
    if (items) state.items = items;
    body.loop = state;
    if (loop.outputCollection) this.setLocal(body.key, loop.outputCollection, new Array<Json>(total).fill(null));
    if (total === 0) {
      this.completeSoon(body);
      return;
    }
    const first = loop.sequential ? 1 : total;
    for (let i = 0; i < first; i++) this.spawnInner(body);
  }

  spawnInner(body: ElementInstanceState): void {
    const element = this.graph.element(body.elementId);
    const loop = 'loop' in element ? element.loop : undefined;
    const state = body.loop as LoopState;
    state.counter += 1;
    state.active += 1;
    const inner = this.createInstance(body.elementId, body.key, 'element');
    this.setLocal(inner.key, 'loopCounter', state.counter);
    if (loop?.kind === 'multiInstance' && loop.inputElement && state.items) this.setLocal(inner.key, loop.inputElement, state.items[state.counter - 1] ?? null);
    this.activate(inner);
  }

  loopVariables(body: ElementInstanceState): JsonObject {
    const state = body.loop as LoopState;
    const active = this.childrenOf(body.key).length;
    return {
      ...this.visible(body.key),
      loopCounter: state.counter,
      numberOfInstances: state.total ?? state.counter,
      numberOfActiveInstances: active,
      numberOfCompletedInstances: state.completed,
      numberOfTerminatedInstances: Math.max(0, state.counter - state.completed - active),
    };
  }

  loopContinues(body: ElementInstanceState): boolean {
    const element = this.graph.element(body.elementId);
    const loop = 'loop' in element ? element.loop : undefined;
    if (loop?.kind !== 'standard') return false;
    const state = body.loop as LoopState;
    if (loop.maximum !== undefined && state.counter >= loop.maximum) return false;
    if (!loop.condition) return false;
    const v = this.evaluate(loop.condition, this.loopVariables(body), this.localValues(body.key));
    return v.ok && v.value === true;
  }

  override bodyCheck(body: ElementInstanceState): void {
    const element = this.graph.element(body.elementId);
    const loop = 'loop' in element ? element.loop : undefined;
    const state = body.loop;
    if (!loop || !state) return;
    const active = this.childrenOf(body.key);
    state.active = active.length;
    if (loop.kind === 'standard') {
      if (active.length > 0) return;
      if (this.loopContinues(body)) this.spawnInner(body);
      else this.completeSoon(body);
      return;
    }
    if (loop.completionCondition && state.completed > 0) {
      const v = this.evaluate(loop.completionCondition, this.loopVariables(body), this.localValues(body.key));
      if (v.ok && v.value === true) {
        for (const child of active.reverse()) this.terminate(child);
        this.completeSoon(body);
        return;
      }
    }
    if (active.length > 0) return;
    if (state.counter < (state.total ?? 0)) this.spawnInner(body);
    else this.completeSoon(body);
  }

  // An inner instance of a multi-instance activity writes its output element into the body's output collection.
  override beforeComplete(instance: ElementInstanceState, result?: JsonObject): boolean {
    const body = instance.parentKey === null ? undefined : this.instance(instance.parentKey);
    if (body?.role !== 'body') return true;
    const element = this.graph.element(instance.elementId);
    const loop = 'loop' in element ? element.loop : undefined;
    if (loop?.kind !== 'multiInstance' || !loop.outputCollection || !loop.outputElement) return true;
    const v = this.evaluate(loop.outputElement, { ...this.visible(instance.key), ...(result ?? {}) }, this.localValues(instance.key));
    if (!v.ok) {
      this.raise(instance, 'EXTRACT_VALUE_ERROR', v.message, { kind: 'complete', key: instance.key, ...(result ? { result } : {}) });
      return false;
    }
    const counter = ownValue(this.state.variables[instance.key], 'loopCounter')?.value;
    const current = ownValue(this.state.variables[body.key], loop.outputCollection)?.value;
    const list = Array.isArray(current) ? [...(current as Json[])] : [];
    if (typeof counter === 'number') list[counter - 1] = v.value;
    this.setLocal(body.key, loop.outputCollection, list);
    return true;
  }

  override complete(key: string, result?: JsonObject, leaveOnly = false): void {
    const instance = this.instance(key);
    if (!instance || instance.status === 'terminating') return;
    const element = this.graph.element(instance.elementId);
    if (instance.role === 'body') {
      if (!leaveOnly) {
        const loop = 'loop' in element ? element.loop : undefined;
        if (loop?.kind === 'multiInstance' && loop.outputCollection) {
          const value = ownValue(this.state.variables[key], loop.outputCollection)?.value ?? [];
          this.propagate(instance.parentKey ?? this.state.processInstanceKey, { [loop.outputCollection]: value });
        }
      }
      const flows = this.selectOutgoing(instance);
      if (!flows.ok) {
        this.raise(instance, flows.type, flows.message, { kind: 'leave', key });
        return;
      }
      this.leave(instance, flows.value);
      return;
    }
    if (element.kind === 'callActivity' && !leaveOnly && result) {
      const toParent = element.propagate.propagateAll?.toParent ?? true;
      if (toParent) this.propagate(key, result);
      else if (element.propagate.outputs.length === 0) {
        super.complete(key, undefined, leaveOnly);
        return;
      }
    }
    super.complete(key, result, leaveOnly);
  }

  override selectOutgoing(instance: ElementInstanceState) {
    const parent = instance.parentKey === null ? undefined : this.instance(instance.parentKey);
    if (parent?.role === 'body' && parent.elementId === instance.elementId) return { ok: true as const, value: [] as IrFlow[] };
    return super.selectOutgoing(instance);
  }

  override onTerminated(instance: ElementInstanceState): void {
    this.dropEntries(instance.key);
    const owner = instance.attrs?.compensationOwner;
    if (typeof owner === 'string' && owner !== '') this.compensationStepDone(owner);
  }

  override completeProcess(root: ElementInstanceState): void {
    this.state.compensation = [];
    super.completeProcess(root);
  }
  // ---- ad hoc subprocesses (BPMN 2.0.2 13.3.5, Camunda 8 ad-hoc sub-process) ----

  startAdHoc(instance: ElementInstanceState, element: IrSubProcess): void {
    if (!this.initScope(instance, element.inner)) return;
    const adHoc = element.adHoc;
    if (!adHoc) return;
    let initial: string[] = [];
    if (adHoc.activeElements) {
      const v = this.evaluate(adHoc.activeElements, this.visible(instance.key), this.localValues(instance.key));
      if (!v.ok) {
        this.raise(instance, v.type, v.message, { kind: 'activate', key: instance.key });
        return;
      }
      const list = v.value === null ? [] : Array.isArray(v.value) ? v.value : [v.value];
      if (!list.every((x): x is string => typeof x === 'string')) {
        this.raise(instance, 'EXTRACT_VALUE_ERROR', `active elements of '${element.id}' must be element ids, got ${JSON.stringify(v.value)}`, {
          kind: 'activate',
          key: instance.key,
        });
        return;
      }
      initial = list;
    }
    const problems = adHocProblems(this.ir, this.state, instance.key, initial, true);
    if (problems.length > 0) {
      this.raise(instance, 'EXTRACT_VALUE_ERROR', problems.join('; '), { kind: 'activate', key: instance.key });
      return;
    }
    if (initial.length > 0) instance.attrs = { ...(instance.attrs ?? {}), activated: true };
    for (const id of initial) this.enter(id, instance.key);
    this.queue.push({ op: 'scopeCheck', key: instance.key });
  }

  override onActivateElements(elementInstanceKey: string, elements: readonly string[], variables: JsonObject, cancelRemainingInstances = false): void {
    if (adHocProblems(this.ir, this.state, elementInstanceKey, elements, false, cancelRemainingInstances).length > 0) return;
    if (cancelRemainingInstances) {
      for (const child of this.childrenOf(elementInstanceKey).reverse()) this.terminate(child);
    }
    for (const [name, value] of Object.entries(variables)) this.setLocal(elementInstanceKey, name, value);
    const scope = this.instance(elementInstanceKey);
    if (scope) scope.attrs = { ...(scope.attrs ?? {}), activated: true };
    for (const id of elements) this.enter(id, elementInstanceKey);
  }

  // After each inner completion: the completion condition, then (with `cancelRemainingInstances`) the rest is cancelled.
  // Without a condition the subprocess completes once something was activated and nothing inside runs (Camunda 8); with
  // one, it waits for more selections until the condition holds.
  adHocCheck(scope: ElementInstanceState, element: IrSubProcess): void {
    const adHoc = element.adHoc;
    if (!adHoc) return;
    const children = this.childrenOf(scope.key);
    if (adHoc.completionCondition) {
      if (scope.attrs?.conditionMet !== true) {
        const v = this.evaluate(adHoc.completionCondition, this.visible(scope.key), this.localValues(scope.key));
        if (!v.ok) {
          this.raise(scope, 'CONDITION_ERROR', v.message, { kind: 'none' });
          return;
        }
        if (v.value !== true) return;
        scope.attrs = { ...(scope.attrs ?? {}), conditionMet: true };
      }
      if (adHoc.cancelRemainingInstances) for (const child of children.reverse()) this.terminate(child);
      else if (children.length > 0) return;
      this.completeSoon(scope);
      return;
    }
    if (children.length === 0 && scope.attrs?.activated === true) this.completeSoon(scope);
  }

  override scopeCheck(key: string): void {
    const scope = this.instance(key);
    if (scope?.role === 'element' && scope.status === 'active') {
      const element = this.graph.element(scope.elementId);
      if (element.kind === 'subProcess' && element.adHoc) {
        this.adHocCheck(scope, element);
        return;
      }
    }
    super.scopeCheck(key);
  }
}

// Why a selection of activities in a running ad hoc subprocess instance would be refused (empty when it is accepted). The
// adapter's update validator calls this; `step` ignores a refused selection.
export function adHocProblems(
  ir: BpmnIr,
  state: EngineState,
  elementInstanceKey: string,
  elements: readonly string[],
  initial = false,
  cancelRemainingInstances = false,
): string[] {
  const instance = state.instances[elementInstanceKey];
  const graph = graphOf(ir);
  const element = instance && instance.role === 'element' && graph.has(instance.elementId) ? graph.element(instance.elementId) : undefined;
  if (state.status !== 'active' || !instance || element?.kind !== 'subProcess' || !element.adHoc) return [`'${elementInstanceKey}' is not a running ad hoc subprocess instance`];
  if (!initial && elements.length === 0) return ['the selection is empty'];
  if (instance.attrs?.conditionMet === true) return [`the completion condition of '${element.id}' already holds`];
  const problems: string[] = [];
  const enabled = new Set(selectable(graph, element));
  for (const id of elements) if (!enabled.has(id)) problems.push(`'${id}' is not an activity of '${element.id}' that can be selected`);
  if (element.adHoc.ordering === 'sequential') {
    if (elements.length > 1) problems.push(`'${element.id}' is sequential: select one activity at a time`);
    const running = Object.values(state.instances).some((i) => i.parentKey === elementInstanceKey);
    if (!initial && !cancelRemainingInstances && running) problems.push(`'${element.id}' is sequential and an activity is still running`);
  }
  return problems;
}

// Activities a performer may select in an ad hoc subprocess: inner flow nodes without incoming flows (inner flows still
// order the rest), never start or boundary events, event subprocesses or compensation handlers.
function selectable(graph: Graph, element: IrSubProcess): string[] {
  return graph
    .elementsIn(element.inner)
    .filter((e) => {
      if (graph.incoming(e.id).length > 0) return false;
      if (e.kind === 'boundaryEvent' || e.kind === 'startEvent') return false;
      if (e.kind === 'subProcess' && e.triggeredByEvent) return false;
      return !('isForCompensation' in e && e.isForCompensation);
    })
    .map((e) => e.id);
}
