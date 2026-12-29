// The token engine: `step(ir, state, event, env)` returns the next state and the commands the adapter must execute.
//
// Pure and deterministic. The input state is never mutated; the step works on a JSON copy. All ordering is explicit
// (FIFO work queue, keys compared numerically), keys come only from the key block in state, time only from `env.now`, and
// FEEL only from `env.feel`. Nothing here reads host time, randomness, locale or Node built-ins, so the module runs in the
// Temporal workflow sandbox.
import type { ExpressionEvaluator } from './expressions.js';
import { type Graph, graphOf } from './graph.js';
import type { BpmnIr, IoParameter, IrElement, IrEventDefinition, IrExpression, IrFlow, IrProgram, JobBinding, UserTaskBinding } from './ir.js';
import { compareKeys, EngineFault, KEY_LOW_WATERMARK, KEY_REQUEST_COUNT, ownValue, remainingKeys, setOwn, sortedKeys, visibleVariables } from './state.js';
import { nextCycle, scheduleTimer } from './time.js';
import type {
  ElementInstanceState,
  EngineCommand,
  EngineEvent,
  EngineState,
  IncidentType,
  Json,
  JsonObject,
  ProjectionRecord,
  ProjectionValueType,
  RetryAction,
  StepEnv,
  StepResult,
  Subscription,
  TriggerState,
  UserTaskRequest,
} from './types.js';

export const DEDUPE_WINDOW = 2000;
const MAX_ITERATIONS = 1_000_000;

type Work = { readonly op: 'complete'; readonly key: string; readonly result?: JsonObject; readonly leaveOnly?: boolean } | { readonly op: 'scopeCheck'; readonly key: string };

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly type: IncidentType; readonly message: string };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = (type: IncidentType, message: string): Outcome<never> => ({ ok: false, type, message });

type EventElement = Extract<IrElement, { readonly event: IrEventDefinition }>;

const isObject = (value: Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

export class Run {
  // The definition the run interprets; a migration rebases both onto the target definition (`changes.ts`).
  graph: Graph;
  readonly commands: EngineCommand[] = [];
  readonly records: ProjectionRecord[] = [];
  protected readonly queue: Work[] = [];
  protected variablesChanged = false;
  private iterations = 0;

  constructor(
    public ir: BpmnIr,
    readonly state: EngineState,
    readonly env: StepEnv,
  ) {
    this.graph = graphOf(ir);
  }

  get feel(): ExpressionEvaluator {
    return this.env.feel;
  }

  // ---- event dispatch ----

  apply(event: EngineEvent): void {
    if (event.type === 'keys') {
      this.state.keys = { next: event.key.start, end: event.key.end, requested: false };
      return;
    }
    if (event.type === 'start') {
      if (event.options && this.state.status === 'new') this.state.options = { ...event.options };
      this.startProcess(event.variables, event.startEvent, event.key, event.processInstanceKey, event.startInstructions);
    } else {
      if (this.state.status !== 'active') return;
      switch (event.type) {
        case 'suspend':
          this.onSuspend();
          break;
        case 'resume':
          this.onResume();
          break;
        case 'assignUserTask':
          this.onAssignUserTask(event.userTaskKey, event.assignee, event.allowOverride !== false);
          break;
        case 'unassignUserTask':
          this.onUnassignUserTask(event.userTaskKey);
          break;
        case 'updateUserTask':
          this.onUpdateUserTask(event.userTaskKey, event.changeset ?? {});
          break;
        case 'jobCompleted':
          this.onJobCompleted(event.jobKey, event.payload);
          break;
        case 'jobFailed':
          this.onJobFailed(event.jobKey, event.payload);
          break;
        case 'jobError':
          this.onJobError(event.jobKey, event.payload);
          break;
        case 'timerFired':
          this.onTimer(event.timerId);
          break;
        case 'message':
          this.onMessage(event.subscriptionId, event.variables);
          break;
        case 'signal':
          this.onSignal(event.name, event.variables);
          break;
        case 'childCompleted':
          this.onChildCompleted(event.childKey, event.payload);
          break;
        case 'childFailed':
          this.onChildFailed(event.childKey, event.payload);
          break;
        case 'decisionEvaluated':
          this.onDecision(event.requestId, event.result);
          break;
        case 'userTaskCompleted':
          this.onUserTaskCompleted(event.userTaskKey, event.variables);
          break;
        case 'setVariables':
          this.onSetVariables(event.scopeKey, event.variables, event.local === true);
          break;
        case 'cancel':
          this.cancelProcess();
          break;
        case 'resolveIncident':
          this.onResolveIncident(event.incidentKey);
          break;
        case 'modify':
          this.onModify(event.plan);
          break;
        case 'migrate':
          this.onMigrate(event.plan, event.target);
          break;
        case 'activateElements':
          this.onActivateElements(event.elementInstanceKey, event.elements, isObject(event.variables) ? event.variables : {}, event.cancelRemainingInstances === true);
          break;
      }
    }
    this.settle();
  }

  finish(inputId: string | undefined): StepResult {
    const state = this.state;
    if (inputId !== undefined) {
      state.dedupe.push(inputId);
      if (state.dedupe.length > DEDUPE_WINDOW) state.dedupe.splice(0, state.dedupe.length - DEDUPE_WINDOW);
    }
    if (state.status === 'active' && !state.keys.requested && remainingKeys(state) < KEY_LOW_WATERMARK) {
      state.keys.requested = true;
      this.commands.push({ type: 'requestKeys', count: KEY_REQUEST_COUNT });
    }
    if (this.records.length > 0) this.commands.push({ type: 'project', records: this.records });
    return { state, commands: this.commands };
  }

  // ---- keys, records, commands ----

  nextKey(): string {
    const next = BigInt(this.state.keys.next);
    if (next >= BigInt(this.state.keys.end)) throw new EngineFault('KEY_BLOCK_EXHAUSTED', 'the key block is exhausted; supply a new block with a keys event and retry');
    this.state.keys.next = (next + 1n).toString();
    return next.toString();
  }

  record(
    valueType: ProjectionValueType,
    intent: string,
    key: string,
    extra: Omit<ProjectionRecord, 'processInstanceKey' | 'sequence' | 'valueType' | 'intent' | 'key'> = {},
  ): void {
    this.state.sequence += 1;
    this.records.push({ processInstanceKey: this.state.processInstanceKey, sequence: this.state.sequence, valueType, intent, key, ...extra });
  }

  recordElement(intent: string, instance: ElementInstanceState): void {
    this.record('elementInstance', intent, instance.key, {
      elementId: instance.elementId,
      ...(instance.parentKey !== null ? { scopeKey: instance.parentKey } : {}),
      value: { bpmnElementType: this.elementType(instance), role: instance.role },
    });
  }

  elementType(instance: ElementInstanceState): string {
    if (instance.role === 'process') return 'process';
    if (instance.role === 'body') return 'multiInstanceBody';
    const e = this.graph.element(instance.elementId);
    if (e.kind === 'task') return e.taskType === 'none' ? 'task' : `${e.taskType}Task`;
    if (e.kind === 'gateway') return `${e.gatewayType}Gateway`;
    if (e.kind === 'subProcess') return e.triggeredByEvent ? 'eventSubProcess' : e.transaction ? 'transaction' : 'subProcess';
    return e.kind;
  }

  // ---- variables ----

  visible(key: string): JsonObject {
    return visibleVariables(this.state, key);
  }

  setLocal(scopeKey: string, name: string, value: Json): void {
    const scope = this.state.variables[scopeKey] ?? {};
    this.state.variables[scopeKey] = scope;
    const existing = ownValue(scope, name);
    if (existing) {
      if (JSON.stringify(existing.value) === JSON.stringify(value)) return;
      existing.value = value;
      this.record('variable', 'updated', existing.key, { scopeKey, value: { name, value } });
    } else {
      const key = this.nextKey();
      setOwn(scope, name, { key, value });
      this.record('variable', 'created', key, { scopeKey, value: { name, value } });
    }
    this.variablesChanged = true;
  }

  // Set each variable in the innermost scope (starting at `fromKey`) that already defines it, else in the root scope.
  propagate(fromKey: string, variables: JsonObject): void {
    for (const [name, value] of Object.entries(variables)) {
      let at: string | null = fromKey;
      let target = this.state.processInstanceKey;
      while (at !== null) {
        if (ownValue(this.state.variables[at], name) !== undefined) {
          target = at;
          break;
        }
        at = this.state.instances[at]?.parentKey ?? null;
      }
      this.setLocal(target, name, value);
    }
  }

  // `local` holds only the evaluating scope's own variables (for JUEL `getVariableLocal` and the like); `variables` is the
  // visible set, inner scopes shadowing outer ones.
  evaluate(program: IrProgram, variables: JsonObject, local?: JsonObject): Outcome<Json> {
    const result = this.feel.evaluate(program, { variables, now: this.env.now, ...(local ? { local } : {}) });
    return result.ok ? ok(result.value) : fail('EXTRACT_VALUE_ERROR', `failed to evaluate '${program.source}': ${result.message}`);
  }

  value(expression: IrExpression, variables: JsonObject, local?: JsonObject): Outcome<Json> {
    return typeof expression === 'string' ? ok(expression) : this.evaluate(expression, variables, local);
  }

  text(expression: IrExpression, variables: JsonObject, what: string, local?: JsonObject): Outcome<string> {
    const v = this.value(expression, variables, local);
    if (!v.ok) return v;
    if (typeof v.value === 'string') return ok(v.value);
    if (typeof v.value === 'number') return ok(String(v.value));
    return fail('EXTRACT_VALUE_ERROR', `${what} must be a string or number, got ${JSON.stringify(v.value)}`);
  }

  // Apply mapping entries over `context`; returns the variables to write to the target scope and (for `scope: 'local'`
  // outputs) to the evaluating scope's own variables (targets may be dotted paths). On inputs, `scope: 'local'` reads only
  // from the evaluating scope's local variables.
  mapEntries(
    entries: readonly IoParameter[],
    context: JsonObject,
    base: JsonObject,
    local: JsonObject = {},
    direction: 'inputs' | 'outputs' = 'inputs',
  ): Outcome<{ readonly target: Record<string, Json>; readonly local: Record<string, Json> }> {
    const target: Record<string, Json> = {};
    const localOut: Record<string, Json> = {};
    let ctx: Record<string, Json> = { ...context };
    let localCtx: Record<string, Json> = { ...local };
    for (const entry of entries) {
      const readLocal = direction === 'inputs' && entry.scope === 'local';
      const v = entry.source === undefined ? ok<Json>(null) : this.value(entry.source, readLocal ? localCtx : ctx, localCtx);
      if (!v.ok) return fail('IO_MAPPING_ERROR', v.message);
      const [head, ...path] = entry.target.split('.');
      if (!head) return fail('IO_MAPPING_ERROR', `invalid mapping target '${entry.target}'`);
      const writeLocal = direction === 'outputs' && entry.scope === 'local';
      const dest = writeLocal ? localOut : target;
      const destBase = writeLocal ? localCtx : base;
      let next: Json = v.value;
      if (path.length > 0) {
        const current = Object.hasOwn(dest, head) ? dest[head] : ownValue(destBase, head);
        next = setPath(isObject(current) ? current : {}, path, v.value);
      }
      setOwn(dest, head, next);
      ctx = { ...ctx, [head]: next };
      if (writeLocal) localCtx = { ...localCtx, [head]: next };
    }
    return ok({ target, local: localOut });
  }

  // ---- instances ----

  instance(key: string): ElementInstanceState | undefined {
    return this.state.instances[key];
  }

  childrenOf(key: string): ElementInstanceState[] {
    return sortedKeys(this.state.instances)
      .map((k) => this.state.instances[k] as ElementInstanceState)
      .filter((i) => i.parentKey === key);
  }

  // An element with loop characteristics enters as its loop body; the body's inner instances are plain elements.
  createInstance(elementId: string, parentKey: string | null, role?: ElementInstanceState['role']): ElementInstanceState {
    if (role === undefined) {
      const element = this.graph.element(elementId);
      const parent = parentKey === null ? undefined : this.instance(parentKey);
      const looped = 'loop' in element && element.loop !== undefined;
      role = looped && !(parent?.role === 'body' && parent.elementId === elementId) ? 'body' : 'element';
    }
    const key = role === 'process' ? this.state.processInstanceKey : this.nextKey();
    const instance: ElementInstanceState = { key, elementId, parentKey, role, status: 'active' };
    this.state.instances[key] = instance;
    this.recordElement('activated', instance);
    return instance;
  }

  removeInstance(instance: ElementInstanceState): void {
    delete this.state.instances[instance.key];
    if (instance.role !== 'process') delete this.state.variables[instance.key];
  }

  // ---- incidents ----

  raise(instance: ElementInstanceState, type: IncidentType, message: string, retry: RetryAction, jobKey?: string): void {
    const incidentKey = this.nextKey();
    const incident = {
      incidentKey,
      processInstanceKey: this.state.processInstanceKey,
      elementInstanceKey: instance.key,
      elementId: instance.elementId,
      errorType: type,
      errorMessage: message,
      ...(jobKey !== undefined ? { jobKey } : {}),
    };
    this.state.incidents[incidentKey] = { ...incident, retry };
    instance.status = 'waiting';
    this.record('incident', 'created', incidentKey, { elementId: instance.elementId, elementInstanceKey: instance.key, value: incident });
    this.commands.push({ type: 'raiseIncident', incident });
  }

  resolveIncidentsOf(instance: ElementInstanceState): void {
    for (const key of sortedKeys(this.state.incidents)) {
      const incident = this.state.incidents[key];
      if (incident?.elementInstanceKey !== instance.key) continue;
      delete this.state.incidents[key];
      this.record('incident', 'resolved', key, { elementId: incident.elementId, elementInstanceKey: instance.key });
    }
  }

  // ---- process start, end and cancel ----

  startProcess(
    variables: Json,
    startEvent: string | undefined,
    block: { start: string; end: string },
    processInstanceKey?: string,
    startInstructions?: readonly { readonly elementId: string }[],
  ): void {
    if (this.state.status !== 'new') return;
    const s = this.state;
    s.irSha256 = this.ir.sha256;
    s.bpmnProcessId = this.ir.bpmnProcessId;
    s.processInstanceKey = processInstanceKey ?? block.start;
    s.keys = { next: processInstanceKey === undefined ? (BigInt(block.start) + 1n).toString() : block.start, end: block.end, requested: false };
    s.status = 'active';
    this.record('processInstance', 'activated', s.processInstanceKey, { value: { bpmnProcessId: s.bpmnProcessId, irSha256: s.irSha256 } });
    const root = this.createInstance(this.ir.bpmnProcessId, null, 'process');
    if (isObject(variables)) for (const [name, value] of Object.entries(variables)) this.setLocal(root.key, name, value);
    if (!this.initScope(root, this.graph.rootScope)) return;
    if (startInstructions?.length) this.onModify({ activate: startInstructions.map((i) => ({ elementId: i.elementId })) });
    else if (startEvent !== undefined) this.enter(startEvent, root.key);
    else this.startScope(root, this.graph.rootScope);
  }

  onSuspend(): void {
    if (this.state.suspended) return;
    this.state.suspended = true;
    this.record('processInstance', 'suspended', this.state.processInstanceKey);
  }

  onResume(): void {
    if (!this.state.suspended) return;
    delete this.state.suspended;
    this.record('processInstance', 'resumed', this.state.processInstanceKey);
  }

  // Start a scope at its none start event; a scope without one starts every flow node that has no incoming sequence flow
  // (BPMN 2.0.2 13.3.4).
  startScope(scope: ElementInstanceState, scopeId: string): void {
    const startId = this.noneStart(scopeId);
    if (startId !== undefined) {
      this.enter(startId, scope.key);
      return;
    }
    const entries = this.graph.elementsIn(scopeId).filter((e) => {
      if (this.graph.incoming(e.id).length > 0) return false;
      if (e.kind === 'startEvent' || e.kind === 'boundaryEvent') return false;
      if (e.kind === 'intermediateCatch' && e.event.type === 'link') return false;
      if (e.kind === 'subProcess' && e.triggeredByEvent) return false;
      if ('isForCompensation' in e && e.isForCompensation) return false;
      return true;
    });
    if (entries.length === 0) {
      this.raise(scope, 'UNSUPPORTED_ELEMENT', `scope '${scopeId}' has neither a none start event nor a flow node without incoming flows`, { kind: 'none' });
      return;
    }
    for (const e of entries) this.enter(e.id, scope.key);
  }

  noneStart(scopeId: string): string | undefined {
    return this.graph.elementsIn(scopeId).find((e) => e.kind === 'startEvent' && e.event.type === 'none')?.id;
  }

  // Initialize a freshly activated scope instance: data objects, then event subprocess start triggers. Returns false when
  // an incident was raised.
  initScope(scope: ElementInstanceState, scopeId: string): boolean {
    // A data object is a variable of its scope, created empty unless the scope already holds a value for it.
    for (const data of this.ir.dataObjects) {
      if (data.scope === scopeId && ownValue(this.state.variables[scope.key], data.variable) === undefined) this.setLocal(scope.key, data.variable, data.isCollection ? [] : null);
    }
    return this.armScopeTriggers(scope, scopeId);
  }

  // Event subprocess start events (scopes unit).
  armScopeTriggers(_scope: ElementInstanceState, _scopeId: string): boolean {
    return true;
  }

  completeProcess(root: ElementInstanceState): void {
    this.closeTriggersOf(root.key);
    root.status = 'completing';
    this.recordElement('completed', root);
    this.removeInstance(root);
    this.state.status = 'completed';
    this.record('processInstance', 'completed', this.state.processInstanceKey);
    this.commands.push({ type: 'complete', variables: this.visible(root.key) });
  }

  cancelProcess(): void {
    const root = this.instance(this.state.processInstanceKey);
    if (root) this.terminate(root);
    this.state.status = 'terminated';
    this.record('processInstance', 'terminated', this.state.processInstanceKey);
    this.commands.push({ type: 'terminate' });
  }

  // ---- entering elements and joins ----

  isJoin(element: IrElement): boolean {
    return element.kind === 'gateway' && element.gatewayType !== 'exclusive' && element.gatewayType !== 'eventBased' && this.graph.incoming(element.id).length > 1;
  }

  enter(elementId: string, scopeKey: string, flowId?: string): void {
    const element = this.graph.element(elementId);
    const scope = this.instance(scopeKey);
    if (!scope) return;
    if (flowId !== undefined && this.isJoin(element)) {
      scope.joins ??= {};
      const arrivals = scope.joins[elementId] ?? {};
      scope.joins[elementId] = arrivals;
      arrivals[flowId] = (arrivals[flowId] ?? 0) + 1;
      this.tryJoin(scope, element);
      return;
    }
    this.activate(this.createInstance(elementId, scopeKey));
  }

  arrivals(scope: ElementInstanceState, gatewayId: string): Record<string, number> {
    return scope.joins?.[gatewayId] ?? {};
  }

  consume(scope: ElementInstanceState, gatewayId: string, flowIds: readonly string[]): void {
    const arrivals = this.arrivals(scope, gatewayId);
    for (const id of flowIds) {
      const left = (arrivals[id] ?? 0) - 1;
      if (left > 0) arrivals[id] = left;
      else delete arrivals[id];
    }
    if (scope.joins && Object.keys(arrivals).length === 0) delete scope.joins[gatewayId];
    if (scope.joins && Object.keys(scope.joins).length === 0) delete scope.joins;
  }

  // Positions of every token in a scope other than those waiting at `exceptGateway`.
  tokenPositions(scope: ElementInstanceState, exceptGateway: string): string[] {
    const positions = this.childrenOf(scope.key).map((i) => i.elementId);
    for (const [gateway, flows] of Object.entries(scope.joins ?? {})) {
      if (gateway !== exceptGateway && Object.values(flows).some((n) => n > 0)) positions.push(gateway);
    }
    return positions;
  }

  // Must `gateway` wait for a token at `positions` (BPMN 2.0.2 chapter 13, inclusive and complex gateway)? It waits for a
  // token that can reach a flow which has not delivered, unless that token can also reach one that has. Without the
  // exception a join in a loop waits for a token of a parallel branch that itself waits for the join. Paths through the
  // gateway do not count.
  mustWait(gatewayId: string, incoming: readonly IrFlow[], delivered: (flow: IrFlow) => boolean, positions: readonly string[]): boolean {
    const missing = incoming.filter((f) => !delivered(f));
    if (missing.length === 0) return false;
    const reaches = (p: string) => (f: IrFlow) => this.graph.canReach(p, f.source, gatewayId);
    return positions.some((p) => p !== gatewayId && missing.some(reaches(p)) && !incoming.filter(delivered).some(reaches(p)));
  }

  tryJoin(scope: ElementInstanceState, gateway: IrElement): boolean {
    if (gateway.kind !== 'gateway') return false;
    const incoming = this.graph.incoming(gateway.id);
    const arrivals = this.arrivals(scope, gateway.id);
    const arrived = incoming.filter((f) => (arrivals[f.id] ?? 0) > 0).map((f) => f.id);
    if (arrived.length === 0) return false;
    if (gateway.gatewayType === 'parallel') {
      if (arrived.length < incoming.length) return false;
      this.consume(scope, gateway.id, arrived);
      this.activate(this.createInstance(gateway.id, scope.key));
      return true;
    }
    const positions = this.tokenPositions(scope, gateway.id);
    if (gateway.gatewayType === 'inclusive') {
      if (this.mustWait(gateway.id, incoming, (f) => (arrivals[f.id] ?? 0) > 0, positions)) return false;
      this.consume(scope, gateway.id, arrived);
      this.activate(this.createInstance(gateway.id, scope.key));
      return true;
    }
    if (gateway.gatewayType === 'complex') return this.tryComplex(scope, gateway, incoming, arrived, positions);
    return false;
  }

  // Complex gateway (BPMN 2.0.2 13.4.5). Waiting for start, it fires when its activation condition holds; the condition
  // reads each incoming flow id as that flow's token count (`activationCount`) and `waitingForStart` (true). Firing consumes
  // one token per flow that has one and remembers those flows. It then waits for reset: when every other incoming flow
  // holds a token or can no longer receive one, it fires again (`waitingForStart` false), consuming those tokens, and is
  // back to waiting for start. Outgoing conditions see `waitingForStart` too. Without an activation condition it waits for
  // every incoming flow that can still receive a token, like an inclusive join.
  tryComplex(scope: ElementInstanceState, gateway: Extract<IrElement, { kind: 'gateway' }>, incoming: readonly IrFlow[], arrived: string[], positions: string[]): boolean {
    const arrivals = this.arrivals(scope, gateway.id);
    const wave = scope.complexReset?.[gateway.id];
    if (wave) {
      const pending = incoming.filter((f) => !wave.includes(f.id));
      if (this.mustWait(gateway.id, incoming, (f) => wave.includes(f.id) || (arrivals[f.id] ?? 0) > 0, positions)) return false;
      delete scope.complexReset?.[gateway.id];
      if (scope.complexReset && Object.keys(scope.complexReset).length === 0) delete scope.complexReset;
      const resetFlows = pending.filter((f) => (arrivals[f.id] ?? 0) > 0).map((f) => f.id);
      if (resetFlows.length === 0) return true;
      this.consume(scope, gateway.id, resetFlows);
      const instance = this.createInstance(gateway.id, scope.key);
      instance.attrs = { waitingForStart: false };
      this.activate(instance);
      return true;
    }
    let fire: boolean;
    if (gateway.activation) {
      const counts: Record<string, Json> = { activationCount: Object.values(arrivals).reduce((a, n) => a + n, 0), waitingForStart: true };
      for (const f of incoming) counts[f.id] = arrivals[f.id] ?? 0;
      const v = this.evaluate(gateway.activation, { ...this.visible(scope.key), ...counts }, this.localValues(scope.key));
      fire = v.ok && v.value === true;
    } else {
      fire = !this.mustWait(gateway.id, incoming, (f) => (arrivals[f.id] ?? 0) > 0, positions);
    }
    if (!fire) return false;
    this.consume(scope, gateway.id, arrived);
    if (arrived.length < incoming.length) {
      scope.complexReset ??= {};
      scope.complexReset[gateway.id] = [...arrived];
    }
    const instance = this.createInstance(gateway.id, scope.key);
    instance.attrs = { waitingForStart: true };
    this.activate(instance);
    return true;
  }

  // ---- activation ----

  activate(instance: ElementInstanceState): void {
    const element = this.graph.element(instance.elementId);
    const inputs = 'io' in element && element.io ? element.io.inputs : [];
    if (inputs.length > 0) {
      const mapped = this.mapEntries(inputs, this.visible(instance.key), this.visible(instance.key), this.localValues(instance.key), 'inputs');
      if (!mapped.ok) {
        this.raise(instance, mapped.type, mapped.message, { kind: 'activate', key: instance.key });
        return;
      }
      for (const [name, value] of Object.entries(mapped.value.target)) this.setLocal(instance.key, name, value);
    }
    this.behave(instance, element);
  }

  behave(instance: ElementInstanceState, element: IrElement): void {
    switch (element.kind) {
      case 'startEvent':
      case 'boundaryEvent':
        this.completeSoon(instance);
        return;
      case 'endEvent':
        this.endEvent(instance, element);
        return;
      case 'intermediateThrow':
        this.throwEvent(instance, element);
        return;
      case 'intermediateCatch':
        this.catchEvent(instance, element);
        return;
      case 'gateway':
        this.gateway(instance, element);
        return;
      case 'task':
        this.task(instance, element);
        return;
      case 'subProcess':
        this.subProcess(instance, element);
        return;
      case 'callActivity':
        this.callActivity(instance, element);
        return;
    }
  }

  completeSoon(instance: ElementInstanceState, result?: JsonObject, leaveOnly = false): void {
    instance.status = 'completing';
    this.queue.push({ op: 'complete', key: instance.key, ...(result ? { result } : {}), ...(leaveOnly ? { leaveOnly } : {}) });
  }

  endEvent(instance: ElementInstanceState, element: EventElement): void {
    const def = element.event;
    if (def.type === 'terminate') {
      // A terminate end event first ends every other token of its scope, then completes.
      const scope = instance.parentKey === null ? undefined : this.instance(instance.parentKey);
      if (scope) {
        for (const sibling of this.childrenOf(scope.key).reverse()) if (sibling.key !== instance.key) this.terminate(sibling);
        delete scope.joins;
        delete scope.complexReset;
      }
    }
    if (def.type === 'none' || def.type === 'terminate') {
      this.completeSoon(instance);
      return;
    }
    this.throwEvent(instance, element);
    return;
  }

  throwEvent(instance: ElementInstanceState, element: EventElement): void {
    const def = element.event;
    if (element.binding) {
      this.scheduleJob(instance, element.binding);
      return;
    }
    switch (def.type) {
      case 'none':
      case 'link':
        this.completeSoon(instance);
        return;
      case 'signal': {
        // An empty signal throw throws nothing and completes (ADR 0001 coordinator default 2026-12-01).
        if (def.signal === undefined) {
          this.completeSoon(instance);
          return;
        }
        const signal = this.ir.signals.find((s) => s.id === def.signal);
        const name = signal
          ? this.text(signal.name, this.visible(instance.key), 'signal name', this.localValues(instance.key))
          : fail('EXTRACT_VALUE_ERROR', `unknown signal '${def.signal}'`);
        if (!name.ok) {
          this.raise(instance, name.type, name.message, { kind: 'activate', key: instance.key });
          return;
        }
        this.commands.push({ type: 'throwSignal', payload: { name: name.value, elementId: instance.elementId, variables: this.localValues(instance.key) } });
        this.completeSoon(instance);
        return;
      }
      case 'message':
        // An empty message throw publishes nothing and completes (ADR 0001 coordinator default 2026-12-01).
        if (def.message === undefined) {
          this.completeSoon(instance);
          return;
        }
        this.publish(instance, def.message);
        return;
      default:
        this.throwScopeEvent(instance, element, def);
        return;
    }
  }

  // Publish a message (send task, message throw or end event without a job binding) and complete.
  publish(instance: ElementInstanceState, messageId: string): void {
    const resolved = this.messageOf(messageId, instance.key);
    if (!resolved.ok) {
      this.raise(instance, resolved.type, resolved.message, { kind: 'activate', key: instance.key });
      return;
    }
    const { name, correlationKey } = resolved.value;
    this.commands.push({
      type: 'publishMessage',
      payload: { name, ...(correlationKey !== undefined ? { correlationKey } : {}), elementId: instance.elementId, variables: this.localValues(instance.key) },
    });
    this.completeSoon(instance);
  }

  // Error, escalation, compensation and cancel throws (scopes unit).
  throwScopeEvent(instance: ElementInstanceState, _element: IrElement, def: IrEventDefinition): void {
    this.raise(instance, 'UNSUPPORTED_ELEMENT', `${def.type} events are not supported yet`, { kind: 'activate', key: instance.key });
  }

  localValues(key: string): JsonObject {
    const out: Record<string, Json> = {};
    for (const [name, v] of Object.entries(this.state.variables[key] ?? {})) setOwn(out, name, v.value);
    return out;
  }

  messageOf(messageId: string, scopeKey: string): Outcome<{ name: string; correlationKey?: string }> {
    const message = this.ir.messages.find((m) => m.id === messageId);
    if (!message) return fail('EXTRACT_VALUE_ERROR', `unknown message '${messageId}'`);
    const vars = this.visible(scopeKey);
    const local = this.localValues(scopeKey);
    const name = this.text(message.name, vars, 'message name', local);
    if (!name.ok) return name;
    if (!message.correlationKey) return ok({ name: name.value });
    const key = this.text(message.correlationKey, vars, 'correlation key', local);
    if (!key.ok) return key;
    return ok({ name: name.value, correlationKey: key.value });
  }

  catchEvent(instance: ElementInstanceState, element: EventElement): void {
    if (element.event.type === 'link' || element.event.type === 'none') {
      this.completeSoon(instance);
      return;
    }
    const armed = this.armEvent(instance, element.id, element.event, true, instance.key);
    if (!armed.ok) {
      this.raise(instance, armed.type, armed.message, { kind: 'activate', key: instance.key });
      return;
    }
    if (armed.value === 'fired') return;
    instance.status = 'waiting';
    instance.wait = { kind: 'event' };
  }

  // Arm the trigger(s) of an event definition, owned by `owner`, firing `elementId`. A conditional whose condition
  // already holds fires immediately when `fireNow` is set.
  armEvent(owner: ElementInstanceState, elementId: string, def: IrEventDefinition, interrupting: boolean, conditionScope: string, fireNow = true): Outcome<'armed' | 'fired'> {
    switch (def.type) {
      case 'timer': {
        // An empty timer never fires (ADR 0001 coordinator default 2026-12-01): the event waits with no trigger.
        if (def.timer.kind === undefined || def.timer.value === undefined) return ok('armed');
        const v = this.value(def.timer.value, this.visible(conditionScope), this.localValues(conditionScope));
        if (!v.ok) return v;
        const scheduled = scheduleTimer(def.timer.kind, v.value, this.env.now, def.timer.syntax);
        if (!scheduled.ok) return fail('EXTRACT_VALUE_ERROR', scheduled.message);
        const id = this.nextKey();
        const trigger: TriggerState = {
          id,
          kind: 'timer',
          ownerKey: owner.key,
          elementId,
          interrupting,
          at: scheduled.schedule.at,
          ...(scheduled.schedule.cycle ? { cycle: scheduled.schedule.cycle } : {}),
        };
        this.state.triggers[id] = trigger;
        this.record('timer', 'created', id, { elementId, elementInstanceKey: owner.key, value: { dueDate: trigger.at ?? null } });
        this.commands.push({ type: 'startTimer', timerId: id, at: scheduled.schedule.at });
        return ok('armed');
      }
      case 'message': {
        // A catch that names no message (an interchange model) subscribes to nothing and never fires, like an empty timer.
        if (def.message === undefined) return ok('armed');
        const resolved = this.messageOf(def.message, conditionScope);
        if (!resolved.ok) return resolved;
        this.openSubscription(owner, elementId, 'message', resolved.value.name, resolved.value.correlationKey, interrupting);
        return ok('armed');
      }
      case 'signal': {
        // A catch that names no signal (an interchange model) subscribes to nothing and never fires, like an empty timer.
        if (def.signal === undefined) return ok('armed');
        const signal = this.ir.signals.find((s) => s.id === def.signal);
        if (!signal) return fail('EXTRACT_VALUE_ERROR', `unknown signal '${def.signal}'`);
        const name = this.text(signal.name, this.visible(conditionScope), 'signal name', this.localValues(conditionScope));
        if (!name.ok) return name;
        this.openSubscription(owner, elementId, 'signal', name.value, undefined, interrupting);
        return ok('armed');
      }
      case 'conditional': {
        // An empty condition never becomes true, so the event never triggers.
        if (def.condition === undefined) return ok('armed');
        const v = this.evaluate(def.condition, this.visible(conditionScope), this.localValues(conditionScope));
        if (!v.ok) return fail('CONDITION_ERROR', v.message);
        if (v.value === true && fireNow) {
          const id = this.nextKey();
          this.fire({ id, kind: 'conditional', ownerKey: owner.key, elementId, interrupting }, {});
          return ok('fired');
        }
        const id = this.nextKey();
        this.state.triggers[id] = { id, kind: 'conditional', ownerKey: owner.key, elementId, interrupting, last: v.value === true };
        return ok('armed');
      }
      case 'multiple': {
        for (const inner of def.definitions) {
          const armed = this.armEvent(owner, elementId, inner, interrupting, conditionScope, fireNow);
          if (!armed.ok || armed.value === 'fired') return armed;
        }
        return ok('armed');
      }
      default:
        return fail('UNSUPPORTED_ELEMENT', `a ${def.type} event cannot be caught by an intermediate catch event`);
    }
  }

  openSubscription(owner: ElementInstanceState, elementId: string, kind: 'message' | 'signal', name: string, correlationKey: string | undefined, interrupting: boolean): void {
    const id = this.nextKey();
    const subscription: Subscription = {
      id,
      kind,
      name,
      ...(correlationKey !== undefined ? { correlationKey } : {}),
      processInstanceKey: this.state.processInstanceKey,
      elementInstanceKey: owner.key,
      elementId,
      interrupting,
    };
    this.state.triggers[id] = { id, kind, ownerKey: owner.key, elementId, interrupting, subscription };
    this.record(kind === 'message' ? 'messageSubscription' : 'signalSubscription', 'created', id, {
      elementId,
      elementInstanceKey: owner.key,
      value: subscription as unknown as Json,
    });
    this.commands.push({ type: 'openSubscription', subscription });
  }

  closeTrigger(trigger: TriggerState): void {
    delete this.state.triggers[trigger.id];
    if (trigger.kind === 'timer') {
      this.record('timer', 'canceled', trigger.id, { elementId: trigger.elementId, elementInstanceKey: trigger.ownerKey });
      this.commands.push({ type: 'cancelTimer', timerId: trigger.id });
    } else if (trigger.subscription) {
      this.record(trigger.kind === 'message' ? 'messageSubscription' : 'signalSubscription', 'deleted', trigger.id, {
        elementId: trigger.elementId,
        elementInstanceKey: trigger.ownerKey,
      });
      this.commands.push({ type: 'closeSubscription', subscription: trigger.subscription });
    }
  }

  closeTriggersOf(ownerKey: string, keep?: (trigger: TriggerState) => boolean): void {
    for (const id of sortedKeys(this.state.triggers)) {
      const trigger = this.state.triggers[id];
      if (trigger?.ownerKey === ownerKey && !keep?.(trigger)) this.closeTrigger(trigger);
    }
  }

  // ---- trigger firing ----

  onTimer(timerId: string): void {
    const trigger = this.state.triggers[timerId];
    if (trigger?.kind !== 'timer') return;
    this.record('timer', 'triggered', trigger.id, { elementId: trigger.elementId, elementInstanceKey: trigger.ownerKey });
    this.fire(trigger, {});
  }

  onMessage(subscriptionId: string, variables: Json): void {
    const trigger = this.state.triggers[subscriptionId];
    if (trigger?.kind !== 'message') return;
    this.record('messageSubscription', 'correlated', trigger.id, { elementId: trigger.elementId, elementInstanceKey: trigger.ownerKey });
    this.fire(trigger, isObject(variables) ? variables : {});
  }

  onSignal(name: string, variables: Json): void {
    const matching = sortedKeys(this.state.triggers)
      .map((id) => this.state.triggers[id] as TriggerState)
      .filter((t) => t.kind === 'signal' && t.subscription?.name === name);
    for (const trigger of matching) {
      if (!this.state.triggers[trigger.id]) continue;
      this.fire(trigger, isObject(variables) ? variables : {});
      this.drain();
    }
  }

  // A trigger fired: route it by what owns it.
  fire(trigger: TriggerState, payload: JsonObject): void {
    const owner = this.instance(trigger.ownerKey);
    if (!owner) {
      delete this.state.triggers[trigger.id];
      return;
    }
    const element = this.graph.element(trigger.elementId);
    // A repeating timer re-arms before anything else happens to its owner.
    const keepCycle = trigger.kind === 'timer' && trigger.cycle && !trigger.interrupting && element.kind !== 'intermediateCatch';
    if (keepCycle && trigger.at && trigger.cycle) {
      const next = nextCycle(trigger.at, trigger.cycle);
      delete this.state.triggers[trigger.id];
      if (next) {
        const id = this.nextKey();
        this.state.triggers[id] = { ...trigger, id, at: next.at, ...(next.cycle ? { cycle: next.cycle } : {}) };
        this.record('timer', 'created', id, { elementId: trigger.elementId, elementInstanceKey: owner.key, value: { dueDate: next.at } });
        this.commands.push({ type: 'startTimer', timerId: id, at: next.at });
      }
    } else if (this.state.triggers[trigger.id] && !this.keepsTrigger(trigger, element)) {
      delete this.state.triggers[trigger.id];
      if (trigger.subscription) {
        this.record(trigger.kind === 'message' ? 'messageSubscription' : 'signalSubscription', 'deleted', trigger.id, {
          elementId: trigger.elementId,
          elementInstanceKey: trigger.ownerKey,
        });
        this.commands.push({ type: 'closeSubscription', subscription: trigger.subscription });
      }
    }
    if (owner.elementId === trigger.elementId && owner.role === 'element' && element.kind === 'intermediateCatch') {
      if (element.event.type === 'multiple' && element.event.parallel) {
        const fired = (owner.attrs?.fired as string[] | undefined) ?? [];
        owner.attrs = { ...(owner.attrs ?? {}), fired: [...fired, trigger.id] };
        if (Object.values(this.state.triggers).some((t) => t.ownerKey === owner.key)) return;
      }
      this.closeTriggersOf(owner.key);
      owner.wait = undefined;
      this.completeSoon(owner, payload);
      return;
    }
    if (owner.role === 'element' && owner.wait?.kind === 'event' && element.kind === 'task' && owner.elementId === trigger.elementId) {
      // receive task
      this.closeTriggersOf(owner.key);
      owner.wait = undefined;
      this.completeSoon(owner, payload);
      return;
    }
    const ownerElement = owner.role === 'element' ? this.graph.element(owner.elementId) : undefined;
    if (ownerElement?.kind === 'gateway' && ownerElement.gatewayType === 'eventBased') {
      this.fireEventGateway(owner, trigger, payload);
      return;
    }
    this.fireScoped(owner, trigger, element, payload);
  }

  // A non-interrupting boundary or event subprocess start keeps its message, signal or conditional trigger (scopes unit).
  keepsTrigger(_trigger: TriggerState, _element: IrElement): boolean {
    return false;
  }

  // Boundary events and event subprocess starts (scopes unit).
  fireScoped(_owner: ElementInstanceState, _trigger: TriggerState, _element: IrElement, _payload: JsonObject): void {}

  // A sequence flow was taken: one record per traversal (Camunda sequence flows and history). Key: a fresh 64-bit key;
  // elementId: the flow id; elementInstanceKey: the source element instance; scopeKey: the flow scope instance.
  recordFlow(flow: IrFlow, source: ElementInstanceState, scopeKey: string): void {
    this.record('sequenceFlow', 'taken', this.nextKey(), {
      elementId: flow.id,
      elementInstanceKey: source.key,
      scopeKey,
      value: { sourceElementId: flow.source, targetElementId: flow.target, takenAt: this.env.now },
    });
  }

  fireEventGateway(gateway: ElementInstanceState, trigger: TriggerState, payload: JsonObject): void {
    const scopeKey = gateway.parentKey;
    if (scopeKey === null) return;
    this.closeTriggersOf(gateway.key);
    gateway.wait = undefined;
    gateway.status = 'completing';
    this.recordElement('completed', gateway);
    this.removeInstance(gateway);
    const taken = this.graph.outgoing(gateway.elementId).find((f) => f.target === trigger.elementId);
    if (taken) this.recordFlow(taken, gateway, scopeKey);
    const target = this.createInstance(trigger.elementId, scopeKey);
    this.completeSoon(target, payload);
  }

  // ---- gateways ----

  gateway(instance: ElementInstanceState, element: Extract<IrElement, { kind: 'gateway' }>): void {
    if (element.gatewayType !== 'eventBased') {
      this.completeSoon(instance);
      return;
    }
    for (const flow of this.graph.outgoing(element.id)) {
      const target = this.graph.element(flow.target);
      let def: IrEventDefinition | undefined;
      if (target.kind === 'intermediateCatch') def = target.event;
      else if (target.kind === 'task' && target.taskType === 'receive' && target.message) def = { type: 'message', message: target.message };
      if (!def) continue;
      const armed = this.armEvent(instance, target.id, def, true, instance.key, false);
      if (!armed.ok) {
        this.closeTriggersOf(instance.key);
        this.raise(instance, armed.type, armed.message, { kind: 'activate', key: instance.key });
        return;
      }
    }
    instance.status = 'waiting';
    instance.wait = { kind: 'event' };
    // A conditional target whose condition already holds wins at once.
    for (const id of sortedKeys(this.state.triggers)) {
      const t = this.state.triggers[id];
      if (t?.ownerKey === instance.key && t.kind === 'conditional' && t.last === true) {
        this.fire(t, {});
        return;
      }
    }
  }

  // Outgoing flows a completing element takes. Gateways choose by type; other elements take every unconditional flow and
  // every flow whose condition holds, and their default flow only when no conditional flow holds.
  selectOutgoing(instance: ElementInstanceState): Outcome<IrFlow[]> {
    const element = this.graph.element(instance.elementId);
    const flows = this.graph.outgoing(element.id);
    if (flows.length === 0) return ok([]);
    if (element.kind === 'gateway' && element.gatewayType === 'parallel') return ok([...flows]);
    if (element.kind === 'gateway' && element.gatewayType === 'eventBased') return ok([]);
    const base = this.visible(instance.parentKey ?? instance.key);
    const local = this.localValues(instance.parentKey ?? instance.key);
    const waitingForStart = instance.attrs?.waitingForStart;
    const vars = typeof waitingForStart === 'boolean' ? { ...base, waitingForStart } : base;
    const chosen: IrFlow[] = [];
    let defaultFlow: IrFlow | undefined;
    const exclusive = element.kind === 'gateway' && element.gatewayType === 'exclusive';
    let anyConditional = false;
    for (const flow of flows) {
      if (flow.isDefault || (element.kind === 'gateway' && element.default === flow.id)) {
        defaultFlow = flow;
        continue;
      }
      if (!flow.condition) {
        chosen.push(flow);
        if (exclusive) break;
        continue;
      }
      anyConditional = true;
      const v = this.evaluate(flow.condition, vars, local);
      if (!v.ok) return fail('CONDITION_ERROR', v.message);
      if (v.value === true) {
        chosen.push(flow);
        if (exclusive) break;
      } else if (v.value !== false && v.value !== null) {
        return fail('CONDITION_ERROR', `condition '${flow.condition.source}' of flow '${flow.id}' did not evaluate to a boolean: ${JSON.stringify(v.value)}`);
      }
    }
    if (element.kind === 'gateway') {
      if (chosen.length === 0 && defaultFlow) chosen.push(defaultFlow);
      // A complex gateway firing on reset may take no flow.
      if (chosen.length === 0 && waitingForStart === false) return ok(chosen);
      if (chosen.length === 0) return fail('CONDITION_ERROR', `no outgoing sequence flow of gateway '${element.id}' could be taken`);
      return ok(chosen);
    }
    if (defaultFlow && anyConditional && !chosen.some((f) => f.condition)) chosen.push(defaultFlow);
    else if (defaultFlow && !anyConditional) chosen.push(defaultFlow);
    return ok(chosen);
  }

  // ---- tasks ----

  task(instance: ElementInstanceState, element: Extract<IrElement, { kind: 'task' }>): void {
    const binding = element.binding;
    if (element.taskType === 'receive') {
      const armed = this.armEvent(instance, element.id, { type: 'message', ...(element.message === undefined ? {} : { message: element.message }) }, true, instance.key);
      if (!armed.ok) {
        this.raise(instance, armed.type, armed.message, { kind: 'activate', key: instance.key });
        return;
      }
      instance.status = 'waiting';
      instance.wait = { kind: 'event' };
      return;
    }
    if (!binding) {
      if (element.taskType === 'none' || element.taskType === 'manual') {
        this.completeSoon(instance);
        return;
      }
      if (element.taskType === 'send' && element.message) {
        this.publish(instance, element.message);
        return;
      }
      if (element.taskType === 'user') {
        this.createUserTask(instance, { kind: 'userTask', headers: {} });
        return;
      }
      // Plain BPMN service, send, script and business rule tasks without a binding run as jobs typed by their element id.
      this.scheduleJob(instance, { kind: 'job', mode: 'job', type: element.id, retries: 3, headers: {} });
      return;
    }
    if (binding.kind === 'job') {
      this.scheduleJob(instance, binding);
      return;
    }
    if (binding.kind === 'feelScript') {
      const v = this.evaluate(binding.expression, this.visible(instance.key), this.localValues(instance.key));
      if (!v.ok) {
        this.raise(instance, v.type, v.message, { kind: 'activate', key: instance.key });
        return;
      }
      this.completeSoon(instance, { [binding.resultVariable]: v.value });
      return;
    }
    if (binding.kind === 'decision') {
      const vars = this.visible(instance.key);
      const local = this.localValues(instance.key);
      const decisionId = this.text(binding.decisionId, vars, 'decision id', local);
      if (!decisionId.ok) {
        this.raise(instance, 'CALLED_DECISION_ERROR', decisionId.message, { kind: 'activate', key: instance.key });
        return;
      }
      const requestId = this.nextKey();
      this.state.decisions[requestId] = instance.key;
      instance.status = 'waiting';
      instance.wait = { kind: 'decision', requestId };
      this.commands.push({
        type: 'evaluateDecision',
        request: {
          requestId,
          processInstanceKey: this.state.processInstanceKey,
          elementInstanceKey: instance.key,
          elementId: element.id,
          decisionId: decisionId.value,
          binding: binding.binding,
          variables: vars,
        },
      });
      return;
    }
    if (binding.kind === 'userTask') this.createUserTask(instance, binding);
  }

  createUserTask(instance: ElementInstanceState, binding: UserTaskBinding): void {
    const elementId = instance.elementId;
    const vars = this.visible(instance.key);
    const local = this.localValues(instance.key);
    const fields: Record<string, Json> = {};
    for (const name of ['assignee', 'candidateUsers', 'candidateGroups', 'dueDate', 'followUpDate', 'priority'] as const) {
      const expr = binding[name];
      if (expr === undefined) continue;
      const v = this.value(expr, vars, local);
      if (!v.ok) {
        this.raise(instance, v.type, v.message, { kind: 'activate', key: instance.key });
        return;
      }
      fields[name] = v.value;
    }
    let form: UserTaskRequest['form'];
    if (binding.form) {
      const v = this.text(binding.form.value, vars, 'form reference', local);
      if (!v.ok) {
        this.raise(instance, v.type, v.message, { kind: 'activate', key: instance.key });
        return;
      }
      form = { kind: binding.form.kind, value: v.value, ...(binding.form.binding ? { binding: binding.form.binding } : {}) };
    }
    const userTaskKey = this.nextKey();
    this.state.userTasks[userTaskKey] = instance.key;
    instance.status = 'waiting';
    instance.wait = { kind: 'userTask', userTaskKey };
    if (fields.assignee !== undefined) instance.attrs = { ...instance.attrs, assignee: fields.assignee };
    const task = {
      userTaskKey,
      processInstanceKey: this.state.processInstanceKey,
      elementInstanceKey: instance.key,
      elementId,
      ...fields,
      ...(form ? { form } : {}),
      headers: binding.headers,
      variables: vars,
    };
    this.record('userTask', 'created', userTaskKey, { elementId, elementInstanceKey: instance.key, value: task as unknown as Json });
    this.commands.push({ type: 'createUserTask', task });
  }

  scheduleJob(instance: ElementInstanceState, binding: JobBinding, retryCount?: number, jobKey?: string): void {
    const vars = this.visible(instance.key);
    const local = this.localValues(instance.key);
    const type = this.text(binding.type, vars, 'job type', local);
    if (!type.ok) {
      this.raise(instance, type.type, type.message, { kind: 'activate', key: instance.key });
      return;
    }
    let retries = retryCount ?? 0;
    if (retryCount === undefined) {
      const r = typeof binding.retries === 'number' ? ok<Json>(binding.retries) : this.evaluate(binding.retries, vars, local);
      if (!r.ok) {
        this.raise(instance, r.type, r.message, { kind: 'activate', key: instance.key });
        return;
      }
      if (typeof r.value !== 'number' || !Number.isInteger(r.value) || r.value < 0) {
        this.raise(instance, 'EXTRACT_VALUE_ERROR', `job retries must be a non-negative integer, got ${JSON.stringify(r.value)}`, { kind: 'activate', key: instance.key });
        return;
      }
      retries = r.value;
    }
    const key = jobKey ?? this.nextKey();
    this.state.jobs[key] = instance.key;
    instance.status = 'waiting';
    instance.wait = { kind: 'job', jobKey: key };
    const job = {
      jobKey: key,
      processInstanceKey: this.state.processInstanceKey,
      elementInstanceKey: instance.key,
      elementId: instance.elementId,
      bpmnProcessId: this.state.bpmnProcessId,
      type: type.value,
      mode: binding.mode,
      retries,
      headers: binding.headers,
      ...(binding.taskQueue !== undefined ? { taskQueue: binding.taskQueue } : {}),
      variables: vars,
    };
    this.record('job', jobKey ? 'retried' : 'created', key, { elementId: instance.elementId, elementInstanceKey: instance.key, value: { type: job.type, retries } });
    this.commands.push({ type: 'scheduleJob', job });
  }

  jobBinding(instance: ElementInstanceState): JobBinding | undefined {
    const element = this.graph.element(instance.elementId);
    const binding = element.kind === 'task' || 'event' in element ? element.binding : undefined;
    return binding && typeof binding === 'object' && binding.kind === 'job' ? binding : undefined;
  }

  // payload: { variables?: object }
  onJobCompleted(jobKey: string, payload: Json): void {
    const instance = this.takeWaiter(this.state.jobs, jobKey);
    if (!instance) return;
    this.record('job', 'completed', jobKey, { elementId: instance.elementId, elementInstanceKey: instance.key });
    const variables = isObject(payload) && isObject(payload.variables) ? payload.variables : {};
    this.completeSoon(instance, variables);
  }

  // payload: { retries: number, errorMessage?: string, retryBackoffMs?: number }
  onJobFailed(jobKey: string, payload: Json): void {
    const key = this.state.jobs[jobKey];
    const instance = key === undefined ? undefined : this.instance(key);
    if (!instance) return;
    const retries = isObject(payload) && typeof payload.retries === 'number' ? payload.retries : 0;
    const message = isObject(payload) && typeof payload.errorMessage === 'string' ? payload.errorMessage : 'job failed';
    this.record('job', 'failed', jobKey, { elementId: instance.elementId, elementInstanceKey: instance.key, value: { retries, errorMessage: message } });
    const binding = this.jobBinding(instance);
    if (retries > 0 && binding) {
      this.scheduleJob(instance, binding, retries, jobKey);
      return;
    }
    this.raise(instance, 'JOB_NO_RETRIES', message, { kind: 'job', key: instance.key, retries: 0 }, jobKey);
  }

  // payload: { errorCode: string, errorMessage?: string, variables?: object }
  onJobError(jobKey: string, payload: Json): void {
    const instance = this.takeWaiter(this.state.jobs, jobKey);
    if (!instance) return;
    const code = isObject(payload) && typeof payload.errorCode === 'string' ? payload.errorCode : '';
    const message = isObject(payload) && typeof payload.errorMessage === 'string' ? payload.errorMessage : '';
    const variables = isObject(payload) && isObject(payload.variables) ? payload.variables : {};
    this.record('job', 'errorThrown', jobKey, { elementId: instance.elementId, elementInstanceKey: instance.key, value: { errorCode: code, errorMessage: message } });
    this.throwError(instance, code, message, variables);
  }

  // Throw a BPMN error from `source` (scopes unit adds catching); uncaught, it raises an incident.
  throwError(source: ElementInstanceState, code: string, message: string, _variables: JsonObject): void {
    this.raise(source, 'UNHANDLED_ERROR_EVENT', `unhandled BPMN error '${code}'${message ? `: ${message}` : ''}`, { kind: 'activate', key: source.key });
  }

  takeWaiter(index: Record<string, string>, key: string): ElementInstanceState | undefined {
    const instanceKey = index[key];
    if (instanceKey === undefined) return undefined;
    delete index[key];
    const instance = this.instance(instanceKey);
    if (instance) instance.wait = undefined;
    return instance;
  }

  // result: { value: Json } | { error: string }
  onDecision(requestId: string, result: Json): void {
    const instance = this.takeWaiter(this.state.decisions, requestId);
    if (!instance) return;
    const element = this.graph.element(instance.elementId);
    const binding = element.kind === 'task' && element.binding && 'kind' in element.binding && element.binding.kind === 'decision' ? element.binding : undefined;
    if (!binding) return;
    if (isObject(result) && typeof result.error === 'string') {
      this.raise(instance, 'DECISION_EVALUATION_ERROR', result.error, { kind: 'activate', key: instance.key });
      return;
    }
    const value = isObject(result) && 'value' in result ? (result.value as Json) : result;
    this.completeSoon(instance, { [binding.resultVariable]: value });
  }

  onUserTaskCompleted(userTaskKey: string, variables: Json): void {
    const instance = this.takeWaiter(this.state.userTasks, userTaskKey);
    if (!instance) return;
    this.record('userTask', 'completed', userTaskKey, { elementId: instance.elementId, elementInstanceKey: instance.key });
    this.completeSoon(instance, isObject(variables) ? variables : {});
  }

  onAssignUserTask(userTaskKey: string, assignee: string, allowOverride: boolean): void {
    const instanceKey = this.state.userTasks[userTaskKey];
    const instance = instanceKey ? this.instance(instanceKey) : undefined;
    if (!instance) return;
    if (!allowOverride && instance.attrs?.assignee !== undefined && instance.attrs.assignee !== null) return;
    instance.attrs = { ...instance.attrs, assignee };
    this.record('userTask', 'assigned', userTaskKey, { elementId: instance.elementId, elementInstanceKey: instance.key, value: { assignee } });
  }

  onUnassignUserTask(userTaskKey: string): void {
    const instanceKey = this.state.userTasks[userTaskKey];
    const instance = instanceKey ? this.instance(instanceKey) : undefined;
    if (!instance) return;
    instance.attrs = { ...instance.attrs, assignee: null };
    this.record('userTask', 'unassigned', userTaskKey, { elementId: instance.elementId, elementInstanceKey: instance.key });
  }

  onUpdateUserTask(userTaskKey: string, changeset: Readonly<Record<string, Json>>): void {
    const instanceKey = this.state.userTasks[userTaskKey];
    const instance = instanceKey ? this.instance(instanceKey) : undefined;
    if (!instance) return;
    this.record('userTask', 'updated', userTaskKey, { elementId: instance.elementId, elementInstanceKey: instance.key, value: changeset });
  }

  // Embedded, event and transaction subprocesses (scopes unit).
  subProcess(instance: ElementInstanceState, element: IrElement): void {
    this.raise(instance, 'UNSUPPORTED_ELEMENT', `subprocess '${element.id}' is not supported yet`, { kind: 'activate', key: instance.key });
  }

  // Call activities (scopes unit).
  callActivity(instance: ElementInstanceState, element: IrElement): void {
    this.raise(instance, 'UNSUPPORTED_ELEMENT', `call activity '${element.id}' is not supported yet`, { kind: 'activate', key: instance.key });
  }

  onChildCompleted(childKey: string, payload: Json): void {
    const instance = this.takeWaiter(this.state.children, childKey);
    if (!instance) return;
    this.completeSoon(instance, isObject(payload) && isObject(payload.variables) ? payload.variables : {});
  }

  // payload: { errorCode?: string, errorMessage?: string, variables?: object }; an error code propagates as a BPMN error.
  onChildFailed(childKey: string, payload: Json): void {
    const instance = this.takeWaiter(this.state.children, childKey);
    if (!instance) return;
    const code = isObject(payload) && typeof payload.errorCode === 'string' ? payload.errorCode : undefined;
    const message = isObject(payload) && typeof payload.errorMessage === 'string' ? payload.errorMessage : 'child process instance failed';
    if (code !== undefined) {
      this.throwError(instance, code, message, isObject(payload) && isObject(payload.variables) ? payload.variables : {});
      return;
    }
    this.raise(instance, 'CHILD_FAILED', message, { kind: 'none' });
  }

  onSetVariables(scopeKey: string, variables: Json, local: boolean): void {
    if (!this.instance(scopeKey) || !isObject(variables)) return;
    if (local) for (const [name, value] of Object.entries(variables)) this.setLocal(scopeKey, name, value);
    else this.propagate(scopeKey, variables);
  }

  onResolveIncident(incidentKey: string): void {
    const incident = this.state.incidents[incidentKey];
    if (!incident) return;
    delete this.state.incidents[incidentKey];
    this.record('incident', 'resolved', incidentKey, { elementId: incident.elementId, elementInstanceKey: incident.elementInstanceKey });
    const retry = incident.retry;
    if (retry.kind === 'none') return;
    const instance = this.instance(retry.key);
    if (!instance) return;
    instance.status = 'active';
    if (retry.kind === 'activate') {
      this.activate(instance);
      return;
    }
    if (retry.kind === 'complete') {
      this.completeSoon(instance, retry.result);
      return;
    }
    if (retry.kind === 'leave') {
      this.completeSoon(instance, undefined, true);
      return;
    }
    if (retry.kind === 'job') {
      const binding = this.jobBinding(instance);
      const jobKey = incident.jobKey;
      if (jobKey !== undefined) delete this.state.jobs[jobKey];
      if (binding) {
        this.scheduleJob(instance, binding, Math.max(1, retry.retries), jobKey);
        return;
      }
      this.activate(instance);
      return;
    }
  }

  // ---- modification and migration (plan unit U17, `changes.ts`) ----

  onModify(_plan: import('./types.js').ModificationPlan): void {}

  onMigrate(_plan: import('./types.js').MigrationPlan, _target: BpmnIr): void {}

  // ---- completion ----

  settle(): void {
    for (;;) {
      this.drain();
      if (this.state.status !== 'active') return;
      if (this.recheckJoins()) continue;
      if (this.variablesChanged) {
        this.variablesChanged = false;
        if (this.recheckConditions()) continue;
      }
      return;
    }
  }

  tick(): void {
    this.iterations += 1;
    if (this.iterations > MAX_ITERATIONS) throw new EngineFault('RUNAWAY', `more than ${MAX_ITERATIONS} engine operations in one step`);
  }

  drain(): void {
    while (this.queue.length > 0) {
      this.tick();
      const work = this.queue.shift() as Work;
      if (work.op === 'complete') this.complete(work.key, work.result, work.leaveOnly === true);
      else this.scopeCheck(work.key);
    }
  }

  recheckJoins(): boolean {
    let fired = false;
    for (const key of sortedKeys(this.state.instances)) {
      const scope = this.state.instances[key];
      if (!scope) continue;
      const gateways = new Set([...Object.keys(scope.joins ?? {}), ...Object.keys(scope.complexReset ?? {})]);
      for (const id of gateways) {
        const gateway = this.graph.element(id);
        if (gateway.kind !== 'gateway' || gateway.gatewayType === 'parallel') continue;
        this.tick();
        if (this.tryJoin(scope, gateway)) fired = true;
      }
    }
    if (fired) this.drain();
    return fired;
  }

  recheckConditions(): boolean {
    let fired = false;
    for (const id of sortedKeys(this.state.triggers)) {
      const trigger = this.state.triggers[id];
      if (trigger?.kind !== 'conditional') continue;
      const owner = this.instance(trigger.ownerKey);
      if (!owner) continue;
      const def = this.conditionalDefinition(trigger.elementId);
      if (!def?.condition) continue;
      const scopeKey = this.conditionScope(owner, trigger);
      const v = this.evaluate(def.condition, this.visible(scopeKey), this.localValues(scopeKey));
      const now = v.ok && v.value === true;
      const before = trigger.last === true;
      trigger.last = now;
      if (now && !before) {
        this.tick();
        this.fire(trigger, {});
        fired = true;
      }
    }
    if (fired) this.drain();
    return fired;
  }

  conditionScope(owner: ElementInstanceState, _trigger: TriggerState): string {
    return owner.key;
  }

  conditionalDefinition(elementId: string): Extract<IrEventDefinition, { type: 'conditional' }> | undefined {
    const element = this.graph.element(elementId);
    const def = 'event' in element ? element.event : undefined;
    if (def?.type === 'conditional') return def;
    if (def?.type === 'multiple') return def.definitions.find((d) => d.type === 'conditional') as Extract<IrEventDefinition, { type: 'conditional' }> | undefined;
    return undefined;
  }

  // Finish an element instance: output mappings (or propagation of its result), then its outgoing flows. `leaveOnly`
  // retries only the flow selection after an incident there.
  complete(key: string, result?: JsonObject, leaveOnly = false): void {
    const instance = this.instance(key);
    if (!instance || instance.status === 'terminating') return;
    if (instance.role === 'process') {
      this.completeProcess(instance);
      return;
    }
    if (!leaveOnly) {
      if (!this.beforeComplete(instance, result)) return;
      const element = this.graph.element(instance.elementId);
      const outputs = 'io' in element && element.io ? element.io.outputs : 'propagate' in element ? element.propagate.outputs : [];
      const scopeKey = instance.parentKey ?? this.state.processInstanceKey;
      if (outputs.length > 0) {
        const context = { ...this.visible(key), ...(result ?? {}) };
        const mapped = this.mapEntries(outputs, context, this.visible(scopeKey), this.localValues(key), 'outputs');
        if (!mapped.ok) {
          this.raise(instance, mapped.type, mapped.message, { kind: 'complete', key, ...(result ? { result } : {}) });
          return;
        }
        for (const [name, value] of Object.entries(mapped.value.local)) this.setLocal(key, name, value);
        this.propagate(scopeKey, mapped.value.target);
      } else if (result) {
        this.propagate(key, result);
      }
    }
    const flows = this.selectOutgoing(instance);
    if (!flows.ok) {
      this.raise(instance, flows.type, flows.message, { kind: 'leave', key });
      return;
    }
    this.leave(instance, flows.value);
  }

  // Hook for loop bodies and scopes (scopes unit). Returns false when completion is deferred.
  beforeComplete(_instance: ElementInstanceState, _result?: JsonObject): boolean {
    return true;
  }

  leave(instance: ElementInstanceState, flows: readonly IrFlow[]): void {
    this.closeTriggersOf(instance.key);
    this.resolveIncidentsOf(instance);
    this.recordElement('completed', instance);
    this.removeInstance(instance);
    this.afterComplete(instance);
    const scopeKey = instance.parentKey;
    if (scopeKey === null) return;
    const element = this.graph.element(instance.elementId);
    if (element.kind === 'endEvent' && element.event.type === 'terminate') {
      // After a terminate end event its scope completes (Camunda 8, the default) or, under `terminateEndEvent: 'terminate'`,
      // is abnormally terminated (BPMN 2.0.2 clause 13.5.6).
      const scope = this.instance(scopeKey);
      if (scope) {
        if (this.state.options.terminateEndEvent === 'terminate') {
          if (scope.role === 'process') {
            this.cancelProcess();
            return;
          }
          const parentKey = scope.parentKey;
          this.terminate(scope);
          if (parentKey !== null) this.queue.push({ op: 'scopeCheck', key: parentKey });
          return;
        }
      }
    }
    if (element.kind === 'intermediateThrow' && element.event.type === 'link') {
      const target = element.event.target ?? this.graph.linkTarget(element.scope, element.event.name);
      if (target) this.enter(target, scopeKey);
    }
    for (const flow of flows) {
      this.recordFlow(flow, instance, scopeKey);
      this.enter(flow.target, scopeKey, flow.id);
    }
    this.queue.push({ op: 'scopeCheck', key: scopeKey });
  }

  // Hook after an element completes (compensation log, loop bookkeeping; scopes unit).
  afterComplete(_instance: ElementInstanceState): void {}

  // Ad hoc subprocess activation (scopes unit).
  onActivateElements(_elementInstanceKey: string, _elements: readonly string[], _variables: JsonObject, _cancelRemainingInstances = false): void {}

  scopeCheck(key: string): void {
    const scope = this.instance(key);
    if (!scope || scope.status === 'terminating' || scope.status === 'completing') return;
    if (scope.role === 'element') {
      const element = this.graph.element(scope.elementId);
      if (element.kind !== 'subProcess') return;
    }
    if (scope.role === 'body') {
      this.bodyCheck(scope);
      return;
    }
    if (this.childrenOf(key).length > 0) return;
    if (scope.joins && Object.values(scope.joins).some((flows) => Object.values(flows).some((n) => n > 0))) return;
    if (!this.scopeMayComplete(scope)) return;
    if (scope.role === 'process') {
      this.completeProcess(scope);
      return;
    }
    this.completeSoon(scope);
  }

  scopeMayComplete(_scope: ElementInstanceState): boolean {
    return true;
  }

  bodyCheck(_body: ElementInstanceState): void {}

  // ---- termination ----

  terminate(instance: ElementInstanceState): void {
    instance.status = 'terminating';
    for (const child of this.childrenOf(instance.key).reverse()) this.terminate(child);
    const wait = instance.wait;
    if (wait?.kind === 'job') {
      delete this.state.jobs[wait.jobKey];
      this.record('job', 'canceled', wait.jobKey, { elementId: instance.elementId, elementInstanceKey: instance.key });
      this.commands.push({ type: 'cancelJob', jobKey: wait.jobKey });
    } else if (wait?.kind === 'userTask') {
      delete this.state.userTasks[wait.userTaskKey];
      this.record('userTask', 'canceled', wait.userTaskKey, { elementId: instance.elementId, elementInstanceKey: instance.key });
      this.commands.push({
        type: 'cancelUserTask',
        task: { userTaskKey: wait.userTaskKey, processInstanceKey: this.state.processInstanceKey, elementInstanceKey: instance.key, elementId: instance.elementId },
      });
    } else if (wait?.kind === 'child') {
      delete this.state.children[wait.childKey];
      this.commands.push({
        type: 'cancelChild',
        child: {
          childKey: wait.childKey,
          processInstanceKey: this.state.processInstanceKey,
          elementInstanceKey: instance.key,
          elementId: instance.elementId,
          ...(wait.bpmnProcessId !== undefined ? { bpmnProcessId: wait.bpmnProcessId } : {}),
        },
      });
    } else if (wait?.kind === 'decision') {
      delete this.state.decisions[wait.requestId];
    }
    instance.wait = undefined;
    this.closeTriggersOf(instance.key);
    this.resolveIncidentsOf(instance);
    delete instance.joins;
    delete instance.complexReset;
    this.recordElement('terminated', instance);
    this.onTerminated(instance);
    this.removeInstance(instance);
  }

  onTerminated(_instance: ElementInstanceState): void {}
}

function setPath(base: JsonObject, path: readonly string[], value: Json): Json {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const current = ownValue(base, head);
  return { ...base, [head]: rest.length === 0 ? value : setPath(isObject(current) ? current : {}, rest, value) };
}

export { compareKeys };
