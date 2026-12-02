// Optional exporter from the bounded canonical workflow model (@moabualruz/rice-flow-model) to the compiled BPMN IR
// (`rice-flow.bpmn-ir/1`). Lives in rice-flow-bpmn so the bounded model, decision-engine and workflow-engine packages keep
// their exact bytes, identity strings and evaluator digests (plan unit U18, gate G8).
// Portable: imports only @moabualruz/rice-flow-model (allowed in riceFlow.portable) and sibling IR modules.

import {
  canonicalJson,
  type LiteralValue,
  sha256Hex,
  type TypedBinding,
  validateWorkflowModel,
  type WorkflowEdge,
  type WorkflowModel,
  type WorkflowNode,
} from '@moabualruz/rice-flow-model';
import type { FeelCompiler, FeelProgram, Json } from './feel-contract.js';
import { sealIr } from './hash.js';
import type { BpmnIr, IoParameter, IrDiagnostic, IrElement, IrError, IrEscalation, IrEvent, IrEventDefinition, IrExpression, IrFlow, IrMessage, IrScope, IrTimer } from './ir.js';
import { BPMN_IR_SCHEMA } from './ir.js';
import { validateIr } from './validate.js';

type DeadlinePolicy = Extract<WorkflowNode, { kind: 'timer' }>['deadline'];
type Predicate = Extract<WorkflowNode, { kind: 'repeat' }>['exitWhen'];
type ActionNode = Extract<WorkflowNode, { kind: 'action' }>;
type CompensationScopeNode = Extract<WorkflowNode, { kind: 'compensation-scope' }>;
type DecisionNode = Extract<WorkflowNode, { kind: 'decision' }>;
type ErrorScopeNode = Extract<WorkflowNode, { kind: 'error-scope' }>;
type EventWaitNode = Extract<WorkflowNode, { kind: 'event-wait' }>;
type ExclusiveChoiceNode = Extract<WorkflowNode, { kind: 'exclusive-choice' }>;
type RepeatNode = Extract<WorkflowNode, { kind: 'repeat' }>;
type SequenceNode = Extract<WorkflowNode, { kind: 'sequence' }>;
type SubflowNode = Extract<WorkflowNode, { kind: 'subflow' }>;

/** Stable diagnostic codes of the bounded-to-IR exporter. */
export const BOUNDED_EXPORT_CODES = {
  modelInvalid: 'bounded.model.invalid',
  resourceHash: 'bounded.resource-sha256',
  scopeIdConflict: 'bounded.scope-id-conflict',
  overlappingScope: 'bounded.overlapping-scope',
  crossScopeEntry: 'bounded.cross-scope-entry',
  duplicateCompensation: 'bounded.duplicate-compensation',
  expressionSyntax: 'bounded.expression.syntax',
  lossyRoute: 'bounded.lossy-route',
  irInvalid: 'bounded.ir.invalid',
} as const;

export interface ExportBoundedOptions {
  readonly feel: FeelCompiler;
  /** SHA-256 of the source bytes; defaults to the SHA-256 of the model's canonical JSON. */
  readonly resourceSha256?: string;
}

export interface BoundedExportResult {
  /** Present only when `diagnostics` holds no error; warnings may accompany it. */
  readonly ir?: BpmnIr;
  readonly diagnostics: readonly IrDiagnostic[];
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const FEEL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NORMAL_COMPLETION_EDGES = new Set<WorkflowEdge['kind']>(['next', 'result', 'default', 'branch', 'outcome', 'event', 'expiry']);
const OP_SYMBOLS: Readonly<Record<Predicate['op'], string>> = {
  eq: '=',
  ne: '!=',
  lt: '<',
  le: '<=',
  gt: '>',
  ge: '>=',
};

const byId = <T extends { id: string }>(rows: Iterable<T>): T[] => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const sortIds = (ids: Iterable<string>): string[] => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const diag = (code: string, severity: 'error' | 'warning', message: string, element?: string): IrDiagnostic =>
  element === undefined ? { code, severity, message } : { code, severity, message, element };

function literalToFeel(value: LiteralValue): string {
  switch (value.type) {
    case 'null':
      return 'null';
    case 'boolean':
      return value.value ? 'true' : 'false';
    case 'integer':
      return String(value.value);
    case 'string':
    case 'enum':
    case 'time-zone':
      return JSON.stringify(value.value);
    case 'local-date':
      return `date(${JSON.stringify(value.value)})`;
    case 'instant':
      return `date and time(${JSON.stringify(value.value)})`;
    case 'money-exact-decimal':
      return `{ currency: ${JSON.stringify(value.value.currency)}, minorUnits: ${value.value.minorUnits} }`;
  }
}

function predicateToFeel(predicate: Predicate): string {
  const b = predicate.binding;
  const op = OP_SYMBOLS[predicate.op];
  const v = predicate.value;
  if (v.type === 'null') return `${b} ${op} null`;
  if (v.type === 'money-exact-decimal') {
    const currency = JSON.stringify(v.value.currency);
    const minorUnits = v.value.minorUnits;
    if (predicate.op === 'eq') return `(${b} != null and ${b}.currency = ${currency} and ${b}.minorUnits = ${minorUnits})`;
    if (predicate.op === 'ne') return `(${b} = null or ${b}.currency != ${currency} or ${b}.minorUnits != ${minorUnits})`;
    return `(${b} != null and ${b}.currency = ${currency} and ${b}.minorUnits ${op} ${minorUnits})`;
  }
  if (v.type === 'instant') {
    const target = `date and time(${JSON.stringify(v.value)})`;
    return predicate.op === 'ne' ? `(${b} = null or date and time(${b}) != ${target})` : `(${b} != null and date and time(${b}) ${op} ${target})`;
  }
  if (v.type === 'local-date') {
    const target = `date(${JSON.stringify(v.value)})`;
    return predicate.op === 'ne' ? `(${b} = null or date(${b}) != ${target})` : `(${b} != null and date(${b}) ${op} ${target})`;
  }
  const literal = literalToFeel(v);
  if (predicate.op === 'eq' || predicate.op === 'ne') return `${b} ${op} ${literal}`;
  return `(${b} != null and ${b} ${op} ${literal})`;
}

/**
 * Exports a validated bounded canonical `WorkflowModel` to a sealed, validated `BpmnIr` (`rice-flow.bpmn-ir/1`).
 * Never mutates the input model. Returns error diagnostics when the model fails bounded validation or contains a
 * structural overlap that cannot map to nested BPMN scopes.
 */
export function exportBoundedModelToIr(model: unknown, options: ExportBoundedOptions): BoundedExportResult {
  const validated = validateWorkflowModel(model);
  if (validated.status === 'invalid') {
    return {
      diagnostics: validated.diagnostics.map((entry) => diag(BOUNDED_EXPORT_CODES.modelInvalid, 'error', `${entry.code}: ${entry.message}`, entry.nodeId ?? entry.edgeId)),
    };
  }
  const workflow = validated.model;
  const resourceSha256 = options.resourceSha256 ?? sha256Hex(canonicalJson(workflow));
  if (!SHA256_RE.test(resourceSha256)) {
    return { diagnostics: [diag(BOUNDED_EXPORT_CODES.resourceHash, 'error', `resourceSha256 must be a 64-character lowercase hex digest, got ${JSON.stringify(resourceSha256)}`)] };
  }
  return new BoundedExporter(workflow, options.feel, resourceSha256).export();
}

class BoundedExporter {
  private readonly diagnostics: IrDiagnostic[] = [];
  private readonly nodes = new Map<string, WorkflowNode>();
  private readonly edgesByFrom = new Map<string, WorkflowEdge[]>();
  private readonly usedIds = new Set<string>();
  private readonly usedVarNames = new Set<string>();
  private readonly nodeScope = new Map<string, string>();
  private readonly scopeParent = new Map<string, string>();
  private readonly scopeContainers = new Map<string, ErrorScopeNode | RepeatNode>();
  private readonly compensationByTarget = new Map<string, CompensationScopeNode>();
  private readonly decisionResultVars = new Map<string, string>();
  private readonly elements: IrElement[] = [];
  private readonly flows: IrFlow[] = [];
  private readonly messages = new Map<string, IrMessage>();
  private readonly errors = new Map<string, IrError>();
  private readonly escalations = new Map<string, IrEscalation>();
  private readonly scopeEnds = new Map<string, string>();
  private readonly scopeSharedErrors = new Map<string, { readonly errId: string; readonly target: string }>();

  constructor(
    private readonly workflow: WorkflowModel,
    private readonly feel: FeelCompiler,
    private readonly resourceSha256: string,
  ) {
    for (const node of workflow.nodes) {
      this.nodes.set(node.id, node);
      this.usedIds.add(node.id);
    }
    for (const edge of workflow.edges) {
      const list = this.edgesByFrom.get(edge.from) ?? [];
      list.push(edge);
      this.edgesByFrom.set(edge.from, list);
    }
    for (const input of workflow.inputs) this.usedVarNames.add(input.name);
  }

  private error(code: string, message: string, element?: string): void {
    this.diagnostics.push(diag(code, 'error', message, element));
  }

  private warn(code: string, message: string, element?: string): void {
    this.diagnostics.push(diag(code, 'warning', message, element));
  }

  private get errorCount(): number {
    return this.diagnostics.filter((entry) => entry.severity === 'error').length;
  }

  private uniqueId(preferred: string): string {
    if (!this.usedIds.has(preferred)) {
      this.usedIds.add(preferred);
      return preferred;
    }
    let counter = 1;
    while (this.usedIds.has(`${preferred}__${counter}`)) counter++;
    const id = `${preferred}__${counter}`;
    this.usedIds.add(id);
    return id;
  }

  private uniqueVarName(preferred: string): string {
    const base = preferred.replace(/[^A-Za-z0-9_]/g, '_');
    const valid = FEEL_IDENT_RE.test(base) ? base : `v_${base}`;
    if (!this.usedVarNames.has(valid)) {
      this.usedVarNames.add(valid);
      return valid;
    }
    let counter = 1;
    while (this.usedVarNames.has(`${valid}_${counter}`)) counter++;
    const name = `${valid}_${counter}`;
    this.usedVarNames.add(name);
    return name;
  }

  private compileFeel(source: string, names: readonly string[], elementId: string): FeelProgram | undefined {
    const result = this.feel.compileExpression(source, names);
    if (result.kind === 'diagnostics') {
      this.error(BOUNDED_EXPORT_CODES.expressionSyntax, `FEEL ${JSON.stringify(source)}: ${result.diagnostics.map((d) => d.message).join('; ')}`, elementId);
      return undefined;
    }
    return result;
  }

  private ensureError(key: string, code: string, name?: string): string {
    const existing = this.errors.get(key);
    if (existing) return existing.id;
    const id = this.uniqueId(key);
    this.errors.set(key, { id, code, ...(name === undefined ? {} : { name }) });
    return id;
  }

  private ensureEscalation(key: string, code: string, name?: string): string {
    const existing = this.escalations.get(key);
    if (existing) return existing.id;
    const id = this.uniqueId(key);
    this.escalations.set(key, { id, code, ...(name === undefined ? {} : { name }) });
    return id;
  }

  export(): BoundedExportResult {
    this.indexCompensations();
    this.assignScopes();
    if (this.errorCount > 0) return { diagnostics: this.diagnostics };

    for (const node of this.workflow.nodes) {
      if (node.kind === 'decision') this.decisionResultVars.set(node.id, this.uniqueVarName(`decisionResult_${node.id}`));
    }
    for (const [scopeId, container] of this.scopeContainers) {
      this.prepareContainerScope(scopeId, container);
    }
    for (const node of this.workflow.nodes) {
      this.exportNode(node);
    }
    if (this.errorCount > 0) return { diagnostics: this.diagnostics };

    const scopes = this.buildScopes();
    const ir = sealIr({
      schema: BPMN_IR_SCHEMA,
      bpmnProcessId: this.workflow.modelId,
      versionTag: String(this.workflow.revision),
      feel: this.feel.identity,
      elements: byId(this.elements),
      flows: byId(this.flows),
      scopes: byId(scopes),
      messages: byId(this.messages.values()),
      signals: [],
      errors: byId(this.errors.values()),
      escalations: byId(this.escalations.values()),
      dataObjects: [],
      dataStores: [],
      source: { format: 'bpmn', resourceSha256: this.resourceSha256 },
      extensions: {
        'riceFlow:boundedModel': {
          modelId: this.workflow.modelId,
          revision: this.workflow.revision,
          baseRevision: this.workflow.baseRevision,
          profile: this.workflow.profile as unknown as Json,
          dependencies: this.workflow.dependencies as unknown as Json,
          inputs: this.workflow.inputs as unknown as Json,
        },
      },
    });
    const invalid = validateIr(ir);
    if (invalid.length > 0) {
      return {
        diagnostics: invalid.map((entry) => diag(BOUNDED_EXPORT_CODES.irInvalid, 'error', `${entry.code}: ${entry.message}`, entry.element)),
      };
    }
    return { ir, diagnostics: this.diagnostics };
  }

  private indexCompensations(): void {
    for (const node of this.workflow.nodes) {
      if (node.kind !== 'compensation-scope') continue;
      const existing = this.compensationByTarget.get(node.compensates);
      if (existing) {
        this.error(BOUNDED_EXPORT_CODES.duplicateCompensation, `action ${node.compensates} already has compensation handler ${existing.id}`, node.id);
        continue;
      }
      this.compensationByTarget.set(node.compensates, node);
    }
  }

  private assignScopes(): void {
    const scopeAncestors = new Map<string, Set<string>>();
    for (const node of this.workflow.nodes) {
      scopeAncestors.set(node.id, new Set());
      if (node.kind === 'error-scope' || node.kind === 'repeat') {
        if (node.id === this.workflow.modelId) {
          this.error(BOUNDED_EXPORT_CODES.scopeIdConflict, `container node ${node.id} collides with root process id ${this.workflow.modelId}`, node.id);
        }
        this.scopeContainers.set(node.id, node);
      }
    }
    // Walk down from each scope-creating container through direct children and `sequence` wrappers.
    for (const [scopeId, container] of this.scopeContainers) {
      const queue = container.kind === 'error-scope' ? [...container.contains] : [container.body];
      const visited = new Set<string>();
      while (queue.length > 0) {
        const id = queue.shift();
        if (id === undefined || visited.has(id) || id === scopeId) continue;
        visited.add(id);
        scopeAncestors.get(id)?.add(scopeId);
        const child = this.nodes.get(id);
        if (child?.kind === 'sequence') queue.push(...child.steps);
        else if (child?.kind === 'error-scope') queue.push(...child.contains);
        else if (child?.kind === 'repeat') queue.push(child.body);
      }
    }
    for (const node of this.workflow.nodes) {
      const ancestors = [...(scopeAncestors.get(node.id) ?? [])];
      if (ancestors.length === 0) {
        this.nodeScope.set(node.id, this.workflow.modelId);
        continue;
      }
      if (node.id === this.workflow.start) {
        this.error(BOUNDED_EXPORT_CODES.overlappingScope, `start node ${node.id} must belong to the root process scope`, node.id);
        continue;
      }
      // Every pair of scope ancestors must have an ancestor-descendant relation (no sibling overlap).
      ancestors.sort((a, b) => (scopeAncestors.get(a)?.size ?? 0) - (scopeAncestors.get(b)?.size ?? 0));
      let validChain = true;
      for (let i = 1; i < ancestors.length; i++) {
        const outer = ancestors[i - 1];
        const inner = ancestors[i];
        if (!scopeAncestors.get(inner)?.has(outer)) {
          validChain = false;
          this.error(BOUNDED_EXPORT_CODES.overlappingScope, `node ${node.id} belongs to overlapping scopes ${outer} and ${inner}`, node.id);
          break;
        }
      }
      if (validChain) {
        const innermost = ancestors[ancestors.length - 1];
        this.nodeScope.set(node.id, innermost);
      }
    }
    for (const scopeId of this.scopeContainers.keys()) {
      this.scopeParent.set(scopeId, this.nodeScope.get(scopeId) ?? this.workflow.modelId);
    }
  }

  private prepareContainerScope(scopeId: string, container: ErrorScopeNode | RepeatNode): void {
    const startId = this.uniqueId(`${scopeId}__start`);
    this.elements.push({ kind: 'startEvent', id: startId, scope: scopeId, event: { type: 'none' } });
    const entryTarget = container.kind === 'error-scope' ? container.contains[0] : container.body;
    if (entryTarget !== undefined) {
      this.emitFlow(startId, scopeId, this.uniqueId(`${scopeId}__start_flow`), entryTarget);
    }
    if (container.kind === 'error-scope') {
      const errorEdge = (this.edgesByFrom.get(container.id) ?? []).find((edge) => edge.kind === 'error');
      if (errorEdge) {
        const errId = this.ensureError(`err__scope_${container.id}`, `scope-error:${container.id}`);
        this.scopeSharedErrors.set(scopeId, { errId, target: errorEdge.to });
      }
    }
  }

  private ensureScopeEnd(scopeId: string): string {
    const existing = this.scopeEnds.get(scopeId);
    if (existing !== undefined) return existing;
    const endId = this.uniqueId(`${scopeId}__end`);
    this.elements.push({ kind: 'endEvent', id: endId, scope: scopeId, event: { type: 'none' } });
    this.scopeEnds.set(scopeId, endId);
    return endId;
  }

  private scopeChain(scopeId: string): string[] {
    const chain: string[] = [];
    let current: string | undefined = scopeId;
    while (current !== undefined) {
      chain.push(current);
      current = this.scopeParent.get(current);
    }
    return chain;
  }

  private scopeSuccessTarget(scopeId: string): string | undefined {
    const edges = this.edgesByFrom.get(scopeId) ?? [];
    return edges.find((edge) => edge.kind === 'next')?.to;
  }

  private emitFlow(fromId: string, fromScope: string, flowId: string, targetNodeId: string, condition?: FeelProgram, isDefault = false, isErrorRoute = false): void {
    const targetScope = this.nodeScope.get(targetNodeId) ?? this.workflow.modelId;
    if (fromScope === targetScope) {
      this.flows.push({
        id: flowId,
        scope: fromScope,
        source: fromId,
        target: targetNodeId,
        ...(condition === undefined ? {} : { condition }),
        isDefault,
      });
      return;
    }
    const chain = this.scopeChain(fromScope);
    const targetIndex = chain.indexOf(targetScope);
    if (targetIndex <= 0) {
      this.error(BOUNDED_EXPORT_CODES.crossScopeEntry, `edge ${flowId} crosses from scope ${fromScope} into non-enclosing scope ${targetScope}`, fromId);
      return;
    }
    if (!isErrorRoute && targetIndex === 1 && targetNodeId === this.scopeSuccessTarget(fromScope)) {
      const endId = this.ensureScopeEnd(fromScope);
      this.flows.push({
        id: flowId,
        scope: fromScope,
        source: fromId,
        target: endId,
        ...(condition === undefined ? {} : { condition }),
        isDefault,
      });
      return;
    }
    const catchHost = chain[targetIndex - 1];
    if (isErrorRoute) {
      const shared = targetIndex === 1 ? this.scopeSharedErrors.get(fromScope) : undefined;
      if (shared && shared.target === targetNodeId) {
        const endId = this.uniqueId(`${fromScope}__err_${flowId}`);
        this.elements.push({ kind: 'endEvent', id: endId, scope: fromScope, event: { type: 'error', error: shared.errId } });
        this.flows.push({
          id: flowId,
          scope: fromScope,
          source: fromId,
          target: endId,
          ...(condition === undefined ? {} : { condition }),
          isDefault,
        });
        return;
      }
      const errId = this.ensureError(`err__${flowId}`, flowId);
      const endId = this.uniqueId(`${fromScope}__err_${flowId}`);
      this.elements.push({ kind: 'endEvent', id: endId, scope: fromScope, event: { type: 'error', error: errId } });
      this.flows.push({
        id: flowId,
        scope: fromScope,
        source: fromId,
        target: endId,
        ...(condition === undefined ? {} : { condition }),
        isDefault,
      });
      const bndId = this.uniqueId(`${flowId}__catch`);
      this.elements.push({
        kind: 'boundaryEvent',
        id: bndId,
        scope: targetScope,
        event: { type: 'error', error: errId },
        interrupting: true,
        attachedTo: catchHost,
      });
      this.flows.push({ id: this.uniqueId(`${flowId}__catch_flow`), scope: targetScope, source: bndId, target: targetNodeId, isDefault: false });
      return;
    }
    const escId = this.ensureEscalation(`esc__${flowId}`, flowId);
    const endId = this.uniqueId(`${fromScope}__esc_${flowId}`);
    this.elements.push({ kind: 'endEvent', id: endId, scope: fromScope, event: { type: 'escalation', escalation: escId } });
    this.flows.push({
      id: flowId,
      scope: fromScope,
      source: fromId,
      target: endId,
      ...(condition === undefined ? {} : { condition }),
      isDefault,
    });
    const bndId = this.uniqueId(`${flowId}__esc_catch`);
    this.elements.push({
      kind: 'boundaryEvent',
      id: bndId,
      scope: targetScope,
      event: { type: 'escalation', escalation: escId },
      interrupting: true,
      attachedTo: catchHost,
    });
    this.flows.push({ id: this.uniqueId(`${flowId}__esc_flow`), scope: targetScope, source: bndId, target: targetNodeId, isDefault: false });
  }

  private mapBindings(bindings: readonly TypedBinding[], elementId: string): IoParameter[] {
    const out: IoParameter[] = [];
    for (const binding of bindings) {
      const source = this.mapBindingSource(binding.source, elementId);
      out.push(source === undefined ? { target: binding.name } : { target: binding.name, source });
    }
    return out;
  }

  private mapBindingSource(source: TypedBinding['source'], elementId: string): IrExpression | undefined {
    if (source.kind === 'input') return this.compileFeel(source.input, [source.input], elementId);
    if (source.kind === 'node-output') {
      const decisionVar = this.decisionResultVars.get(source.nodeId);
      if (decisionVar !== undefined) {
        const expr = `if ${decisionVar} instance of context and get value(${decisionVar}, ${JSON.stringify(source.output)}) != null then get value(${decisionVar}, ${JSON.stringify(source.output)}) else ${source.output}`;
        return this.compileFeel(expr, [decisionVar, source.output], elementId);
      }
      return this.compileFeel(source.output, [source.output], elementId);
    }
    const literal = source.value;
    if (literal.type === 'null') return undefined;
    if (literal.type === 'string' || literal.type === 'local-date' || literal.type === 'instant' || literal.type === 'time-zone' || literal.type === 'enum') {
      return literal.value;
    }
    return this.compileFeel(literalToFeel(literal), [], elementId);
  }

  private deadlineToTimer(deadline: DeadlinePolicy, elementId: string): { readonly timer: IrTimer; readonly sourceZone?: string } {
    if (deadline.kind === 'duration') return { timer: { kind: 'duration', value: deadline.duration } };
    const value = this.compileFeel(deadline.binding, [deadline.binding], elementId);
    return { timer: value === undefined ? { kind: 'date' } : { kind: 'date', value }, sourceZone: deadline.sourceZone };
  }

  private attachBoundary(attachedTo: string, scope: string, edge: WorkflowEdge, event: IrEventDefinition, isErrorRoute = false): void {
    const bndId = this.uniqueId(`${edge.id}__boundary`);
    const boundary: IrEvent = { kind: 'boundaryEvent', id: bndId, scope, event, interrupting: true, attachedTo };
    this.elements.push(boundary);
    this.emitFlow(bndId, scope, this.uniqueId(edge.id), edge.to, undefined, false, isErrorRoute);
  }

  private exportNode(node: WorkflowNode): void {
    const scope = this.nodeScope.get(node.id) ?? this.workflow.modelId;
    const outgoing = this.edgesByFrom.get(node.id) ?? [];
    switch (node.kind) {
      case 'start': {
        this.elements.push({ kind: 'startEvent', id: node.id, scope, event: { type: 'none' } });
        for (const edge of outgoing) this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
        return;
      }
      case 'end': {
        const event: IrEventDefinition =
          node.disposition === 'cancelled'
            ? { type: 'terminate' }
            : node.disposition === 'escalated'
              ? { type: 'escalation', escalation: this.ensureEscalation('esc__disposition_escalated', 'escalated', 'Escalated') }
              : { type: 'none' };
        this.elements.push({
          kind: 'endEvent',
          id: node.id,
          scope,
          name: node.disposition,
          event,
          extensions: { 'riceFlow:disposition': node.disposition },
        });
        return;
      }
      case 'sequence':
        this.exportSequence(node, scope, outgoing);
        return;
      case 'action':
        this.exportAction(node, scope, outgoing);
        return;
      case 'compensation-scope':
        this.exportCompensationScope(node, scope, outgoing);
        return;
      case 'decision':
        this.exportDecision(node, scope, outgoing);
        return;
      case 'exclusive-choice':
        this.exportExclusiveChoice(node, scope, outgoing);
        return;
      case 'parallel': {
        this.elements.push({
          kind: 'gateway',
          id: node.id,
          scope,
          gatewayType: 'parallel',
          extensions: { 'riceFlow:maxConcurrency': node.maxConcurrency },
        });
        for (const edge of outgoing) this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
        return;
      }
      case 'join': {
        const errorEdges = outgoing.filter((edge) => edge.kind === 'error');
        if (errorEdges.length > 0) {
          this.warn(
            BOUNDED_EXPORT_CODES.lossyRoute,
            `parallel join ${node.id} has error route(s) ${errorEdges.map((e) => e.id).join(', ')}; BPMN gateways handle branch errors on branch activities`,
            node.id,
          );
        }
        this.elements.push({
          kind: 'gateway',
          id: node.id,
          scope,
          gatewayType: 'parallel',
          extensions: {
            'riceFlow:parallel': node.parallel,
            ...(errorEdges.length > 0 ? { 'riceFlow:errorRoutes': errorEdges.map((edge) => ({ id: edge.id, to: edge.to })) } : {}),
          },
        });
        for (const edge of outgoing.filter((edge) => edge.kind !== 'error')) {
          this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
        }
        return;
      }
      case 'timer': {
        const { timer, sourceZone } = this.deadlineToTimer(node.deadline, node.id);
        this.elements.push({
          kind: 'intermediateCatch',
          id: node.id,
          scope,
          event: { type: 'timer', timer },
          ...(sourceZone === undefined ? {} : { extensions: { 'riceFlow:sourceZone': sourceZone } }),
        });
        for (const edge of outgoing) this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
        return;
      }
      case 'event-wait':
        this.exportEventWait(node, scope, outgoing);
        return;
      case 'subflow':
        this.exportSubflow(node, scope, outgoing);
        return;
      case 'error-scope':
        this.exportErrorScope(node, scope, outgoing);
        return;
      case 'repeat':
        this.exportRepeat(node, scope, outgoing);
        return;
    }
  }

  private lastStepHasNormalEdge(stepId: string): boolean {
    const node = this.nodes.get(stepId);
    if (node?.kind === 'sequence') return this.lastStepHasNormalEdge(node.steps[node.steps.length - 1]);
    return (this.edgesByFrom.get(stepId) ?? []).some((edge) => NORMAL_COMPLETION_EDGES.has(edge.kind) || edge.kind === 'parallel-branch');
  }

  private terminalStepId(stepId: string): string {
    const node = this.nodes.get(stepId);
    if (node?.kind === 'sequence') return this.terminalStepId(node.steps[node.steps.length - 1]);
    return stepId;
  }

  private exportSequence(node: SequenceNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    this.elements.push({
      kind: 'task',
      id: node.id,
      scope,
      taskType: 'none',
      io: { inputs: [], outputs: [] },
      extensions: { 'riceFlow:nodeKind': 'sequence', 'riceFlow:steps': [...node.steps] },
    });
    this.emitFlow(node.id, scope, this.uniqueId(`${node.id}__enter`), node.steps[0]);
    const nextEdge = outgoing.find((edge) => edge.kind === 'next');
    const lastId = this.terminalStepId(node.steps[node.steps.length - 1]);
    if (nextEdge && !this.lastStepHasNormalEdge(lastId)) {
      this.emitFlow(lastId, this.nodeScope.get(lastId) ?? scope, this.uniqueId(nextEdge.id), nextEdge.to);
    }
  }

  private exportAction(node: ActionNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    const comp = this.compensationByTarget.get(node.id);
    this.elements.push({
      kind: 'task',
      id: node.id,
      scope,
      taskType: 'service',
      binding: {
        kind: 'job',
        mode: 'job',
        type: `${node.operation.id}@${node.operation.version}`,
        retries: 3,
        headers: {
          operationId: node.operation.id,
          operationVersion: node.operation.version,
          idempotencyBinding: node.idempotencyBinding,
        },
      },
      io: { inputs: this.mapBindings(node.inputs, node.id), outputs: [] },
      ...(comp === undefined ? {} : { compensation: comp.id }),
    });
    for (const edge of outgoing) {
      if (edge.kind === 'error') {
        this.attachBoundary(node.id, scope, edge, { type: 'error' }, true);
      } else if (edge.kind === 'unknown') {
        const errId = this.ensureError('err__unknown_effect', 'unknown-effect', 'Unknown effect');
        this.attachBoundary(node.id, scope, edge, { type: 'error', error: errId }, true);
      } else if (edge.kind === 'cancel') {
        const escId = this.ensureEscalation('esc__cancelled', 'cancelled', 'Cancelled');
        this.attachBoundary(node.id, scope, edge, { type: 'escalation', escalation: escId }, false);
      } else {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
      }
    }
  }

  private exportCompensationScope(node: CompensationScopeNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    this.elements.push({
      kind: 'task',
      id: node.id,
      scope,
      taskType: 'service',
      binding: {
        kind: 'job',
        mode: 'job',
        type: `${node.operation.id}@${node.operation.version}`,
        retries: 3,
        headers: {
          operationId: node.operation.id,
          operationVersion: node.operation.version,
          compensates: node.compensates,
        },
      },
      io: { inputs: this.mapBindings(node.inputs, node.id), outputs: [] },
      isForCompensation: true,
    });
    for (const edge of outgoing) {
      if (edge.kind === 'error') {
        this.attachBoundary(node.id, scope, edge, { type: 'error' }, true);
      } else if (edge.kind === 'unknown') {
        const errId = this.ensureError('err__unknown_effect', 'unknown-effect', 'Unknown effect');
        this.attachBoundary(node.id, scope, edge, { type: 'error', error: errId }, true);
      } else {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
      }
    }
  }

  private exportDecision(node: DecisionNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    const resultVar = this.decisionResultVars.get(node.id) ?? node.id;
    this.elements.push({
      kind: 'task',
      id: node.id,
      scope,
      taskType: 'businessRule',
      binding: {
        kind: 'decision',
        decisionId: node.decision.decisionId,
        binding: { mode: 'latest' },
        resultVariable: resultVar,
      },
      io: { inputs: this.mapBindings(node.facts, node.id), outputs: [] },
      extensions: { 'riceFlow:decisionRelease': node.decision as unknown as Json },
    });
    const gwId = this.uniqueId(`${node.id}__outcome`);
    this.elements.push({ kind: 'gateway', id: gwId, scope, gatewayType: 'exclusive' });
    this.flows.push({ id: this.uniqueId(`${node.id}__to_outcome`), scope, source: node.id, target: gwId, isDefault: false });
    for (const edge of outgoing) {
      if (edge.kind !== 'outcome') {
        this.emitFlow(gwId, scope, this.uniqueId(edge.id), edge.to);
        continue;
      }
      const lit = JSON.stringify(edge.outcome);
      const expr = `if ${resultVar} instance of context then (get value(${resultVar}, "outcome") = ${lit} or get value(${resultVar}, "disposition") = ${lit}) else ${resultVar} = ${lit}`;
      const condition = this.compileFeel(expr, [resultVar], node.id);
      this.emitFlow(gwId, scope, this.uniqueId(edge.id), edge.to, condition, false);
    }
  }

  private exportExclusiveChoice(node: ExclusiveChoiceNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    const defaultEdge = outgoing.find((edge) => edge.kind === 'default');
    const defaultFlowId = defaultEdge === undefined ? undefined : this.uniqueId(defaultEdge.id);
    this.elements.push({
      kind: 'gateway',
      id: node.id,
      scope,
      gatewayType: 'exclusive',
      ...(defaultFlowId === undefined ? {} : { default: defaultFlowId }),
    });
    for (const edge of outgoing) {
      if (edge.kind === 'default') {
        this.emitFlow(node.id, scope, defaultFlowId ?? this.uniqueId(edge.id), edge.to, undefined, true);
        continue;
      }
      if (edge.kind === 'branch') {
        const spec = node.branches.find((branch) => branch.id === edge.branch);
        const condition = spec === undefined ? undefined : this.compileFeel(predicateToFeel(spec.when), [spec.when.binding], node.id);
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to, condition, false);
        continue;
      }
      this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
    }
  }

  private exportEventWait(node: EventWaitNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    const msgId = this.uniqueId(`msg__${node.id}`);
    const correlationKey = this.compileFeel(node.correlationBinding, [node.correlationBinding], node.id);
    this.messages.set(msgId, {
      id: msgId,
      name: `${node.event.id}@${node.event.version}`,
      ...(correlationKey === undefined ? {} : { correlationKey }),
    });
    const { timer, sourceZone } = this.deadlineToTimer(node.deadline, node.id);
    const timeoutEdge = outgoing.find((edge) => edge.kind === 'timeout');
    const lateEdge = outgoing.find((edge) => edge.kind === 'late');
    if (lateEdge && (!timeoutEdge || lateEdge.to !== timeoutEdge.to)) {
      this.warn(
        BOUNDED_EXPORT_CODES.lossyRoute,
        `event-wait ${node.id} has distinct late route ${lateEdge.id} -> ${lateEdge.to}; BPMN interrupting timeout boundary cancels subscription`,
        node.id,
      );
    }
    this.elements.push({
      kind: 'task',
      id: node.id,
      scope,
      taskType: 'receive',
      message: msgId,
      io: { inputs: [], outputs: [] },
      extensions: {
        'riceFlow:event': node.event as unknown as Json,
        ...(sourceZone === undefined ? {} : { 'riceFlow:sourceZone': sourceZone }),
        ...(lateEdge === undefined ? {} : { 'riceFlow:lateRoute': { id: lateEdge.id, to: lateEdge.to } }),
      },
    });
    for (const edge of outgoing) {
      if (edge.kind === 'timeout') {
        this.attachBoundary(node.id, scope, edge, { type: 'timer', timer });
      } else if (edge.kind !== 'late') {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
      }
    }
  }

  private exportSubflow(node: SubflowNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    this.elements.push({
      kind: 'callActivity',
      id: node.id,
      scope,
      called: node.model.modelId,
      binding: { mode: 'versionTag', versionTag: node.model.release },
      propagate: {
        inputs: this.mapBindings(node.inputs, node.id),
        outputs: [],
        propagateAll: { toChild: false, toParent: true },
      },
      extensions: {
        'riceFlow:subflow': {
          release: node.model.release,
          semanticHash: node.model.semanticHash,
          ownership: node.ownership,
        },
      },
    });
    for (const edge of outgoing) {
      if (edge.kind === 'error') this.attachBoundary(node.id, scope, edge, { type: 'error' }, true);
      else this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
    }
  }

  private exportErrorScope(node: ErrorScopeNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    this.elements.push({
      kind: 'subProcess',
      id: node.id,
      scope,
      inner: node.id,
      triggeredByEvent: false,
      transaction: false,
      extensions: { 'riceFlow:handles': [...node.handles] },
    });
    if (node.contains.length > 0 && !this.lastStepHasNormalEdge(node.contains[node.contains.length - 1])) {
      const lastId = this.terminalStepId(node.contains[node.contains.length - 1]);
      const endId = this.ensureScopeEnd(node.id);
      this.flows.push({ id: this.uniqueId(`${node.id}__end_flow`), scope: node.id, source: lastId, target: endId, isDefault: false });
    }
    for (const edge of outgoing) {
      if (edge.kind === 'error') {
        this.attachBoundary(node.id, scope, edge, { type: 'error' }, true);
      } else if (edge.kind === 'cancel') {
        const escId = this.ensureEscalation('esc__cancelled', 'cancelled', 'Cancelled');
        this.attachBoundary(node.id, scope, edge, { type: 'escalation', escalation: escId }, false);
      } else {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
      }
    }
  }

  private exportRepeat(node: RepeatNode, scope: string, outgoing: readonly WorkflowEdge[]): void {
    const exitExpr = predicateToFeel(node.exitWhen);
    const continueExpr = `not(${exitExpr})`;
    const continueCondition = this.compileFeel(continueExpr, [node.exitWhen.binding], node.id);
    const exitCondition = this.compileFeel(exitExpr, [node.exitWhen.binding], node.id);
    const { timer, sourceZone } = this.deadlineToTimer(node.deadline, node.id);
    this.elements.push({
      kind: 'subProcess',
      id: node.id,
      scope,
      inner: node.id,
      triggeredByEvent: false,
      transaction: false,
      loop: {
        kind: 'standard',
        ...(continueCondition === undefined ? {} : { condition: continueCondition }),
        testBefore: true,
        maximum: node.maxIterations,
      },
      extensions: {
        'riceFlow:nodeKind': 'repeat',
        'riceFlow:deadline': node.deadline as unknown as Json,
        ...(sourceZone === undefined ? {} : { 'riceFlow:sourceZone': sourceZone }),
      },
    });
    if (!this.lastStepHasNormalEdge(node.body)) {
      const lastId = this.terminalStepId(node.body);
      const endId = this.ensureScopeEnd(node.id);
      this.flows.push({ id: this.uniqueId(`${node.id}__end_flow`), scope: node.id, source: lastId, target: endId, isDefault: false });
    }
    for (const edge of outgoing) {
      if (edge.kind === 'next') {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to, exitCondition, false);
      } else if (edge.kind === 'exhausted') {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to, continueCondition, false);
        const deadlineBnd = this.uniqueId(`${node.id}__deadline`);
        this.elements.push({
          kind: 'boundaryEvent',
          id: deadlineBnd,
          scope,
          event: { type: 'timer', timer },
          interrupting: true,
          attachedTo: node.id,
        });
        this.emitFlow(deadlineBnd, scope, this.uniqueId(`${edge.id}__deadline_flow`), edge.to);
      } else {
        this.emitFlow(node.id, scope, this.uniqueId(edge.id), edge.to);
      }
    }
  }

  private buildScopes(): IrScope[] {
    const scopeElements = new Map<string, Set<string>>();
    const scopeStarts = new Map<string, Set<string>>();
    const ensure = (id: string) => {
      if (!scopeElements.has(id)) scopeElements.set(id, new Set());
      if (!scopeStarts.has(id)) scopeStarts.set(id, new Set());
    };
    ensure(this.workflow.modelId);
    for (const id of this.scopeContainers.keys()) ensure(id);
    for (const element of this.elements) {
      ensure(element.scope);
      scopeElements.get(element.scope)?.add(element.id);
      if (element.kind === 'startEvent') scopeStarts.get(element.scope)?.add(element.id);
    }
    const scopes: IrScope[] = [
      {
        id: this.workflow.modelId,
        kind: 'process',
        elements: sortIds(scopeElements.get(this.workflow.modelId) ?? []),
        startEvents: sortIds(scopeStarts.get(this.workflow.modelId) ?? []),
      },
    ];
    for (const id of this.scopeContainers.keys()) {
      scopes.push({
        id,
        kind: 'subProcess',
        parent: this.scopeParent.get(id) ?? this.workflow.modelId,
        owner: id,
        elements: sortIds(scopeElements.get(id) ?? []),
        startEvents: sortIds(scopeStarts.get(id) ?? []),
      });
    }
    return scopes;
  }
}
