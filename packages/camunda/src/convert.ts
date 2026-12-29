// The seam to the IR compiler (packages/bpmn, plan unit U05). Ingest reads the dialect into fragments; the compiler builds
// the IR from the base BPMN tree and merges each fragment into the element with the same id. Until the bpmn package lands
// the compiler is injected, and `fragmentsFromIr` is the inverse that export uses to write an IR back out.
import { createHash } from 'node:crypto';
import type { BpmnIr, IrElement, IrExpression, IrFlow, IrSource } from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import type { ConversionDiagnostic } from './diagnostics.js';
import type { FeelCompiler } from './feel.js';
import type { ElementFragment, IngestResult } from './fragment.js';
import type { ModdleElement } from './moddle.js';

export interface CompileInput {
  /** The resource text; a compiler that rewrites the tree parses its own copy from it. */
  readonly xml: string;
  readonly definitions: ModdleElement;
  readonly format: IrSource['format'];
  readonly resourceSha256: string;
  readonly fragments: ReadonlyMap<string, ElementFragment>;
  readonly feel: FeelCompiler;
}

export interface CompileOutput {
  /** One IR per executable process in the resource. */
  readonly irs: readonly BpmnIr[];
  readonly diagnostics: readonly ConversionDiagnostic[];
}

export type BpmnCompile = (input: CompileInput) => CompileOutput | Promise<CompileOutput>;

export interface ConvertResult {
  readonly ingest: IngestResult;
  readonly irs: readonly BpmnIr[];
  readonly diagnostics: readonly ConversionDiagnostic[];
}

export function resourceSha256(xml: string): string {
  return createHash('sha256').update(xml, 'utf8').digest('hex');
}

/** Compiles an ingest result. Ingest errors stop the conversion before the compiler runs. */
export async function compileIngest(xml: string, ingest: IngestResult, feel: FeelCompiler, compile: BpmnCompile): Promise<ConvertResult> {
  if (ingest.diagnostics.some((d) => d.severity === 'error')) return { ingest, irs: [], diagnostics: ingest.diagnostics };
  if (ingest.dialect === 'bpmn') throw new Error('compileIngest: plain BPMN goes to the bpmn compiler directly');
  const output = await compile({ xml, definitions: ingest.definitions, format: ingest.dialect, resourceSha256: resourceSha256(xml), fragments: ingest.fragments, feel });
  return { ingest, irs: output.irs, diagnostics: [...ingest.diagnostics, ...output.diagnostics, ...droppedByCompile(ingest.fragments, output.irs)] };
}

/**
 * Every fragment field the IR does not carry back, as a lossy diagnostic: the compiler must never drop ingest data
 * silently. Extension data and expression sites are compared entry by entry.
 */
export function droppedByCompile(fragments: ReadonlyMap<string, ElementFragment>, irs: readonly BpmnIr[]): ConversionDiagnostic[] {
  const back = new Map<string, ElementFragment>();
  for (const ir of irs) for (const [id, fragment] of fragmentsFromIr(ir)) back.set(id, fragment);
  const out: ConversionDiagnostic[] = [];
  const report = (id: string, field: string) =>
    out.push({ code: 'ir.fragment-dropped', severity: 'warning', lossy: true, element: id, message: `${field} has no form in the compiled IR; it is not executed or exported` });
  const roots = new Set(irs.flatMap((ir) => [...ir.messages, ...ir.signals, ...ir.errors, ...ir.escalations].map((r) => r.id)));
  for (const [id, fragment] of fragments) {
    if (ROOT_TYPES.has(fragment.bpmnType) && !roots.has(id)) {
      out.push({
        code: 'ir.unreferenced-root',
        severity: 'info',
        lossy: true,
        element: id,
        message: `${fragment.bpmnType} is referenced by no compiled process, so the IR does not carry it`,
      });
      continue;
    }
    const got = back.get(id) as Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(fragment)) {
      if (key === 'element' || key === 'bpmnType') continue;
      if (key === 'extensions' || key === 'expressions') {
        const gotEntries = (got?.[key] ?? {}) as Record<string, unknown>;
        for (const [entry, entryValue] of Object.entries(value as Record<string, unknown>)) {
          if (canonical(entryValue) !== canonical(gotEntries[entry])) report(id, `${key}.${entry}`);
        }
      } else if (canonical(value) !== canonical(got?.[key])) report(id, key);
    }
  }
  return out;
}

const ROOT_TYPES = new Set(['bpmn:Message', 'bpmn:Signal', 'bpmn:Error', 'bpmn:Escalation']);

function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The fragments an IR implies, for export: every C3 field the dialect extensions carry, keyed by element id. */
export function fragmentsFromIr(ir: BpmnIr): Map<string, ElementFragment> {
  const out = new Map<string, ElementFragment>();
  for (const element of ir.elements) {
    const fragment = elementFragment(element);
    if (fragment) out.set(element.id, fragment);
  }
  for (const flow of ir.flows) {
    const fragment = flowFragment(flow);
    if (fragment) out.set(flow.id, fragment);
  }
  const processExtensions = { ...ir.extensions, ...(ir.versionTag !== undefined ? { versionTag: ir.versionTag } : {}) };
  if (ir.listeners?.length || Object.keys(processExtensions).length) {
    out.set(ir.bpmnProcessId, {
      element: ir.bpmnProcessId,
      bpmnType: 'bpmn:Process',
      ...(ir.listeners?.length ? { listeners: [...ir.listeners] } : {}),
      ...(Object.keys(processExtensions).length ? { extensions: processExtensions } : {}),
    });
  }
  for (const message of ir.messages) {
    const fragment: ElementFragment = { element: message.id, bpmnType: 'bpmn:Message' };
    if (message.correlationKey) fragment.correlationKey = message.correlationKey;
    if (typeof message.name !== 'string') fragment.expressions = { name: message.name };
    if (message.extensions) fragment.extensions = { ...message.extensions };
    if (Object.keys(fragment).length > 2) out.set(message.id, fragment);
  }
  const root = (id: string, bpmnType: string, expressions: ElementFragment['expressions'] | undefined, extensions: Readonly<Record<string, Json>> | undefined) => {
    if (expressions || extensions) out.set(id, { element: id, bpmnType, ...(expressions ? { expressions } : {}), ...(extensions ? { extensions: { ...extensions } } : {}) });
  };
  const feelOnly = (value: IrExpression | undefined) => (value !== undefined && typeof value !== 'string' ? value : undefined);
  for (const s of ir.signals) root(s.id, 'bpmn:Signal', feelOnly(s.name) && { name: s.name }, s.extensions);
  for (const r of ir.errors) root(r.id, 'bpmn:Error', feelOnly(r.code) && { errorCode: r.code as IrExpression }, r.extensions);
  for (const r of ir.escalations) root(r.id, 'bpmn:Escalation', feelOnly(r.code) && { escalationCode: r.code as IrExpression }, r.extensions);
  return out;
}

function elementFragment(element: IrElement): ElementFragment | undefined {
  const fragment: ElementFragment = { element: element.id, bpmnType: element.kind };
  if (element.listeners?.length) fragment.listeners = [...element.listeners];
  if (element.extensions && Object.keys(element.extensions).length) fragment.extensions = { ...element.extensions };
  switch (element.kind) {
    case 'task':
      if (element.binding) fragment.binding = element.binding;
      if (element.io.inputs.length || element.io.outputs.length) fragment.io = element.io;
      if (element.loop) fragment.loop = element.loop;
      if (element.async && (element.async.before || element.async.after)) fragment.async = element.async;
      break;
    case 'subProcess':
      if (element.binding) fragment.binding = element.binding;
      if (element.loop) fragment.loop = element.loop;
      if (element.adHoc) fragment.adHoc = element.adHoc;
      if (element.io && (element.io.inputs.length || element.io.outputs.length)) fragment.io = element.io;
      if (element.async && (element.async.before || element.async.after)) fragment.async = element.async;
      break;
    case 'callActivity': {
      fragment.called = {
        element: element.called,
        binding: element.binding,
        propagate: { toChild: element.propagate.propagateAll?.toChild ?? true, toParent: element.propagate.propagateAll?.toParent ?? true },
      };
      if (element.propagate.inputs.length || element.propagate.outputs.length) fragment.io = { inputs: element.propagate.inputs, outputs: element.propagate.outputs };
      if (element.loop) fragment.loop = element.loop;
      if (element.async && (element.async.before || element.async.after)) fragment.async = element.async;
      break;
    }
    case 'gateway':
      if (element.activation) fragment.expressions = { activationCondition: element.activation };
      if (element.async && (element.async.before || element.async.after)) fragment.async = element.async;
      break;
    default: {
      if (element.async && (element.async.before || element.async.after)) fragment.async = element.async;
      if (element.binding) fragment.binding = element.binding;
      if (element.io && (element.io.inputs.length || element.io.outputs.length)) fragment.io = element.io;
      const definitions = element.event.type === 'multiple' ? element.event.definitions : [element.event];
      // A fragment has one slot per kind, matching the first definition targeted by both XML writers.
      const timer = definitions.find((d) => d.type === 'timer')?.timer;
      if (timer?.kind !== undefined && timer.value !== undefined) fragment.expressions = { [timerSite(timer.kind)]: timer.value };
      const conditional = definitions.find((d) => d.type === 'conditional');
      if (conditional) {
        const { condition, variableNames, variableEvents } = conditional;
        if (condition !== undefined) fragment.expressions = { ...fragment.expressions, condition };
        if (variableNames || variableEvents)
          fragment.conditionalFilter = { ...(variableNames ? { variables: variableNames } : {}), ...(variableEvents ? { events: variableEvents } : {}) };
      }
      break;
    }
  }
  return Object.keys(fragment).length > 2 ? fragment : undefined;
}

function timerSite(kind: 'date' | 'duration' | 'cycle'): 'timeDate' | 'timeDuration' | 'timeCycle' {
  return kind === 'date' ? 'timeDate' : kind === 'duration' ? 'timeDuration' : 'timeCycle';
}

function flowFragment(flow: IrFlow): ElementFragment | undefined {
  const fragment: ElementFragment = { element: flow.id, bpmnType: 'bpmn:SequenceFlow' };
  if (flow.condition) fragment.expressions = { condition: flow.condition };
  if (flow.extensions && Object.keys(flow.extensions).length) fragment.extensions = { ...flow.extensions };
  return Object.keys(fragment).length > 2 ? fragment : undefined;
}
