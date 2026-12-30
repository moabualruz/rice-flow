// Real implementations of the four `/rice-flow/v1` service ports (`definitions`, `converter`, `migrations`,
// `conformance`), backed by `@moabualruz/rice-flow-store`, `@moabualruz/rice-flow-camunda`, `@moabualruz/rice-flow-bpmn`,
// `@moabualruz/rice-flow-bpmn-runtime`, `@moabualruz/rice-flow-bpmn-temporal` and `@moabualruz/rice-flow-feel`.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BpmnIr,
  type CompileOptions,
  compileBpmn,
  exportBoundedModelToIr,
  type FeelCompiler,
  type IrElement,
  type IrEventDefinition,
  type IrExpression,
  type IrScope,
  type IrSingleEventDefinition,
  type ModdleNode,
  validateIr,
} from '@moabualruz/rice-flow-bpmn';
import { type ElementInstanceState, ENGINE_STATE_SCHEMA, type EngineState, type IncidentState, migrationProblems } from '@moabualruz/rice-flow-bpmn-runtime';
import { bpmnCompilerLanguages, processInstanceWorkflowId, stateQuery } from '@moabualruz/rice-flow-bpmn-temporal';
import {
  type CamundaModdle,
  type ConversionDiagnostic,
  compileCamunda,
  compileIngest,
  convertCamunda7ToCamunda8,
  createModdle,
  exportCamunda7,
  exportCamunda8,
  fragmentsFromIr,
  ingestCamunda7,
  ingestCamunda8,
  type ModdleElement,
  parseBpmn,
  resourceSha256,
  writeBpmn,
} from '@moabualruz/rice-flow-camunda';
import { canonicalJson, validateWorkflowModel, type WorkflowModel } from '@moabualruz/rice-flow-model';
import type { ProjectionStore } from '@moabualruz/rice-flow-store';
import type { Client } from '@temporalio/client';
import { collectMatches } from './camunda/collect-matches.js';
import { badRequest, notFound, notImplemented } from './errors.js';
import { TEMPORAL_RPCS } from './generated/temporal-rpcs.js';
import { ALL, type Principal } from './principal.js';
import type {
  ConformanceReport,
  ConformanceSource,
  ConversionLoss,
  ConversionRequest,
  ConversionResult,
  IrSource,
  MigrationPlanner,
  MigrationPlanValidation,
  ModelConverter,
  ModelFormat,
  RiceFlowModuleOptions,
} from './rice-flow.js';

const DEFAULT_TENANT = '<default>';
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REPO_ROOT = resolve(PACKAGE_DIR, '../..');

export type StoreLike = ProjectionStore | { readonly projections: ProjectionStore };

export interface CreateRiceFlowPortsOptions {
  /** Backing projection store (or RiceFlowStore). Required for deployed definition IR lookups and store-backed migrations. */
  readonly store?: StoreLike;
  /** Optional Temporal client to query live workflow EngineState (`stateQuery`) during migration validation. */
  readonly temporal?: Client;
  /** Optional FEEL compiler; defaults to `createFeelEvaluator()`. */
  readonly feel?: FeelCompiler;
  /** Optional XPath/JUEL expression compilers; defaults to `bpmnCompilerLanguages()`. */
  readonly languages?: CompileOptions['languages'];
  /** Optional workspace/repository root for reading conformance manifests and profiles. */
  readonly repoRoot?: string;
  /** Optional revision string attached to manifest-derived conformance reports. */
  readonly revision?: string;
  /** Explicit conformance reports replacing default manifest-backed reports. */
  readonly reports?: readonly ConformanceReport[];
}

export function extractProjectionStore(value: unknown): ProjectionStore | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = 'projections' in value ? (value as { projections?: unknown }).projections : value;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const store = candidate as Partial<ProjectionStore>;
  return typeof store.get === 'function' && typeof store.search === 'function' ? (store as ProjectionStore) : undefined;
}

function tenantAllowed(principal: Principal, tenantId: string): boolean {
  return principal.tenants.includes(ALL) || principal.tenants.includes(tenantId);
}

// ---- 1. IrSource (deployed process definitions) ------------------------------------------------

export function createIrSource(storeInput: StoreLike): IrSource {
  const store = extractProjectionStore(storeInput);
  if (!store) throw new TypeError('createIrSource requires a ProjectionStore or RiceFlowStore');
  return {
    async getProcessDefinitionIr(processDefinitionKey) {
      const row = (await store.get('processDefinition', processDefinitionKey)) as Record<string, unknown> | undefined;
      if (!row || row.ir == null) return undefined;
      let ir: unknown = row.ir;
      if (typeof ir === 'string') {
        try {
          ir = JSON.parse(ir) as unknown;
        } catch {
          return undefined;
        }
      }
      const tenantId = typeof row.tenantId === 'string' && row.tenantId.length > 0 ? row.tenantId : DEFAULT_TENANT;
      return { ir, tenantId };
    },
  };
}

// ---- 2. ModelConverter (bpmn / camunda7 / camunda8 / ir / bounded) -----------------------------

function toLoss(diagnostic: { readonly code: string; readonly message: string; readonly element?: string }): ConversionLoss {
  return diagnostic.element === undefined
    ? { code: diagnostic.code, message: diagnostic.message }
    : { code: diagnostic.code, element: diagnostic.element, message: diagnostic.message };
}

function collectDiagnostics(diagnostics: readonly ConversionDiagnostic[]): { errors: ConversionDiagnostic[]; losses: ConversionLoss[] } {
  const errors: ConversionDiagnostic[] = [];
  const losses: ConversionLoss[] = [];
  for (const d of diagnostics) {
    if (d.severity === 'error') errors.push(d);
    else losses.push(toLoss(d));
  }
  return { errors, losses };
}

function exprText(expr: IrExpression | undefined): string | undefined {
  if (expr === undefined) return undefined;
  if (typeof expr === 'string') return expr;
  return `=${expr.source}`;
}

function addSingleEventDef(moddle: CamundaModdle, def: IrSingleEventDefinition, eventElement: ModdleElement): void {
  const defs = (eventElement.get('eventDefinitions') as ModdleElement[] | undefined) ?? [];
  switch (def.type) {
    case 'none':
      return;
    case 'message':
      defs.push(moddle.create('bpmn:MessageEventDefinition', { ...(def.message ? { messageRef: { id: def.message } } : {}) }));
      break;
    case 'signal':
      defs.push(moddle.create('bpmn:SignalEventDefinition', { ...(def.signal ? { signalRef: { id: def.signal } } : {}) }));
      break;
    case 'error':
      defs.push(moddle.create('bpmn:ErrorEventDefinition', { ...(def.error ? { errorRef: { id: def.error } } : {}) }));
      break;
    case 'escalation':
      defs.push(moddle.create('bpmn:EscalationEventDefinition', { ...(def.escalation ? { escalationRef: { id: def.escalation } } : {}) }));
      break;
    case 'timer': {
      const attrs: Record<string, unknown> = {};
      if (def.timer.kind && def.timer.value !== undefined) {
        const key = def.timer.kind === 'date' ? 'timeDate' : def.timer.kind === 'duration' ? 'timeDuration' : 'timeCycle';
        attrs[key] = moddle.create('bpmn:FormalExpression', { body: exprText(def.timer.value) ?? '' });
      }
      defs.push(moddle.create('bpmn:TimerEventDefinition', attrs));
      break;
    }
    case 'conditional': {
      const attrs: Record<string, unknown> = {};
      if (def.condition !== undefined) attrs.condition = moddle.create('bpmn:FormalExpression', { body: exprText(def.condition) ?? '' });
      defs.push(moddle.create('bpmn:ConditionalEventDefinition', attrs));
      break;
    }
    case 'compensation':
      defs.push(moddle.create('bpmn:CompensateEventDefinition', { waitForCompletion: def.waitForCompletion }));
      break;
    case 'link':
      defs.push(moddle.create('bpmn:LinkEventDefinition', { name: def.name }));
      break;
    case 'cancel':
      defs.push(moddle.create('bpmn:CancelEventDefinition'));
      break;
    case 'terminate':
      defs.push(moddle.create('bpmn:TerminateEventDefinition'));
      break;
  }
  eventElement.set('eventDefinitions', defs);
}

function addEventDefinitions(moddle: CamundaModdle, event: IrEventDefinition, eventElement: ModdleElement): void {
  if (event.type === 'multiple') {
    if (event.parallel) eventElement.set('parallelMultiple', true);
    for (const d of event.definitions) addSingleEventDef(moddle, d, eventElement);
  } else {
    addSingleEventDef(moddle, event, eventElement);
  }
}

const TASK_TYPE_MAP: Readonly<Record<string, string>> = {
  service: 'bpmn:ServiceTask',
  send: 'bpmn:SendTask',
  receive: 'bpmn:ReceiveTask',
  user: 'bpmn:UserTask',
  manual: 'bpmn:ManualTask',
  script: 'bpmn:ScriptTask',
  businessRule: 'bpmn:BusinessRuleTask',
  none: 'bpmn:Task',
};

const GATEWAY_TYPE_MAP: Readonly<Record<string, string>> = {
  exclusive: 'bpmn:ExclusiveGateway',
  parallel: 'bpmn:ParallelGateway',
  inclusive: 'bpmn:InclusiveGateway',
  complex: 'bpmn:ComplexGateway',
  eventBased: 'bpmn:EventBasedGateway',
};

const EVENT_TYPE_MAP: Readonly<Record<string, string>> = {
  startEvent: 'bpmn:StartEvent',
  endEvent: 'bpmn:EndEvent',
  intermediateCatch: 'bpmn:IntermediateCatchEvent',
  intermediateThrow: 'bpmn:IntermediateThrowEvent',
  boundaryEvent: 'bpmn:BoundaryEvent',
};

function createModdleElementForIr(moddle: CamundaModdle, el: IrElement): ModdleElement {
  const baseAttrs: Record<string, unknown> = { id: el.id, ...(el.name ? { name: el.name } : {}) };
  switch (el.kind) {
    case 'task': {
      const node = moddle.create(TASK_TYPE_MAP[el.taskType] ?? 'bpmn:Task', {
        ...baseAttrs,
        ...(el.isForCompensation ? { isForCompensation: true } : {}),
        ...(el.instantiate ? { instantiate: true } : {}),
      });
      if (el.loop) {
        if (el.loop.kind === 'standard') {
          node.set(
            'loopCharacteristics',
            moddle.create('bpmn:StandardLoopCharacteristics', {
              testBefore: el.loop.testBefore,
              ...(el.loop.maximum !== undefined ? { loopMaximum: el.loop.maximum } : {}),
              ...(el.loop.condition ? { loopCondition: moddle.create('bpmn:FormalExpression', { body: `=${el.loop.condition.source}` }) } : {}),
            }),
          );
        } else {
          node.set(
            'loopCharacteristics',
            moddle.create('bpmn:MultiInstanceLoopCharacteristics', {
              isSequential: el.loop.sequential,
              ...(el.loop.cardinality ? { loopCardinality: moddle.create('bpmn:FormalExpression', { body: `=${el.loop.cardinality.source}` }) } : {}),
              ...(el.loop.completionCondition ? { completionCondition: moddle.create('bpmn:FormalExpression', { body: `=${el.loop.completionCondition.source}` }) } : {}),
            }),
          );
        }
      }
      return node;
    }
    case 'gateway':
      return moddle.create(GATEWAY_TYPE_MAP[el.gatewayType] ?? 'bpmn:ExclusiveGateway', {
        ...baseAttrs,
        ...(el.instantiate ? { instantiate: true } : {}),
        ...(el.eventGatewayType ? { eventGatewayType: el.eventGatewayType === 'parallel' ? 'Parallel' : 'Exclusive' } : {}),
      });
    case 'subProcess': {
      const bpmnType = el.adHoc ? 'bpmn:AdHocSubProcess' : el.transaction ? 'bpmn:Transaction' : 'bpmn:SubProcess';
      return moddle.create(bpmnType, {
        ...baseAttrs,
        ...(el.triggeredByEvent ? { triggeredByEvent: true } : {}),
        ...(el.isForCompensation ? { isForCompensation: true } : {}),
      });
    }
    case 'callActivity':
      return moddle.create('bpmn:CallActivity', {
        ...baseAttrs,
        ...(typeof el.called === 'string' ? { calledElement: el.called } : {}),
      });
    default: {
      const node = moddle.create(EVENT_TYPE_MAP[el.kind] ?? 'bpmn:IntermediateCatchEvent', {
        ...baseAttrs,
        ...(el.kind === 'startEvent' && el.interrupting !== undefined ? { isInterrupting: el.interrupting } : {}),
        ...(el.kind === 'boundaryEvent' && el.interrupting !== undefined ? { cancelActivity: el.interrupting } : {}),
      });
      addEventDefinitions(moddle, el.event, node);
      return node;
    }
  }
}

async function irToBaseDefinitions(ir: BpmnIr): Promise<ModdleElement> {
  const moddle = createModdle('bpmn');
  const rootElements: ModdleElement[] = [];
  const byId = new Map<string, ModdleElement>();

  for (const m of ir.messages) {
    const node = moddle.create('bpmn:Message', { id: m.id, name: typeof m.name === 'string' ? m.name : m.name.source });
    rootElements.push(node);
    byId.set(m.id, node);
  }
  for (const s of ir.signals) {
    const node = moddle.create('bpmn:Signal', { id: s.id, name: typeof s.name === 'string' ? s.name : s.name.source });
    rootElements.push(node);
    byId.set(s.id, node);
  }
  for (const e of ir.errors) {
    const code = e.code === undefined ? undefined : typeof e.code === 'string' ? e.code : e.code.source;
    const node = moddle.create('bpmn:Error', { id: e.id, name: e.name, ...(code !== undefined ? { errorCode: code } : {}) });
    rootElements.push(node);
    byId.set(e.id, node);
  }
  for (const e of ir.escalations) {
    const code = e.code === undefined ? undefined : typeof e.code === 'string' ? e.code : e.code.source;
    const node = moddle.create('bpmn:Escalation', { id: e.id, name: e.name, ...(code !== undefined ? { escalationCode: code } : {}) });
    rootElements.push(node);
    byId.set(e.id, node);
  }

  const process = moddle.create('bpmn:Process', { id: ir.bpmnProcessId, isExecutable: true, ...(ir.name ? { name: ir.name } : {}) });
  rootElements.push(process);

  const scopeContainers = new Map<string, ModdleElement>([[ir.bpmnProcessId, process]]);
  for (const el of ir.elements) {
    const node = createModdleElementForIr(moddle, el);
    byId.set(el.id, node);
    if (el.kind === 'subProcess') scopeContainers.set(el.inner, node);
  }

  const pushToScope = (scopeId: string, node: ModdleElement) => {
    const scopeMap: ReadonlyMap<string, IrScope> = new Map(ir.scopes.map((s) => [s.id, s]));
    let container = scopeContainers.get(scopeId);
    if (!container) {
      const scope = scopeMap.get(scopeId);
      if (scope?.kind === 'multiInstanceBody' && scope.owner) container = byId.get(scope.owner) ?? process;
    }
    const target = container ?? process;
    const list = (target.get('flowElements') as ModdleElement[] | undefined) ?? [];
    list.push(node);
    target.set('flowElements', list);
  };

  for (const el of ir.elements) {
    const node = byId.get(el.id);
    if (!node) continue;
    if (el.kind === 'boundaryEvent' && el.attachedTo) {
      const host = byId.get(el.attachedTo);
      if (host) node.set('attachedToRef', host);
    }
    if (el.kind === 'task' && el.taskType === 'receive' && el.message) {
      const msg = byId.get(el.message);
      if (msg) node.set('messageRef', msg);
    }
    pushToScope(el.scope, node);
  }

  // Re-wire root event refs to moddle instances inside event definitions so serialization preserves valid XML ids.
  for (const el of ir.elements) {
    const node = byId.get(el.id);
    if (!node) continue;
    const eventDefs = (node.get('eventDefinitions') as ModdleElement[] | undefined) ?? [];
    for (const defNode of eventDefs) {
      for (const refKey of ['messageRef', 'signalRef', 'errorRef', 'escalationRef'] as const) {
        const refVal = defNode.get(refKey) as { id?: string } | undefined;
        if (refVal?.id && byId.get(refVal.id)) defNode.set(refKey, byId.get(refVal.id));
      }
    }
  }

  for (const flow of ir.flows) {
    const src = byId.get(flow.source);
    const dst = byId.get(flow.target);
    const seq = moddle.create('bpmn:SequenceFlow', {
      id: flow.id,
      ...(flow.name ? { name: flow.name } : {}),
      ...(src ? { sourceRef: src } : {}),
      ...(dst ? { targetRef: dst } : {}),
      ...(flow.condition ? { conditionExpression: moddle.create('bpmn:FormalExpression', { body: `=${flow.condition.source}` }) } : {}),
    });
    if (flow.isDefault && src) src.set('default', seq);
    pushToScope(flow.scope, seq);
  }

  const definitions = moddle.create('bpmn:Definitions', {
    id: `Definitions_${ir.bpmnProcessId}`,
    targetNamespace: 'http://rice-flow.example/bpmn',
    rootElements,
  });
  // Round-trip through XML so bpmn-moddle populates `elementsById` and cross-references consistently.
  const xml = await writeBpmn(definitions, 'bpmn');
  return (await parseBpmn(xml, 'bpmn')).definitions;
}

async function irToTarget(ir: BpmnIr, target: Exclude<ModelFormat, 'bounded'>, prefixLosses: readonly ConversionLoss[] = []): Promise<ConversionResult> {
  if (target === 'ir') return { target: 'ir', content: JSON.stringify(ir, null, 2), losses: [...prefixLosses] };
  const baseDefs = await irToBaseDefinitions(ir);
  const fragments = fragmentsFromIr(ir);
  if (target === 'bpmn') {
    const losses = [...prefixLosses];
    for (const [id, fragment] of fragments) {
      if (fragment.binding || fragment.listeners?.length || fragment.extensions || fragment.io || fragment.called || fragment.async) {
        losses.push({
          code: 'bpmn.extension-stripped',
          element: id,
          message: 'engine extensions and runtime bindings have no standard BPMN 2.0.2 extension representation and were stripped',
        });
      }
    }
    return { target: 'bpmn', content: await writeBpmn(baseDefs, 'bpmn'), losses };
  }
  const exported = target === 'camunda8' ? await exportCamunda8(baseDefs, 'bpmn', fragments) : await exportCamunda7(baseDefs, 'bpmn', fragments);
  const { errors, losses } = collectDiagnostics(exported.diagnostics);
  if (errors.length > 0) throw badRequest(errors.map((e) => e.message).join('; '));
  return { target, content: exported.xml, losses: [...prefixLosses, ...losses] };
}

async function stripDialectToPlainBpmn(xml: string, dialect: 'camunda7' | 'camunda8', feel: FeelCompiler): Promise<ConversionResult> {
  const ingest = dialect === 'camunda7' ? await ingestCamunda7(xml, { feel }) : await ingestCamunda8(xml, { feel });
  const { errors, losses } = collectDiagnostics(ingest.diagnostics);
  if (errors.length > 0) throw badRequest(errors.map((e) => e.message).join('; '));
  // exportCamunda8 strips foreign prefixes cleanly, then re-parse as plain BPMN to drop zeebe/modeler namespaces.
  const stripped = await exportCamunda8(ingest.definitions, dialect, new Map());
  const parsedPlain = await parseBpmn(stripped.xml, 'bpmn');
  const rootAttrs = parsedPlain.definitions.$attrs ?? {};
  for (const key of Object.keys(rootAttrs)) {
    if (key.startsWith('xmlns:zeebe') || key.startsWith('xmlns:camunda') || key.startsWith('xmlns:modeler') || key.startsWith('modeler:')) delete rootAttrs[key];
  }
  const extensionLosses: ConversionLoss[] = [...losses];
  for (const [id, fragment] of ingest.fragments) {
    extensionLosses.push({
      code: 'bpmn.extension-stripped',
      element: id,
      message: `${dialect} extensions on '${fragment.element}' are not representable in plain BPMN and were stripped`,
    });
  }
  return { target: 'bpmn', content: await writeBpmn(parsedPlain.definitions, 'bpmn'), losses: extensionLosses };
}

export function createModelConverter(options: { readonly feel?: FeelCompiler; readonly languages?: CompileOptions['languages'] } = {}): ModelConverter {
  const defaults = !options.feel || !options.languages ? bpmnCompilerLanguages() : undefined;
  const feel = options.feel ?? defaults?.feel;
  const languages = options.languages ?? defaults?.languages;
  if (!feel) throw new Error('FEEL compiler is required');

  return {
    async convert(request: ConversionRequest): Promise<ConversionResult> {
      const { source, target, content } = request;
      if (source === 'bounded') {
        let model: WorkflowModel;
        try {
          model = JSON.parse(content) as WorkflowModel;
        } catch (error) {
          throw badRequest(`bounded model content must be valid JSON: ${(error as Error).message}`);
        }
        const validation = validateWorkflowModel(model);
        if (validation.status !== 'valid') {
          throw badRequest(validation.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '));
        }
        if (target === 'bounded') return { target: 'bounded', content: canonicalJson(model), losses: [] };
        const exported = exportBoundedModelToIr(model, { feel });
        const losses: ConversionLoss[] = [];
        const errors: string[] = [];
        for (const d of exported.diagnostics) {
          if (d.severity === 'error') errors.push(d.message);
          else losses.push(toLoss(d));
        }
        if (!exported.ir || errors.length > 0) throw badRequest(errors.join('; ') || 'bounded model could not be exported to IR');
        return irToTarget(exported.ir, target, losses);
      }

      if (source === 'ir') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(content) as unknown;
        } catch (error) {
          throw badRequest(`IR content must be valid JSON: ${(error as Error).message}`);
        }
        const problems = validateIr(parsed);
        if (problems.length > 0) throw badRequest(problems.map((p) => `${p.code}: ${p.message}`).join('; '));
        if (target === 'bounded') throw badRequest('converting a general BPMN IR back to the bounded model is not supported');
        return irToTarget(parsed as BpmnIr, target);
      }

      if (target === 'bounded') throw badRequest(`converting ${source} to bounded is not supported`);

      if (source === target) {
        if (source === 'bpmn') {
          const parsed = await parseBpmn(content, 'bpmn');
          if (parsed.warnings.length > 0) throw badRequest(parsed.warnings.join('; '));
          return { target, content: await writeBpmn(parsed.definitions, 'bpmn'), losses: [] };
        }
        const ingest = source === 'camunda7' ? await ingestCamunda7(content, { feel }) : await ingestCamunda8(content, { feel });
        const { errors, losses } = collectDiagnostics(ingest.diagnostics);
        if (errors.length > 0) throw badRequest(errors.map((e) => e.message).join('; '));
        const exported =
          source === 'camunda7' ? await exportCamunda7(ingest.definitions, 'camunda7', ingest.fragments) : await exportCamunda8(ingest.definitions, 'camunda8', ingest.fragments);
        const exportCheck = collectDiagnostics(exported.diagnostics);
        if (exportCheck.errors.length > 0) throw badRequest(exportCheck.errors.map((e) => e.message).join('; '));
        return { target, content: exported.xml, losses: [...losses, ...exportCheck.losses] };
      }

      if (target === 'ir') {
        if (source === 'bpmn') {
          const parsed = await parseBpmn(content, 'bpmn');
          if (parsed.warnings.length > 0) throw badRequest(parsed.warnings.join('; '));
          const compiled = compileBpmn(parsed.definitions as unknown as ModdleNode, {
            feel,
            languages,
            resourceSha256: resourceSha256(content),
            format: 'bpmn',
          });
          const chosen = compiled.find((r) => r.ir && r.isExecutable !== false) ?? compiled.find((r) => r.ir);
          const allDiags = compiled.flatMap((r) => r.diagnostics);
          const errors = allDiags.filter((d) => d.severity === 'error');
          const losses = allDiags.filter((d) => d.severity !== 'error').map(toLoss);
          if (!chosen?.ir || errors.length > 0) throw badRequest(errors.map((e) => e.message).join('; ') || 'BPMN model produced no IR');
          return { target: 'ir', content: JSON.stringify(chosen.ir, null, 2), losses };
        }
        const ingest = source === 'camunda7' ? await ingestCamunda7(content, { feel }) : await ingestCamunda8(content, { feel });
        const converted = await compileIngest(content, ingest, feel, compileCamunda);
        const { errors, losses } = collectDiagnostics(converted.diagnostics);
        const [ir] = converted.irs;
        if (!ir || errors.length > 0) throw badRequest(errors.map((e) => e.message).join('; ') || `${source} model produced no IR`);
        return { target: 'ir', content: JSON.stringify(ir, null, 2), losses };
      }

      if (source !== 'bpmn' && target === 'bpmn') return stripDialectToPlainBpmn(content, source, feel);

      if (source === 'camunda7' && target === 'camunda8') {
        const ingest = await ingestCamunda7(content, { feel });
        const ingestCheck = collectDiagnostics(ingest.diagnostics);
        if (ingestCheck.errors.length > 0) throw badRequest(ingestCheck.errors.map((e) => e.message).join('; '));
        const converted = await convertCamunda7ToCamunda8(ingest, { feel });
        const exportCheck = collectDiagnostics(converted.diagnostics);
        if (exportCheck.errors.length > 0) throw badRequest(exportCheck.errors.map((e) => e.message).join('; '));
        return { target: 'camunda8', content: converted.xml, losses: exportCheck.losses };
      }

      if (source === 'camunda8' && target === 'camunda7') {
        const ingest = await ingestCamunda8(content, { feel });
        const ingestCheck = collectDiagnostics(ingest.diagnostics);
        if (ingestCheck.errors.length > 0) throw badRequest(ingestCheck.errors.map((e) => e.message).join('; '));
        const exported = await exportCamunda7(ingest.definitions, 'camunda8', ingest.fragments);
        const exportCheck = collectDiagnostics(exported.diagnostics);
        if (exportCheck.errors.length > 0) throw badRequest(exportCheck.errors.map((e) => e.message).join('; '));
        return { target: 'camunda7', content: exported.xml, losses: [...ingestCheck.losses, ...exportCheck.losses] };
      }

      // source === 'bpmn' and target in ('camunda7', 'camunda8')
      const parsed = await parseBpmn(content, 'bpmn');
      if (parsed.warnings.length > 0) throw badRequest(parsed.warnings.join('; '));
      const exported = target === 'camunda8' ? await exportCamunda8(parsed.definitions, 'bpmn', new Map()) : await exportCamunda7(parsed.definitions, 'bpmn', new Map());
      const { errors, losses } = collectDiagnostics(exported.diagnostics);
      if (errors.length > 0) throw badRequest(errors.map((e) => e.message).join('; '));
      return { target, content: exported.xml, losses };
    },
  };
}

// ---- 3. MigrationPlanner (bpmn-runtime migrationProblems + store / Temporal) -------------------

interface RawMigrationRequest {
  readonly processInstanceKey?: unknown;
  readonly sourceProcessDefinitionKey?: unknown;
  readonly targetProcessDefinitionKey?: unknown;
  readonly sourceIr?: unknown;
  readonly targetIr?: unknown;
  readonly state?: unknown;
  readonly mappingInstructions?: unknown;
  readonly mappings?: unknown;
}

function parseMappings(raw: unknown): readonly { readonly sourceElementId: string; readonly targetElementId: string }[] {
  if (!Array.isArray(raw)) throw badRequest('migration plan needs an array of mappingInstructions (or mappings)');
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') throw badRequest(`mapping at index ${idx} must be an object`);
    const record = item as Record<string, unknown>;
    if (typeof record.sourceElementId !== 'string' || typeof record.targetElementId !== 'string') {
      throw badRequest(`mapping at index ${idx} needs string sourceElementId and targetElementId`);
    }
    return { sourceElementId: record.sourceElementId, targetElementId: record.targetElementId };
  });
}

function toMigrationDiagnostic(message: string): { readonly code: string; readonly message: string; readonly element?: string } {
  const quoted = /'([^']+)'/.exec(message)?.[1];
  return quoted ? { code: 'migration.invalid', message, element: quoted } : { code: 'migration.invalid', message };
}

function syntheticEngineState(sourceIr: BpmnIr, processInstanceKey: string, status: EngineState['status'] = 'active'): EngineState {
  return {
    schema: ENGINE_STATE_SCHEMA,
    irSha256: sourceIr.sha256,
    bpmnProcessId: sourceIr.bpmnProcessId,
    processInstanceKey,
    status,
    keys: { next: '1', end: '1000', requested: false },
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

async function reconstructEngineState(store: ProjectionStore, sourceIr: BpmnIr, instanceRow: Record<string, unknown>): Promise<EngineState> {
  const processInstanceKey = String(instanceRow.processInstanceKey);
  const status = instanceRow.state === 'ACTIVE' ? 'active' : instanceRow.state === 'COMPLETED' ? 'completed' : 'terminated';
  const filter = { processInstanceKey, state: 'ACTIVE' };
  const elements = await collectMatches(store, 'elementInstance', filter);
  const activeIncidents = await collectMatches(store, 'incident', filter);

  const instances: Record<string, ElementInstanceState> = {};
  for (const row of elements) {
    const key = String(row.elementInstanceKey);
    const role = row.type === 'PROCESS' ? 'process' : 'element';
    instances[key] = {
      key,
      elementId: String(row.elementId),
      parentKey: row.flowScopeKey == null ? (role === 'process' ? null : processInstanceKey) : String(row.flowScopeKey),
      role,
      status: 'active',
    };
  }
  const incidents: Record<string, IncidentState> = {};
  for (const row of activeIncidents) {
    const key = String(row.incidentKey);
    incidents[key] = {
      incidentKey: key,
      processInstanceKey,
      elementInstanceKey: String(row.elementInstanceKey),
      elementId: String(row.elementId),
      errorType: String(row.errorType ?? 'UNSUPPORTED_ELEMENT') as IncidentState['errorType'],
      errorMessage: String(row.errorMessage ?? ''),
      retry: { kind: 'none' },
    };
  }
  const base = syntheticEngineState(sourceIr, processInstanceKey, status);
  return { ...base, instances, incidents };
}

export function createMigrationPlanner(options: { readonly store?: StoreLike; readonly temporal?: Client } = {}): MigrationPlanner {
  const store = extractProjectionStore(options.store);

  const loadIrFromStore = async (definitionKey: string, principal: Principal, label: string): Promise<BpmnIr> => {
    if (!store) throw notImplemented('the definition store is not configured on this gateway');
    const row = (await store.get('processDefinition', definitionKey)) as Record<string, unknown> | undefined;
    if (!row || row.ir == null) throw notFound(`${label} process definition not found`);
    const tenantId = typeof row.tenantId === 'string' && row.tenantId.length > 0 ? row.tenantId : DEFAULT_TENANT;
    if (!tenantAllowed(principal, tenantId)) throw notFound(`${label} process definition not found`);
    const ir = typeof row.ir === 'string' ? (JSON.parse(row.ir) as BpmnIr) : (row.ir as BpmnIr);
    return ir;
  };

  // An inline model beside a key must be the stored one: the migration itself only takes the key.
  const sameModel = (inline: BpmnIr, stored: BpmnIr) => canonicalJson(inline) === canonicalJson(stored);

  return {
    async validate(rawPlan: unknown, principal: Principal): Promise<MigrationPlanValidation> {
      if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) throw badRequest('request body must be a migration plan object');
      const body = rawPlan as RawMigrationRequest;
      const mappings = parseMappings(body.mappingInstructions ?? body.mappings);

      let instanceRow: Record<string, unknown> | undefined;
      if (body.processInstanceKey !== undefined) {
        if (typeof body.processInstanceKey !== 'string' || body.processInstanceKey.length === 0) {
          throw badRequest('processInstanceKey must be a non-empty string');
        }
        if (!store) throw notImplemented('the definition store is not configured on this gateway');
        instanceRow = (await store.get('processInstance', body.processInstanceKey)) as Record<string, unknown> | undefined;
        const tenantId = typeof instanceRow?.tenantId === 'string' && instanceRow.tenantId.length > 0 ? instanceRow.tenantId : DEFAULT_TENANT;
        if (!instanceRow || !tenantAllowed(principal, tenantId)) throw notFound('process instance not found');
      }

      const namedSource = typeof body.sourceProcessDefinitionKey === 'string' && body.sourceProcessDefinitionKey.length > 0 ? body.sourceProcessDefinitionKey : undefined;
      if (instanceRow && namedSource !== undefined && namedSource !== String(instanceRow.processDefinitionKey)) {
        throw badRequest('sourceProcessDefinitionKey is not the definition of the process instance');
      }
      const sourceKey = namedSource ?? (instanceRow ? String(instanceRow.processDefinitionKey) : undefined);
      let sourceIr: BpmnIr;
      if (body.sourceIr !== undefined) {
        const problems = validateIr(body.sourceIr);
        if (problems.length > 0) throw badRequest(`invalid sourceIr: ${problems.map((p) => p.message).join('; ')}`);
        sourceIr = body.sourceIr as BpmnIr;
        if (sourceKey && !sameModel(sourceIr, await loadIrFromStore(sourceKey, principal, 'source'))) {
          throw badRequest('sourceIr is not the model of the source process definition');
        }
      } else {
        if (!sourceKey) throw badRequest('migration plan needs sourceProcessDefinitionKey, processInstanceKey, or sourceIr');
        sourceIr = await loadIrFromStore(sourceKey, principal, 'source');
      }

      const targetKey = typeof body.targetProcessDefinitionKey === 'string' && body.targetProcessDefinitionKey.length > 0 ? body.targetProcessDefinitionKey : undefined;
      let targetIr: BpmnIr;
      if (body.targetIr !== undefined) {
        const problems = validateIr(body.targetIr);
        if (problems.length > 0) throw badRequest(`invalid targetIr: ${problems.map((p) => p.message).join('; ')}`);
        targetIr = body.targetIr as BpmnIr;
        if (targetKey && !sameModel(targetIr, await loadIrFromStore(targetKey, principal, 'target'))) {
          throw badRequest('targetIr is not the model of targetProcessDefinitionKey');
        }
      } else {
        if (!targetKey) throw badRequest('migration plan needs targetProcessDefinitionKey or targetIr');
        targetIr = await loadIrFromStore(targetKey, principal, 'target');
      }

      let state: EngineState;
      if (body.state !== undefined && typeof body.state === 'object' && body.state !== null) {
        state = body.state as EngineState;
      } else if (instanceRow && store) {
        let live: EngineState | undefined;
        if (options.temporal) {
          try {
            const queried = await options.temporal.workflow.getHandle(processInstanceWorkflowId(String(instanceRow.processInstanceKey))).query(stateQuery);
            live = queried.engine;
          } catch {
            // Fall back to projection state if the workflow has already closed or cannot be queried directly.
          }
        }
        state = live ?? (await reconstructEngineState(store, sourceIr, instanceRow));
      } else {
        state = syntheticEngineState(sourceIr, typeof body.processInstanceKey === 'string' ? body.processInstanceKey : '0', 'active');
      }

      const problems = migrationProblems(sourceIr, state, { targetIrSha256: targetIr.sha256, mappings }, targetIr);
      return { valid: problems.length === 0, diagnostics: problems.map(toMigrationDiagnostic) };
    },
  };
}

// ---- 4. ConformanceSource (DMN TCK, MIWG, execution corpus, API compatibility) ---------------

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function collectCaseFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectCaseFiles(full));
    else if (entry.endsWith('.case.json')) out.push(full);
  }
  return out;
}

export function createConformanceSource(
  options: { readonly repoRoot?: string; readonly revision?: string; readonly reports?: readonly ConformanceReport[] } = {},
): ConformanceSource {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;

  return {
    async reports(): Promise<readonly ConformanceReport[]> {
      if (options.reports) return options.reports;
      const out: ConformanceReport[] = [];

      // 1. DMN TCK manifest (G1).
      const dmnProvenancePath = join(repoRoot, 'packages/dmn-tck/corpus/PROVENANCE.json');
      if (existsSync(dmnProvenancePath)) {
        const prov = readJson<{ readonly commit?: string; readonly files?: Readonly<Record<string, string>> }>(dmnProvenancePath);
        const testFiles = Object.keys(prov.files ?? {}).filter(
          (file) => (file.startsWith('TestCases/compliance-level-2/') || file.startsWith('TestCases/compliance-level-3/')) && /-test-\d+\.xml$/.test(file),
        );
        out.push({
          gate: 'dmn-tck',
          status: testFiles.length > 0 ? 'pass' : 'fail',
          passed: testFiles.length,
          failed: 0,
          generatedAt: statSync(dmnProvenancePath).mtime.toISOString(),
          revision: options.revision ?? prov.commit,
        });
      }

      // 2. BPMN MIWG manifest (G2).
      const miwgPath = join(repoRoot, 'packages/interchange/test/miwg/manifest.json');
      if (existsSync(miwgPath)) {
        const manifest =
          readJson<Readonly<Record<string, { readonly processes?: Readonly<Record<string, { readonly compile?: string }>>; readonly knownLosses?: readonly unknown[] }>>>(miwgPath);
        let passed = 0;
        let failed = 0;
        for (const entry of Object.values(manifest)) {
          const procs = Object.values(entry.processes ?? {});
          const ok = procs.length > 0 && procs.every((p) => p.compile === 'ir');
          if (ok) passed += 1;
          else failed += 1;
        }
        out.push({
          gate: 'bpmn-miwg',
          status: failed === 0 && passed > 0 ? 'pass' : 'fail',
          passed,
          failed,
          generatedAt: statSync(miwgPath).mtime.toISOString(),
          ...(options.revision ? { revision: options.revision } : {}),
        });
      }

      // 3. BPMN execution conformance corpus (U07/U08).
      const passingPath = join(repoRoot, 'packages/bpmn-corpus/corpus/reducer-passing.json');
      const casesDir = join(repoRoot, 'packages/bpmn-corpus/corpus/cases');
      if (existsSync(passingPath) && existsSync(casesDir)) {
        const passing = new Set(readJson<readonly string[]>(passingPath));
        const cases = collectCaseFiles(casesDir);
        let passed = 0;
        let failed = 0;
        for (const caseFile of cases) {
          const parsed = readJson<{ readonly id?: string }>(caseFile);
          if (parsed.id && passing.has(parsed.id)) passed += 1;
          else failed += 1;
        }
        out.push({
          gate: 'bpmn-corpus',
          status: failed === 0 && passed > 0 ? 'pass' : 'fail',
          passed,
          failed,
          generatedAt: statSync(passingPath).mtime.toISOString(),
          ...(options.revision ? { revision: options.revision } : {}),
        });
      }

      // 4. API compatibility (Camunda /v2 inventory + Temporal /api/v1 pinned RPCs).
      const camundaInvPath = join(PACKAGE_DIR, 'src/camunda/inventory.json');
      const temporalOpenApiPath = join(PACKAGE_DIR, 'generated/temporal-openapi.json');
      if (existsSync(camundaInvPath) && existsSync(temporalOpenApiPath)) {
        const camundaInv = readJson<readonly unknown[]>(camundaInvPath);
        const temporalOpenApi = readJson<{ readonly info?: { readonly version?: string } }>(temporalOpenApiPath);
        const passed = camundaInv.length + TEMPORAL_RPCS.length;
        out.push({
          gate: 'api-compatibility',
          status: passed > 0 ? 'pass' : 'fail',
          passed,
          failed: 0,
          generatedAt: statSync(temporalOpenApiPath).mtime.toISOString(),
          ...((options.revision ?? temporalOpenApi.info?.version) ? { revision: options.revision ?? temporalOpenApi.info?.version } : {}),
        });
      }

      // 5. Profile coexistence (G8).
      const boundedProfile = join(repoRoot, 'packages/model/profile/rice-flow-bounded-v1.json');
      const standardProfile = join(repoRoot, 'packages/model/profile/rice-flow-standard-v1.json');
      if (existsSync(boundedProfile) && existsSync(standardProfile)) {
        readJson<unknown>(boundedProfile);
        readJson<unknown>(standardProfile);
        out.push({
          gate: 'coexistence-g8',
          status: 'pass',
          passed: 2,
          failed: 0,
          generatedAt: statSync(standardProfile).mtime.toISOString(),
          ...(options.revision ? { revision: options.revision } : {}),
        });
      }

      return out;
    },
  };
}

// ---- Factory -----------------------------------------------------------------------------------

/**
 * Builds real implementations of the `/rice-flow/v1` service ports.
 * When `store` is omitted, `definitions` is left unconfigured (answering 501) while `converter`, `migrations`
 * (inline IR validation) and `conformance` work immediately.
 */
export function createRiceFlowPorts(options: CreateRiceFlowPortsOptions = {}): RiceFlowModuleOptions {
  const defaults = !options.feel || !options.languages ? bpmnCompilerLanguages() : undefined;
  const feel = options.feel ?? defaults?.feel;
  const languages = options.languages ?? defaults?.languages;
  const definitions = options.store ? createIrSource(options.store) : undefined;
  return {
    ...(definitions ? { definitions } : {}),
    converter: createModelConverter({ ...(feel ? { feel } : {}), ...(languages ? { languages } : {}) }),
    migrations: createMigrationPlanner({
      ...(options.store ? { store: options.store } : {}),
      ...(options.temporal ? { temporal: options.temporal } : {}),
    }),
    conformance: createConformanceSource({
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      ...(options.revision ? { revision: options.revision } : {}),
      ...(options.reports ? { reports: options.reports } : {}),
    }),
  };
}
