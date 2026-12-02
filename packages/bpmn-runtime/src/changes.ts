// Instance modification and migration (plan unit U17), with Camunda 8 semantics. The adapter refuses a plan whose
// `modificationProblems` or `migrationProblems` list is not empty (the whole plan, never a part of it); the reducer applies
// only a plan with no problems and ignores any other, so a refused plan leaves the state untouched.
//
// Modification: activations (and the activations of moves) first, then terminations, then the activated elements run.
// Creating the new instances before terminating keeps a scope alive when an activation replaces its last instance; a
// scope (or the process instance) left with nothing running after the terminations is terminated with it.
//
// Migration: element instances, triggers, jobs, user tasks, incidents and joining gateway tokens keep their keys and
// values and take the mapped element ids; nothing is re-run (no job or input mapping is re-created). Catch events of
// the source left unmapped close their triggers; catch events of the target with no mapped source open new ones.
import type { Graph } from './graph.js';
import { graphOf } from './graph.js';
import type { BpmnIr, IrElement, IrEvent, IrEventDefinition, IrSubProcess } from './ir.js';
import { armable, Engine, isActivity } from './scopes.js';
import { sortedKeys } from './state.js';
import type { AncestorScope, ElementInstanceState, EngineState, MigrationPlan, ModificationPlan, TerminateInstruction, TriggerState, VariableInstruction } from './types.js';

// ---- shared lookups ----

// The owners of an element's flow scopes, innermost first (subprocesses and multi-instance activities); empty at the
// process level.
function scopeOwners(graph: Graph, elementId: string): string[] {
  const owners: string[] = [];
  let scopeId = graph.element(elementId).scope;
  while (scopeId !== graph.rootScope) {
    const owner = graph.scope(scopeId).owner;
    if (owner === undefined) break;
    owners.push(owner);
    scopeId = graph.element(owner).scope;
  }
  return owners;
}

const isLooped = (e: IrElement): boolean => 'loop' in e && e.loop !== undefined;

const live = (state: EngineState): ElementInstanceState[] =>
  sortedKeys(state.instances)
    .map((k) => state.instances[k] as ElementInstanceState)
    .filter((i) => i.status !== 'terminating');

// The live instances that hold the elements of a subprocess scope (role 'element'; a multi-instance subprocess's inner
// instances, never its body).
const scopeInstancesOf = (state: EngineState, ownerId: string): ElementInstanceState[] => live(state).filter((i) => i.elementId === ownerId && i.role === 'element');

// Top-level instances of an element: its loop body for a looped element, never the body's inner instances.
function topInstancesOf(state: EngineState, elementId: string): ElementInstanceState[] {
  return live(state).filter((i) => {
    if (i.elementId !== elementId || i.role === 'process') return false;
    const parent = i.parentKey === null ? undefined : state.instances[i.parentKey];
    return !(parent?.role === 'body' && parent.elementId === elementId);
  });
}

// ---- modification ----

// Where an element is activated: under an existing instance, after creating new instances of the listed flow scopes
// (outermost first) beneath it.
interface Placement {
  readonly under: string;
  readonly create: readonly string[];
}

interface Activation {
  readonly elementId: string;
  readonly placement: Placement;
  readonly variables: readonly VariableInstruction[];
}

interface ResolvedModification {
  readonly problems: string[];
  readonly activations: readonly Activation[];
  readonly terminations: readonly string[];
}

// Why an element cannot be activated by a modification (Camunda 8 refuses the same elements).
function unsupported(graph: Graph, elementId: string): string | undefined {
  if (!graph.has(elementId)) return `element '${elementId}' does not exist in the process definition`;
  const element = graph.element(elementId);
  if (element.kind === 'startEvent') return `start event '${elementId}' cannot be activated`;
  if (element.kind === 'boundaryEvent') return `boundary event '${elementId}' cannot be activated`;
  if (element.kind === 'intermediateCatch' || (element.kind === 'task' && element.taskType === 'receive')) {
    for (const flow of graph.incoming(elementId)) {
      const source = graph.element(flow.source);
      if (source.kind === 'gateway' && source.gatewayType === 'eventBased') return `event '${elementId}' belongs to an event-based gateway and cannot be activated`;
    }
  }
  return undefined;
}

// The nearest live flow scope instance of the element (innermost first); a flow scope with more than one live instance
// is ambiguous.
function placeFree(graph: Graph, state: EngineState, elementId: string): Placement | string {
  const owners = scopeOwners(graph, elementId);
  for (let i = 0; i < owners.length; i++) {
    const owner = owners[i] as string;
    const instances = scopeInstancesOf(state, owner);
    if (instances.length > 1) return `'${owner}' has ${instances.length} active instances; choose one with an ancestor element instance key to activate '${elementId}'`;
    const found = instances[0];
    if (found) return { under: found.key, create: owners.slice(0, i).reverse() };
  }
  return { under: state.processInstanceKey, create: [...owners].reverse() };
}

// Under a given ancestor (the process instance or an instance of one of the element's flow scopes); the flow scopes
// between the ancestor and the element are created anew.
function placeUnder(graph: Graph, state: EngineState, elementId: string, ancestorKey: string): Placement | string {
  const owners = scopeOwners(graph, elementId);
  if (ancestorKey === state.processInstanceKey) return { under: ancestorKey, create: [...owners].reverse() };
  const ancestor = state.instances[ancestorKey];
  if (!ancestor || ancestor.status === 'terminating') return `ancestor element instance '${ancestorKey}' is not active`;
  const index = ancestor.role === 'element' ? owners.indexOf(ancestor.elementId) : -1;
  if (index < 0) return `ancestor element instance '${ancestorKey}' is not a flow scope of '${elementId}'`;
  return { under: ancestorKey, create: owners.slice(0, index).reverse() };
}

function placeByAncestor(graph: Graph, state: EngineState, elementId: string, key: string | undefined): Placement | string {
  return key === undefined || key === '-1' ? placeFree(graph, state, elementId) : placeUnder(graph, state, elementId, key);
}

// Inferred: the nearest ancestor of the source that is the process instance or an instance of a flow scope of the target.
function placeInferred(graph: Graph, state: EngineState, source: ElementInstanceState, elementId: string): Placement | string {
  const owners = scopeOwners(graph, elementId);
  for (let key = source.parentKey; key !== null; ) {
    const at = state.instances[key];
    if (!at) break;
    if (at.role === 'process') return { under: at.key, create: [...owners].reverse() };
    const index = at.role === 'element' ? owners.indexOf(at.elementId) : -1;
    if (index >= 0) return { under: at.key, create: owners.slice(0, index).reverse() };
    key = at.parentKey;
  }
  return `no ancestor of '${source.key}' is a flow scope of '${elementId}'`;
}

// Source parent: the source's parent must be an instance of the target's direct flow scope.
function placeSourceParent(graph: Graph, state: EngineState, source: ElementInstanceState, elementId: string): Placement | string {
  const parent = source.parentKey === null ? undefined : state.instances[source.parentKey];
  const owner = scopeOwners(graph, elementId)[0];
  const fits = parent && (owner === undefined ? parent.role === 'process' : parent.elementId === owner && parent.role === 'element');
  if (!parent || !fits) return `the parent of '${source.key}' is not the flow scope of '${elementId}'`;
  return { under: parent.key, create: [] };
}

function variableProblems(graph: Graph, elementId: string, variables: readonly VariableInstruction[] | undefined): string[] {
  const problems: string[] = [];
  const scopes = new Set(['', elementId, ...scopeOwners(graph, elementId)]);
  for (const v of variables ?? []) {
    if (typeof v.variables !== 'object' || v.variables === null || Array.isArray(v.variables)) problems.push(`variables for '${elementId}' must be a JSON object`);
    if (!scopes.has(v.scopeId ?? '')) problems.push(`variable scope '${v.scopeId}' is neither '${elementId}' nor one of its flow scopes`);
  }
  return problems;
}

function createsLooped(graph: Graph, placement: Placement): string | undefined {
  return placement.create.find((owner) => isLooped(graph.element(owner)));
}

function terminationKeys(state: EngineState, instruction: TerminateInstruction): string[] | string {
  if ('elementInstanceKey' in instruction) {
    const instance = state.instances[instruction.elementInstanceKey];
    if (!instance || instance.status === 'terminating') return `element instance '${instruction.elementInstanceKey}' is not active`;
    if (instance.role === 'process') return `'${instruction.elementInstanceKey}' is the process instance; cancel it instead`;
    return [instance.key];
  }
  const found = topInstancesOf(state, instruction.elementId);
  if (found.length === 0) return `element '${instruction.elementId}' has no active instance`;
  return found.map((i) => i.key);
}

function resolveModification(ir: BpmnIr, state: EngineState, plan: ModificationPlan): ResolvedModification {
  const problems: string[] = [];
  const activations: Activation[] = [];
  const terminations: string[] = [];
  if (state.status !== 'active') return { problems: ['the process instance is not active'], activations, terminations };
  const graph = graphOf(ir);
  const place = (elementId: string, placement: Placement | string, variables: readonly VariableInstruction[] | undefined, multiInstanceRule: 'any' | 'created') => {
    if (multiInstanceRule === 'any') {
      const looped = scopeOwners(graph, elementId).find((owner) => isLooped(graph.element(owner)));
      if (looped !== undefined) {
        problems.push(`'${elementId}' is inside the multi-instance or loop activity '${looped}'; move an instance there instead`);
        return;
      }
    }
    if (typeof placement === 'string') {
      problems.push(placement);
      return;
    }
    if (multiInstanceRule === 'created') {
      const looped = createsLooped(graph, placement);
      if (looped !== undefined) {
        problems.push(`activating '${elementId}' would create an instance of the multi-instance or loop activity '${looped}'`);
        return;
      }
    }
    const bad = variableProblems(graph, elementId, variables);
    if (bad.length > 0) {
      problems.push(...bad);
      return;
    }
    activations.push({ elementId, placement, variables: variables ?? [] });
  };
  for (const a of plan.activate ?? []) {
    const why = unsupported(graph, a.elementId);
    if (why) {
      problems.push(why);
      continue;
    }
    place(a.elementId, placeByAncestor(graph, state, a.elementId, a.ancestorElementInstanceKey), a.variables, 'any');
  }
  for (const m of plan.move ?? []) {
    const why = unsupported(graph, m.targetElementId);
    if (why) {
      problems.push(why);
      continue;
    }
    const sources = terminationKeys(state, m.source);
    if (typeof sources === 'string') {
      problems.push(sources);
      continue;
    }
    for (const key of sources) {
      const source = state.instances[key] as ElementInstanceState;
      const ancestor: AncestorScope = m.ancestor ?? { kind: 'direct', ancestorElementInstanceKey: '-1' };
      const placement =
        ancestor.kind === 'direct'
          ? placeByAncestor(graph, state, m.targetElementId, ancestor.ancestorElementInstanceKey)
          : ancestor.kind === 'inferred'
            ? placeInferred(graph, state, source, m.targetElementId)
            : placeSourceParent(graph, state, source, m.targetElementId);
      place(m.targetElementId, placement, m.variables, 'created');
      terminations.push(key);
    }
  }
  for (const t of plan.terminate ?? []) {
    const keys = terminationKeys(state, t);
    if (typeof keys === 'string') problems.push(keys);
    else terminations.push(...keys);
  }
  return { problems: [...new Set(problems)], activations, terminations };
}

/** Why a modification plan cannot apply to this state (empty when it can). The adapter refuses the whole plan otherwise. */
export function modificationProblems(ir: BpmnIr, state: EngineState, plan: ModificationPlan): string[] {
  return resolveModification(ir, state, plan).problems;
}

// ---- migration ----

function eventSignature(def: IrEventDefinition): string {
  return def.type === 'multiple'
    ? `multiple(${def.definitions
        .map((d) => d.type)
        .sort()
        .join(',')})`
    : def.type;
}

function loopSignature(e: IrElement): string {
  if (!('loop' in e) || e.loop === undefined) return '';
  if (e.loop.kind === 'standard') return ' with a standard loop';
  return e.loop.sequential ? ' with a sequential multi-instance' : ' with a parallel multi-instance';
}

// The element type a mapping must keep (Camunda 8 refuses a type change, including a different multi-instance kind).
function elementSignature(e: IrElement): string {
  switch (e.kind) {
    case 'task':
      return `${e.taskType} task${loopSignature(e)}`;
    case 'gateway':
      return `${e.gatewayType} gateway`;
    case 'subProcess':
      return `${e.triggeredByEvent ? 'event subprocess' : e.transaction ? 'transaction' : e.adHoc ? 'ad hoc subprocess' : 'subprocess'}${loopSignature(e)}`;
    case 'callActivity':
      return `call activity${loopSignature(e)}`;
    default:
      return `${eventSignature(e.event)} ${e.kind}`;
  }
}

const isCatch = (e: IrElement): boolean =>
  e.kind === 'boundaryEvent' || e.kind === 'startEvent' || e.kind === 'intermediateCatch' || (e.kind === 'task' && e.taskType === 'receive');

// A user task worked by a job worker (Camunda 8 job worker implementation) rather than a native user task.
const isJobUserTask = (e: IrElement): boolean => e.kind === 'task' && e.taskType === 'user' && e.binding?.kind === 'job';
const isNativeUserTask = (e: IrElement): boolean => e.kind === 'task' && e.taskType === 'user' && e.binding?.kind !== 'job';

// The catch events an instance owns triggers for in a definition: the boundary events of an activity (on its body when
// looped), the event subprocess starts of a scope, and the events after an event-based gateway.
function catchesOf(
  graph: Graph,
  instance: ElementInstanceState,
  parent: ElementInstanceState | undefined,
): { readonly id: string; readonly def: IrEventDefinition; readonly interrupting: boolean; readonly fromGateway: boolean }[] {
  const out: { id: string; def: IrEventDefinition; interrupting: boolean; fromGateway: boolean }[] = [];
  if (!graph.has(instance.elementId) && instance.role !== 'process') return out;
  const element = instance.role === 'process' ? undefined : graph.element(instance.elementId);
  const armsBoundaries = element !== undefined && isActivity(element) && (instance.role === 'body' || (instance.role === 'element' && parent?.role !== 'body'));
  if (armsBoundaries) {
    for (const b of graph.boundaries(instance.elementId)) {
      if (b.kind === 'boundaryEvent' && armable(b.event)) out.push({ id: b.id, def: b.event, interrupting: b.interrupting !== false, fromGateway: false });
    }
  }
  const inner = instance.role === 'process' ? graph.rootScope : instance.role === 'element' && element?.kind === 'subProcess' && !element.adHoc ? element.inner : undefined;
  if (inner !== undefined) {
    for (const sub of graph.elementsIn(inner)) {
      if (sub.kind !== 'subProcess' || !sub.triggeredByEvent) continue;
      for (const start of graph.elementsIn(sub.inner)) {
        if (start.kind === 'startEvent' && armable(start.event) && start.event.type !== 'none')
          out.push({ id: start.id, def: start.event, interrupting: start.interrupting !== false, fromGateway: false });
      }
    }
  }
  if (element?.kind === 'gateway' && element.gatewayType === 'eventBased' && instance.status === 'waiting') {
    for (const flow of graph.outgoing(element.id)) {
      const t = graph.element(flow.target);
      if (t.kind === 'intermediateCatch') out.push({ id: t.id, def: t.event, interrupting: true, fromGateway: true });
      else if (t.kind === 'task' && t.taskType === 'receive' && t.message)
        out.push({ id: t.id, def: { type: 'message', message: t.message }, interrupting: true, fromGateway: true });
    }
  }
  return out;
}

// The element a trigger of `owner` must stay attached to in the target: the owner's own element for its own catch, else
// the boundary's activity, the event subprocess's enclosing scope owner or the event-based gateway.
function attachedOwner(graph: Graph, catchId: string): string | undefined {
  const e = graph.element(catchId);
  if (e.kind === 'boundaryEvent') return e.attachedTo;
  if (e.kind === 'startEvent') {
    const eventSub = graph.scope(e.scope).owner;
    if (eventSub === undefined) return undefined;
    const enclosing = graph.scope(graph.element(eventSub).scope);
    return enclosing.owner ?? graph.ir.bpmnProcessId;
  }
  const gateway = graph
    .incoming(catchId)
    .map((f) => graph.element(f.source))
    .find((s) => s.kind === 'gateway' && s.gatewayType === 'eventBased');
  return gateway?.id;
}

function staticMessageName(ir: BpmnIr, def: IrEventDefinition): string | undefined {
  if (def.type !== 'message' || def.message === undefined) return undefined;
  const name = ir.messages.find((m) => m.id === def.message)?.name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Why a migration plan cannot apply to this state of an instance of `source` (empty when it can). Camunda 8 rules: every
 * active element and every joining gateway holding tokens is mapped, once, to an element of the same type in the same
 * flow scope; catch events stay attached to their owner and are each the target of one mapping; a native user task does
 * not become a job worker user task; no compensation is running.
 */
export function migrationProblems(source: BpmnIr, state: EngineState, plan: MigrationPlan, target: BpmnIr): string[] {
  const problems: string[] = [];
  if (state.status !== 'active') return ['the process instance is not active'];
  if (target.sha256 !== plan.targetIrSha256) problems.push(`the target definition hash is not '${plan.targetIrSha256}'`);
  const from = graphOf(source);
  const to = graphOf(target);
  const mapping = new Map<string, string>();
  const catchTargets = new Set<string>();
  for (const m of plan.mappings) {
    if (mapping.has(m.sourceElementId)) problems.push(`source element '${m.sourceElementId}' is mapped more than once`);
    mapping.set(m.sourceElementId, m.targetElementId);
    if (!from.has(m.sourceElementId)) problems.push(`source element '${m.sourceElementId}' is not in the source definition`);
    if (!to.has(m.targetElementId)) problems.push(`target element '${m.targetElementId}' is not in the target definition`);
    if (!from.has(m.sourceElementId) || !to.has(m.targetElementId)) continue;
    const a = from.element(m.sourceElementId);
    const b = to.element(m.targetElementId);
    const sa = elementSignature(a);
    const sb = elementSignature(b);
    const userTaskChange = isJobUserTask(a) !== isJobUserTask(b);
    if (sa !== sb) problems.push(`'${a.id}' (${sa}) cannot be mapped to '${b.id}' (${sb})`);
    else if (userTaskChange && isNativeUserTask(a)) problems.push(`user task '${a.id}' cannot change from a native user task to a job worker user task`);
    if (isCatch(b)) {
      if (catchTargets.has(b.id)) problems.push(`catch event '${b.id}' is the target of more than one mapping`);
      catchTargets.add(b.id);
    }
  }
  const mapped = (id: string): string | undefined => {
    const t = mapping.get(id);
    return t !== undefined && to.has(t) && from.has(id) ? t : undefined;
  };
  const owner = (graph: Graph, id: string): string | undefined => scopeOwners(graph, id)[0];
  for (const instance of live(state)) {
    if (instance.role === 'process') continue;
    const t = mapped(instance.elementId);
    if (t === undefined) {
      if (!mapping.has(instance.elementId)) problems.push(`active element '${instance.elementId}' has no mapping`);
      continue;
    }
    const sourceOwner = owner(from, instance.elementId);
    const targetOwner = owner(to, t);
    if ((sourceOwner === undefined) !== (targetOwner === undefined) || (sourceOwner !== undefined && mapping.get(sourceOwner) !== targetOwner))
      problems.push(`'${instance.elementId}' cannot change its flow scope ('${sourceOwner ?? source.bpmnProcessId}' to '${targetOwner ?? target.bpmnProcessId}')`);
    const a = from.element(instance.elementId);
    const b = to.element(t);
    if (isJobUserTask(a) && isNativeUserTask(b) && Object.values(state.incidents).some((i) => i.elementInstanceKey === instance.key))
      problems.push(`resolve the incident on user task '${instance.elementId}' before it becomes a native user task`);
    if (instance.attrs?.compensating !== undefined || instance.attrs?.compensationQueue !== undefined) problems.push(`a compensation is running at '${instance.elementId}'`);
  }
  // Tokens waiting at joining gateways (and complex gateway waves).
  for (const scope of live(state)) {
    const waves: Record<string, readonly string[]> = {};
    for (const [gateway, flows] of Object.entries(scope.joins ?? {})) waves[gateway] = Object.keys(flows).filter((f) => (flows[f] ?? 0) > 0);
    for (const [gateway, flows] of Object.entries(scope.complexReset ?? {})) waves[gateway] = [...new Set([...(waves[gateway] ?? []), ...flows])];
    for (const [gateway, flows] of Object.entries(waves)) {
      if (flows.length === 0) continue;
      const t = mapped(gateway);
      if (t === undefined) {
        problems.push(`joining gateway '${gateway}' has waiting tokens and needs a mapping`);
        continue;
      }
      if (to.incoming(t).length < from.incoming(gateway).length) problems.push(`target gateway '${t}' has fewer incoming sequence flows than '${gateway}'`);
      for (const f of flows) {
        if (!to.ir.flows.some((x) => x.id === f && x.target === t)) problems.push(`sequence flow '${f}' taken to '${gateway}' does not lead to '${t}' in the target definition`);
      }
    }
  }
  // Triggers: a mapped catch event stays attached to its owner; an unmapped one closes and must not be re-created for the
  // same message name (Camunda 8 requires the mapping then).
  const closedNames = new Map<string, Set<string>>();
  const kept = new Set<string>();
  for (const id of sortedKeys(state.triggers)) {
    const trigger = state.triggers[id] as TriggerState;
    const ownerInstance = state.instances[trigger.ownerKey];
    if (!ownerInstance || trigger.elementId === ownerInstance.elementId) continue;
    const t = mapped(trigger.elementId);
    if (t === undefined) {
      if (trigger.subscription?.kind === 'message') {
        const names = closedNames.get(trigger.ownerKey) ?? new Set<string>();
        names.add(trigger.subscription.name);
        closedNames.set(trigger.ownerKey, names);
      }
      continue;
    }
    kept.add(`${trigger.ownerKey}\u0000${t}`);
    const ownerTarget = ownerInstance.role === 'process' ? target.bpmnProcessId : mapped(ownerInstance.elementId);
    if (ownerTarget !== undefined && attachedOwner(to, t) !== ownerTarget)
      problems.push(`catch event '${trigger.elementId}' cannot be detached from '${ownerInstance.elementId}' (target '${t}')`);
  }
  for (const [ownerKey, names] of closedNames) {
    const ownerInstance = state.instances[ownerKey] as ElementInstanceState;
    const ownerTarget = ownerInstance.role === 'process' ? target.bpmnProcessId : mapped(ownerInstance.elementId);
    if (ownerTarget === undefined) continue;
    const parent = ownerInstance.parentKey === null ? undefined : state.instances[ownerInstance.parentKey];
    for (const c of catchesOf(to, { ...ownerInstance, elementId: ownerTarget }, parent)) {
      const name = staticMessageName(target, c.def);
      if (name !== undefined && names.has(name) && !kept.has(`${ownerKey}\u0000${c.id}`))
        problems.push(`a subscription for message '${name}' would be closed and re-created at '${c.id}'; map the source catch event to it`);
    }
  }
  return [...new Set(problems)];
}

// ---- the reducer layer ----

export class ChangeEngine extends Engine {
  override onModify(plan: ModificationPlan): void {
    const resolved = resolveModification(this.ir, this.state, plan);
    if (resolved.problems.length > 0) return;
    // 1. Create every activated instance (and any new flow scope instance) with its variables.
    const pending: ElementInstanceState[] = [];
    for (const a of resolved.activations) {
      let under = a.placement.under;
      const scopes = new Map<string, string>();
      for (let key: string | null = under; key !== null; ) {
        const at = this.instance(key);
        if (!at) break;
        if (at.role === 'element' && !scopes.has(at.elementId)) scopes.set(at.elementId, at.key);
        key = at.parentKey;
      }
      for (const owner of a.placement.create) {
        const scope = this.createInstance(owner, under);
        scope.status = 'active';
        const inner = this.graph.innerScope(owner);
        if (inner !== undefined) this.initScope(scope, inner);
        this.armBoundaries(scope);
        scopes.set(owner, scope.key);
        under = scope.key;
      }
      const instance = this.createInstance(a.elementId, under);
      for (const v of a.variables) {
        const scopeId = v.scopeId ?? '';
        const key = scopeId === '' ? this.state.processInstanceKey : scopeId === a.elementId ? instance.key : scopes.get(scopeId);
        if (key === undefined) continue;
        for (const [name, value] of Object.entries(v.variables)) this.setLocal(key, name, value);
      }
      pending.push(instance);
    }
    // 2. Terminate; a scope left with nothing running ends terminated (the process instance too).
    const touched: string[] = [];
    for (const key of resolved.terminations) {
      const instance = this.instance(key);
      if (!instance) continue;
      if (instance.parentKey !== null) touched.push(instance.parentKey);
      this.terminate(instance);
    }
    for (const key of touched) this.terminateIfEmpty(key);
    // 3. Run the activated elements.
    for (const instance of pending) {
      if (this.state.status !== 'active' || !this.instance(instance.key)) continue;
      const element = this.graph.element(instance.elementId);
      if (instance.role === 'element' && element.kind === 'subProcess' && element.triggeredByEvent) this.startEventSubDirectly(instance, element);
      else this.activate(instance);
    }
  }

  terminateIfEmpty(start: string): void {
    for (let key: string | null = start; key !== null; ) {
      const scope = this.instance(key);
      if (!scope || scope.status === 'terminating' || this.childrenOf(key).length > 0) return;
      if (scope.joins && Object.values(scope.joins).some((flows) => Object.values(flows).some((n) => n > 0))) return;
      if (scope.role === 'process') {
        if (this.state.status === 'active') this.cancelProcess();
        return;
      }
      const up: string | null = scope.parentKey;
      this.terminate(scope);
      key = up;
    }
  }

  // An event subprocess activated by a modification starts at its start event without interrupting its scope.
  startEventSubDirectly(instance: ElementInstanceState, element: IrSubProcess): void {
    instance.status = 'active';
    if (!this.initScope(instance, element.inner)) return;
    const start = this.graph.elementsIn(element.inner).find((e) => e.kind === 'startEvent');
    if (start) this.completeSoon(this.createInstance(start.id, instance.key));
  }

  override onMigrate(plan: MigrationPlan, target: BpmnIr): void {
    if (migrationProblems(this.ir, this.state, plan, target).length > 0) return;
    const from = this.graph;
    const to = graphOf(target);
    const mapping = new Map(plan.mappings.map((m) => [m.sourceElementId, m.targetElementId]));
    const state = this.state;
    // Job worker user tasks that become native user tasks (decided on the source elements, before renaming).
    const toNative = live(state)
      .filter((i) => {
        const t = mapping.get(i.elementId);
        return i.role === 'element' && i.wait?.kind === 'job' && t !== undefined && isJobUserTask(from.element(i.elementId)) && isNativeUserTask(to.element(t));
      })
      .map((i) => i.key);
    // Triggers: mapped catch events keep their trigger (a timer keeps its due date); unmapped ones close.
    const moved: TriggerState[] = [];
    for (const id of sortedKeys(state.triggers)) {
      const trigger = state.triggers[id] as TriggerState;
      const t = mapping.get(trigger.elementId);
      if (t === undefined) {
        this.closeTrigger(trigger);
        continue;
      }
      const e = to.element(t);
      const interrupting = e.kind === 'boundaryEvent' || e.kind === 'startEvent' ? (e as IrEvent).interrupting !== false : trigger.interrupting;
      const next: TriggerState = {
        ...trigger,
        elementId: t,
        interrupting,
        ...(trigger.subscription ? { subscription: { ...trigger.subscription, elementId: t, interrupting } } : {}),
      };
      state.triggers[id] = next;
      moved.push(next);
    }
    // Element instances, joining gateway tokens, incidents and the compensation log.
    for (const instance of Object.values(state.instances)) {
      const t = instance.role === 'process' ? target.bpmnProcessId : mapping.get(instance.elementId);
      if (t !== undefined) (instance as { elementId: string }).elementId = t;
      if (instance.joins) instance.joins = Object.fromEntries(Object.entries(instance.joins).map(([g, flows]) => [mapping.get(g) ?? g, flows]));
      if (instance.complexReset) instance.complexReset = Object.fromEntries(Object.entries(instance.complexReset).map(([g, flows]) => [mapping.get(g) ?? g, flows]));
    }
    for (const incident of Object.values(state.incidents)) {
      const t = mapping.get(incident.elementId);
      if (t !== undefined) (incident as { elementId: string }).elementId = t;
    }
    state.compensation = state.compensation.flatMap((entry) => {
      const id = mapping.get(entry.elementId) ?? entry.elementId;
      if (!to.has(id)) return [];
      const e = to.element(id);
      const handler = 'compensation' in e ? e.compensation : undefined;
      return [{ ...entry, elementId: id, ...(entry.handler !== undefined && handler !== undefined ? { handler } : {}) }];
    });
    // Rebase the run on the target definition.
    this.ir = target;
    this.graph = to;
    state.irSha256 = target.sha256;
    state.bpmnProcessId = target.bpmnProcessId;
    this.record('processInstance', 'migrated', state.processInstanceKey, { value: { irSha256: target.sha256, bpmnProcessId: target.bpmnProcessId } });
    for (const instance of live(state)) {
      this.record('elementInstance', 'migrated', instance.key, {
        elementId: instance.elementId,
        ...(instance.parentKey !== null ? { scopeKey: instance.parentKey } : {}),
        value: { bpmnElementType: this.elementType(instance), role: instance.role },
      });
    }
    for (const trigger of moved) {
      const valueType = trigger.kind === 'timer' ? 'timer' : trigger.kind === 'message' ? 'messageSubscription' : trigger.kind === 'signal' ? 'signalSubscription' : undefined;
      if (valueType) this.record(valueType, 'migrated', trigger.id, { elementId: trigger.elementId, elementInstanceKey: trigger.ownerKey });
    }
    for (const jobKey of sortedKeys(state.jobs)) {
      const owner = this.instance(state.jobs[jobKey] as string);
      if (owner) this.record('job', 'migrated', jobKey, { elementId: owner.elementId, elementInstanceKey: owner.key });
    }
    for (const userTaskKey of sortedKeys(state.userTasks)) {
      const owner = this.instance(state.userTasks[userTaskKey] as string);
      if (owner) this.record('userTask', 'migrated', userTaskKey, { elementId: owner.elementId, elementInstanceKey: owner.key });
    }
    for (const incidentKey of sortedKeys(state.incidents)) {
      const incident = state.incidents[incidentKey];
      if (incident) this.record('incident', 'migrated', incidentKey, { elementId: incident.elementId, elementInstanceKey: incident.elementInstanceKey });
    }
    // A job worker user task mapped to a native user task: the job ends and the user task opens (Camunda 8).
    for (const key of toNative) {
      const instance = this.instance(key);
      const e = instance ? to.element(instance.elementId) : undefined;
      if (instance?.wait?.kind !== 'job' || e?.kind !== 'task') continue;
      const jobKey = instance.wait.jobKey;
      delete state.jobs[jobKey];
      this.record('job', 'canceled', jobKey, { elementId: instance.elementId, elementInstanceKey: instance.key });
      this.commands.push({ type: 'cancelJob', jobKey });
      instance.wait = undefined;
      this.createUserTask(instance, e.binding?.kind === 'userTask' ? e.binding : { kind: 'userTask', headers: {} });
    }
    // Catch events of the target that no mapped trigger covers open new triggers.
    for (const instance of live(state)) {
      const parent = instance.parentKey === null ? undefined : this.instance(instance.parentKey);
      for (const c of catchesOf(to, instance, parent)) {
        const covered = Object.values(state.triggers).some((t) => t.ownerKey === instance.key && t.elementId === c.id);
        if (covered) continue;
        const armed = this.armEvent(instance, c.id, c.def, c.interrupting, instance.key, false);
        if (!armed.ok) {
          this.raise(instance, armed.type, armed.message, { kind: 'none' });
          break;
        }
      }
    }
  }
}
