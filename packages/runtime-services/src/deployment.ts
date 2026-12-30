// Deployment service (ADR 0001 sections 3, 4 and 9): parse, convert, compile, hash, version and store a deployment of
// BPMN, DMN, form and other resources, then create or replace timer start Schedules and message and signal start
// subscriptions of every process whose latest version changed.
//
// Versioning follows Camunda: a resource whose content equals the latest version's (same IR hash for a process, same
// bytes for the others) keeps that version and key; anything else becomes version latest + 1 with a new key. Only the
// latest version of a process owns its start events, so a redeploy replaces them (timer Schedules upserted in place,
// removed for start events the new version dropped). A deployment is all or nothing: every resource compiles before any
// row is written.
import type { BpmnIr, IrEventDefinition, IrExpression } from '@moabualruz/rice-flow-bpmn';
import type { EngineOptions } from '@moabualruz/rice-flow-bpmn-runtime';
import { timerStartSpec } from '@moabualruz/rice-flow-bpmn-temporal';
import { type EntityRow, isStoreError, type RiceFlowStore, type RowWrite, type StartSubscription, StoreError } from '@moabualruz/rice-flow-store';
import type { JuelBeanMap, JuelBeanService } from './juel.js';
import { DEFAULT_TENANT, type StartResolver } from './messages.js';
import type { TimerSchedules, TimerStartDefinition } from './ports.js';

export interface DeploymentResource {
  readonly name: string;
  readonly content: string;
}

export interface Diagnostic {
  readonly resource: string;
  readonly code: string;
  readonly message: string;
  readonly element?: string;
}

/** A compiled executable process of a BPMN resource. */
export interface CompiledProcess {
  readonly bpmnProcessId: string;
  readonly ir: BpmnIr;
  readonly name: string | null;
  readonly versionTag: string | null;
  /** Element id to element name, for search rows. */
  readonly elementNames: Readonly<Record<string, string>>;
  readonly hasStartForm: boolean;
}

/** Compiles BPMN resources of any dialect to IR (rice-flow-bpmn, rice-flow-camunda); injected so deploys stay testable. */
export interface BpmnResourceCompiler {
  compile(resource: DeploymentResource): Promise<{ readonly processes: readonly CompiledProcess[]; readonly diagnostics: readonly Diagnostic[] }>;
}

export interface CompiledDecisionRequirements {
  readonly decisionRequirementsId: string;
  readonly decisionRequirementsName: string;
  readonly decisions: readonly { readonly decisionDefinitionId: string; readonly name: string }[];
}

/** Reads DMN resources (rice-flow-interchange, and rice-flow-dmn validation once it lands). */
export interface DmnResourceReader {
  read(resource: DeploymentResource): Promise<{ readonly drg?: CompiledDecisionRequirements; readonly diagnostics: readonly Diagnostic[] }>;
}

export interface DeployRequest {
  readonly resources: readonly DeploymentResource[];
  readonly tenantId?: string;
  readonly options?: EngineOptions;
  /**
   * JUEL beans scoped to this deployment's definitions. An unchanged process keeps its definition, so new beans count for its
   * running instances too; deploy the process with a change when they must keep the old ones.
   */
  readonly beans?: JuelBeanMap;
}

/** The Camunda deployment response (`POST /v2/deployments`), fields in documented order. */
export interface DeploymentResult {
  readonly deploymentKey: string;
  readonly tenantId: string;
  readonly deployments: readonly DeploymentMetadata[];
}

export interface DeploymentMetadata {
  readonly processDefinition: {
    readonly processDefinitionId: string;
    readonly processDefinitionVersion: number;
    readonly resourceName: string;
    readonly tenantId: string;
    readonly processDefinitionKey: string;
  } | null;
  readonly decisionDefinition: {
    readonly decisionDefinitionId: string;
    readonly version: number;
    readonly name: string;
    readonly tenantId: string;
    readonly decisionRequirementsId: string;
    readonly decisionDefinitionKey: string;
    readonly decisionRequirementsKey: string;
  } | null;
  readonly decisionRequirements: {
    readonly decisionRequirementsId: string;
    readonly decisionRequirementsName: string;
    readonly version: number;
    readonly resourceName: string;
    readonly tenantId: string;
    readonly decisionRequirementsKey: string;
  } | null;
  readonly form: { readonly formId: string; readonly version: number; readonly resourceName: string; readonly tenantId: string; readonly formKey: string } | null;
  readonly resource: { readonly resourceId: string; readonly resourceName: string; readonly version: number; readonly tenantId: string; readonly resourceKey: string } | null;
}

export class DeploymentError extends Error {
  readonly diagnostics: readonly Diagnostic[];
  constructor(diagnostics: readonly Diagnostic[]) {
    super(`deployment rejected: ${diagnostics.map((d) => `${d.resource}: ${d.code} ${d.message}`).join('; ')}`);
    this.name = 'DeploymentError';
    this.diagnostics = diagnostics;
  }
}

export interface DeploymentServiceOptions {
  readonly store: RiceFlowStore;
  readonly bpmn: BpmnResourceCompiler;
  readonly dmn?: DmnResourceReader;
  readonly schedules: TimerSchedules;
  readonly beans?: Pick<JuelBeanService, 'register'>;
}

export interface DeploymentService extends StartResolver {
  deploy(request: DeployRequest): Promise<DeploymentResult>;
  /** Re-register the start events of the highest remaining active version of a process (after a deletion). */
  reconcileStarts(bpmnProcessId: string, tenantId: string): Promise<void>;
  /** Repair start registrations left by failed or interrupted deployments. */
  retryPendingStarts(): Promise<void>;
  /** The IR of a deployed definition, for `rf.loadDefinition`; refuses a hash mismatch. */
  loadDefinition(definitionKey: string, irSha256: string): Promise<BpmnIr>;
}

type Kind = 'bpmn' | 'dmn' | 'form' | 'resource' | 'unsupported';

export function resourceKind(name: string): Kind {
  const lower = name.toLowerCase();
  if (lower.endsWith('.bpmn') || lower.endsWith('.bpmn20.xml')) return 'bpmn';
  if (lower.endsWith('.dmn') || lower.endsWith('.dmn11.xml')) return 'dmn';
  if (lower.endsWith('.form')) return 'form';
  // Generic resources Camunda 8.10 deploys: RPA scripts (JSON with an `id`).
  if (lower.endsWith('.rpa')) return 'resource';
  return 'unsupported';
}

const literal = (value: IrExpression | undefined): string | undefined => (typeof value === 'string' ? value : undefined);

interface StartEvents {
  readonly message: { elementId: string; name: string }[];
  readonly signal: { elementId: string; name: string }[];
  readonly timer: { elementId: string; timer: TimerStartDefinition }[];
}

/** The start events of the process scope that need a subscription or a Schedule. Dynamic names fail the deploy. */
export function startEvents(ir: BpmnIr, resource: string, diagnostics: Diagnostic[]): StartEvents {
  const processScope = ir.scopes.find((s) => s.kind === 'process');
  const out: StartEvents = { message: [], signal: [], timer: [] };
  for (const element of ir.elements) {
    if (element.kind !== 'startEvent' || element.scope !== processScope?.id) continue;
    const defs: readonly IrEventDefinition[] = element.event.type === 'multiple' ? element.event.definitions : [element.event];
    for (const def of defs) {
      if (def.type === 'message') {
        const name = literal(ir.messages.find((m) => m.id === def.message)?.name);
        if (name === undefined)
          diagnostics.push({ resource, code: 'deploy.dynamic-start-name', message: 'a message start event needs a static message name', element: element.id });
        else out.message.push({ elementId: element.id, name });
      } else if (def.type === 'signal') {
        const name = literal(ir.signals.find((s) => s.id === def.signal)?.name);
        if (name === undefined) diagnostics.push({ resource, code: 'deploy.dynamic-start-name', message: 'a signal start event needs a static signal name', element: element.id });
        else out.signal.push({ elementId: element.id, name });
      } else if (def.type === 'timer') {
        const value = literal(def.timer.value);
        if (value === undefined || def.timer.kind === 'duration') {
          diagnostics.push({ resource, code: 'deploy.timer-start', message: 'a timer start event needs a static date or cycle', element: element.id });
        } else {
          const timer = def.timer.kind === 'date' ? { timeDate: value } : { timeCycle: value };
          try {
            timerStartSpec(timer);
            out.timer.push({ elementId: element.id, timer });
          } catch (error) {
            diagnostics.push({ resource, code: 'deploy.timer-start', message: (error as Error).message, element: element.id });
          }
        }
      }
    }
  }
  return out;
}

interface FormJson {
  readonly id: string;
  readonly versionTag: string | null;
}

interface GenericResource {
  readonly id: string;
  readonly versionTag: string | null;
}

/** An RPA script: JSON with an `id` (its resource id) and an optional `versionTag`. */
function readGeneric(resource: DeploymentResource, diagnostics: Diagnostic[]): GenericResource | undefined {
  try {
    const parsed = JSON.parse(resource.content) as { id?: unknown; versionTag?: unknown };
    if (typeof parsed?.id === 'string' && parsed.id.length > 0) return { id: parsed.id, versionTag: typeof parsed.versionTag === 'string' ? parsed.versionTag : null };
  } catch {
    // reported below
  }
  diagnostics.push({ resource: resource.name, code: 'deploy.resource-invalid', message: 'an RPA resource must be JSON with an id' });
  return undefined;
}

function readForm(resource: DeploymentResource, diagnostics: Diagnostic[]): FormJson | undefined {
  try {
    const parsed = JSON.parse(resource.content) as unknown;
    const id = (parsed as { id?: unknown })?.id;
    const versionTag = (parsed as { versionTag?: unknown })?.versionTag;
    if (typeof id === 'string' && id.length > 0) return { id, versionTag: typeof versionTag === 'string' ? versionTag : null };
  } catch {
    // reported below
  }
  diagnostics.push({ resource: resource.name, code: 'deploy.form-invalid', message: 'a form must be Camunda Forms JSON with an id' });
  return undefined;
}

export function createDeploymentService(options: DeploymentServiceOptions): DeploymentService {
  const { store, schedules } = options;

  /** The latest version, read from the primary store: a lagging search index must never decide a version number. */
  async function latest<E extends 'processDefinition' | 'decisionRequirements' | 'decisionDefinition' | 'form' | 'resource'>(entity: E, id: string, tenantId: string) {
    return (await store.projections.latestVersion(entity, id, tenantId)) as Record<string, unknown> | undefined;
  }

  interface StartTarget {
    readonly definitionKey: string;
    readonly irSha256: string;
    readonly version: number;
    readonly starts: StartEvents;
    readonly options?: EngineOptions;
  }

  /** Make the store's start subscriptions and Temporal's timer Schedules of a process those of `target` (none: clear). */
  async function applyStarts(tenantId: string, bpmnProcessId: string, target: StartTarget | undefined, owner: string, tried: Set<string>): Promise<string[]> {
    const subscriptions: StartSubscription[] = [];
    const starts = target?.starts ?? { message: [], signal: [], timer: [] };
    for (const [kind, list] of [
      ['message', starts.message],
      ['signal', starts.signal],
    ] as const) {
      for (const s of list) {
        subscriptions.push({
          kind,
          name: s.name,
          tenantId,
          bpmnProcessId,
          processDefinitionKey: target?.definitionKey ?? '',
          elementId: s.elementId,
          subscriptionKey: (await store.projections.allocateKeys(1, `start-subscription/${target?.definitionKey}/${s.elementId}`)).start,
        });
      }
    }
    await store.correlation.replaceStartSubscriptions(bpmnProcessId, tenantId, subscriptions, owner);
    const keep = new Set(starts.timer.map((t) => t.elementId));
    // The schedule list is eventually consistent. Include every id we could have installed, also with a claim that ran out
    // while a call was under way: the newer owner does not know of that call.
    for (const id of keep) tried.add(id);
    const known = await store.projections.renewStarts(bpmnProcessId, tenantId, owner, [...keep]);
    for (const startEvent of new Set([...known, ...tried, ...(await schedules.list({ tenantId, bpmnProcessId }))])) {
      if (!keep.has(startEvent)) {
        await store.projections.renewStarts(bpmnProcessId, tenantId, owner);
        await schedules.remove({ tenantId, bpmnProcessId, startEvent });
      }
    }
    if (!target) return [];
    for (const t of starts.timer) {
      await store.projections.renewStarts(bpmnProcessId, tenantId, owner);
      await schedules.upsert({
        tenantId,
        bpmnProcessId,
        startEvent: t.elementId,
        definitionKey: target.definitionKey,
        irSha256: target.irSha256,
        processDefinitionVersion: target.version,
        timer: t.timer,
        ...(target.options ? { options: target.options } : {}),
      });
    }
    return [...keep];
  }

  async function currentStarts(bpmnProcessId: string, tenantId: string): Promise<StartTarget | undefined> {
    const row = (await store.projections.latestVersion('processDefinition', bpmnProcessId, tenantId, true)) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const ir = row.ir as BpmnIr;
    if (!ir) throw new StoreError('invalid-state', 'active definition is missing its IR');
    const diagnostics: Diagnostic[] = [];
    const starts = startEvents(ir, String(row.resourceName), diagnostics);
    if (diagnostics.length) throw new DeploymentError(diagnostics);
    const options = (row.options as EngineOptions | null | undefined) ?? undefined;
    return {
      definitionKey: String(row.processDefinitionKey),
      irSha256: ir.sha256,
      version: Number(row.version),
      starts,
      ...(options ? { options } : {}),
    };
  }

  async function reconcileStarts(bpmnProcessId: string, tenantId: string): Promise<void> {
    const { projections } = store;
    const tried = new Set<string>();
    for (let attempt = 0; attempt < 100; attempt++) {
      const owner = await projections.claimStarts(bpmnProcessId, tenantId);
      if (!owner) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      let installed: string[];
      try {
        installed = await applyStarts(tenantId, bpmnProcessId, await currentStarts(bpmnProcessId, tenantId), owner, tried);
      } catch (error) {
        await projections.finishStarts(bpmnProcessId, tenantId, owner);
        if (isStoreError(error, 'conflict')) continue;
        throw error;
      }
      if (await projections.finishStarts(bpmnProcessId, tenantId, owner, installed)) return;
    }
    throw new StoreError('unavailable', 'start registration busy');
  }

  return {
    async deploy(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      if (!Array.isArray(request.resources) || request.resources.length === 0) throw new DeploymentError([{ resource: '', code: 'deploy.empty', message: 'no resources' }]);
      const diagnostics: Diagnostic[] = [];
      let deployedOptions: EngineOptions | undefined;
      if (request.options !== undefined) {
        for (const key of Object.keys(request.options)) {
          if (key !== 'terminateEndEvent') diagnostics.push({ resource: '', code: 'deploy.invalid-option', message: `unknown deployment option '${key}'` });
        }
        const mode = request.options.terminateEndEvent;
        if (mode !== undefined && mode !== 'complete' && mode !== 'terminate') {
          diagnostics.push({ resource: '', code: 'deploy.invalid-option', message: `terminateEndEvent must be 'complete' or 'terminate'` });
        } else if (mode !== undefined) {
          deployedOptions = { terminateEndEvent: mode };
        }
      }
      const names = new Set<string>();
      for (const r of request.resources) {
        if (names.has(r.name)) diagnostics.push({ resource: r.name, code: 'deploy.duplicate-resource', message: 'the resource name appears twice' });
        names.add(r.name);
      }

      // Compile everything first.
      const processes: { resource: string; process: CompiledProcess }[] = [];
      const drgs: { resource: DeploymentResource; drg: CompiledDecisionRequirements }[] = [];
      const forms: { resource: DeploymentResource; form: FormJson }[] = [];
      const generics: { resource: DeploymentResource; generic: GenericResource }[] = [];
      for (const resource of request.resources) {
        const kind = resourceKind(resource.name);
        if (kind === 'bpmn') {
          const compiled = await options.bpmn.compile(resource);
          diagnostics.push(...compiled.diagnostics);
          if (compiled.processes.length === 0 && compiled.diagnostics.length === 0) {
            diagnostics.push({ resource: resource.name, code: 'deploy.no-executable-process', message: 'the resource has no executable process' });
          }
          for (const process of compiled.processes) {
            startEvents(process.ir, resource.name, diagnostics);
            processes.push({ resource: resource.name, process });
          }
        } else if (kind === 'dmn') {
          if (!options.dmn) {
            diagnostics.push({ resource: resource.name, code: 'deploy.dmn-unavailable', message: 'no DMN reader is configured' });
            continue;
          }
          const read = await options.dmn.read(resource);
          diagnostics.push(...read.diagnostics);
          if (read.drg) drgs.push({ resource, drg: read.drg });
        } else if (kind === 'form') {
          const form = readForm(resource, diagnostics);
          if (form) forms.push({ resource, form });
        } else if (kind === 'resource') {
          const generic = readGeneric(resource, diagnostics);
          if (generic) generics.push({ resource, generic });
        } else {
          diagnostics.push({ resource: resource.name, code: 'deploy.unsupported-resource', message: 'only .bpmn, .dmn, .form and .rpa resources are deployed' });
        }
      }
      const ids = new Map<string, string>();
      function checkId(kind: string, id: string, resource: string) {
        const key = `${kind}:${id}`;
        const seen = ids.get(key);
        if (seen !== undefined) diagnostics.push({ resource, code: `deploy.duplicate-${kind}`, message: `${kind} ${id} is also defined in ${seen}` });
        else ids.set(key, resource);
      }
      for (const { resource, process } of processes) checkId('process', process.bpmnProcessId, resource);
      for (const { resource, form } of forms) checkId('form', form.id, resource.name);
      for (const { resource, generic } of generics) checkId('resource', generic.id, resource.name);
      for (const { resource, drg } of drgs) {
        checkId('decision-requirements', drg.decisionRequirementsId, resource.name);
        for (const decision of drg.decisions) checkId('decision', decision.decisionDefinitionId, resource.name);
      }
      if (diagnostics.length > 0) throw new DeploymentError(diagnostics);

      // Version and write. A concurrent deployment of the same definition makes the store refuse a duplicate version
      // (`conflict`): version again from the new latest.
      const versionAndWrite = async () => {
        const deploymentKey = (await store.projections.allocateKeys(1)).start;
        const writes: RowWrite[] = [];
        const metadata: DeploymentMetadata[] = [];
        const empty = { processDefinition: null, decisionDefinition: null, decisionRequirements: null, form: null, resource: null } as const;

        for (const { resource, process } of processes) {
          const current = await latest('processDefinition', process.bpmnProcessId, tenantId);
          const currentFull = current;
          const currentMode = (currentFull?.options as EngineOptions | null | undefined)?.terminateEndEvent ?? 'complete';
          const requestedMode = deployedOptions?.terminateEndEvent ?? 'complete';
          let key: string;
          let version: number;
          // A version that is being deleted goes with its last instance, so the same content becomes a new version.
          if (currentFull && currentFull.state === 'ACTIVE' && currentFull.irSha256 === process.ir.sha256 && currentMode === requestedMode) {
            key = String(currentFull.processDefinitionKey);
            version = Number(currentFull.version);
          } else {
            key = (await store.projections.allocateKeys(1)).start;
            version = current ? Number(current.version) + 1 : 1;
            writes.push({
              entity: 'processDefinition',
              row: {
                name: process.name,
                resourceName: resource,
                version,
                versionTag: process.versionTag,
                processDefinitionId: process.bpmnProcessId,
                tenantId,
                processDefinitionKey: key,
                hasStartForm: process.hasStartForm,
                state: 'ACTIVE',
                deploymentKey,
                irSha256: process.ir.sha256,
                elementNames: process.elementNames,
                ir: process.ir as unknown as EntityRow<'processDefinition'>['ir'],
                options: (deployedOptions ?? null) as unknown as EntityRow<'processDefinition'>['options'],
                xml: request.resources.find((r) => r.name === resource)?.content ?? null,
              },
            });
          }
          metadata.push({
            ...empty,
            processDefinition: { processDefinitionId: process.bpmnProcessId, processDefinitionVersion: version, resourceName: resource, tenantId, processDefinitionKey: key },
          });
        }

        for (const { resource, drg } of drgs) {
          const current = await latest('decisionRequirements', drg.decisionRequirementsId, tenantId);
          const currentFull = current;
          const unchanged = currentFull && currentFull.xml === resource.content;
          const drgKey = unchanged ? String(currentFull.decisionRequirementsKey) : (await store.projections.allocateKeys(1)).start;
          const drgVersion = unchanged ? Number(currentFull.version) : current ? Number(current.version) + 1 : 1;
          if (!unchanged) {
            writes.push({
              entity: 'decisionRequirements',
              row: {
                decisionRequirementsId: drg.decisionRequirementsId,
                decisionRequirementsKey: drgKey,
                decisionRequirementsName: drg.decisionRequirementsName,
                resourceName: resource.name,
                tenantId,
                version: drgVersion,
                deploymentKey,
                xml: resource.content,
              },
            });
          }
          for (const decision of drg.decisions) {
            const currentDecision = await latest('decisionDefinition', decision.decisionDefinitionId, tenantId);
            const reuse = unchanged && currentDecision && currentDecision.decisionRequirementsKey === drgKey;
            const decisionKey = reuse ? String(currentDecision.decisionDefinitionKey) : (await store.projections.allocateKeys(1)).start;
            const decisionVersion = reuse ? Number(currentDecision.version) : currentDecision ? Number(currentDecision.version) + 1 : 1;
            if (!reuse) {
              writes.push({
                entity: 'decisionDefinition',
                row: {
                  decisionDefinitionId: decision.decisionDefinitionId,
                  decisionDefinitionKey: decisionKey,
                  decisionRequirementsId: drg.decisionRequirementsId,
                  decisionRequirementsKey: drgKey,
                  decisionRequirementsName: drg.decisionRequirementsName,
                  decisionRequirementsVersion: drgVersion,
                  name: decision.name,
                  tenantId,
                  version: decisionVersion,
                  deploymentKey,
                },
              });
            }
            metadata.push({
              ...empty,
              decisionDefinition: {
                decisionDefinitionId: decision.decisionDefinitionId,
                version: decisionVersion,
                name: decision.name,
                tenantId,
                decisionRequirementsId: drg.decisionRequirementsId,
                decisionDefinitionKey: decisionKey,
                decisionRequirementsKey: drgKey,
              },
            });
          }
          metadata.push({
            ...empty,
            decisionRequirements: {
              decisionRequirementsId: drg.decisionRequirementsId,
              decisionRequirementsName: drg.decisionRequirementsName,
              version: drgVersion,
              resourceName: resource.name,
              tenantId,
              decisionRequirementsKey: drgKey,
            },
          });
        }

        for (const { resource, form } of forms) {
          const current = await latest('form', form.id, tenantId);
          const currentFull = current;
          const unchanged = currentFull && currentFull.schema === resource.content;
          const formKey = unchanged ? String(currentFull.formKey) : (await store.projections.allocateKeys(1)).start;
          const version = unchanged ? Number(currentFull.version) : current ? Number(current.version) + 1 : 1;
          if (!unchanged)
            writes.push({ entity: 'form', row: { tenantId, formId: form.id, schema: resource.content, version, formKey, deploymentKey, versionTag: form.versionTag } });
          metadata.push({ ...empty, form: { formId: form.id, version, resourceName: resource.name, tenantId, formKey } });
        }

        for (const { resource, generic } of generics) {
          const current = await latest('resource', generic.id, tenantId);
          const unchanged = current && current.content === resource.content;
          const resourceKey = unchanged ? String(current.resourceKey) : (await store.projections.allocateKeys(1)).start;
          const version = unchanged ? Number(current.version) : current ? Number(current.version) + 1 : 1;
          if (!unchanged) {
            writes.push({
              entity: 'resource',
              row: {
                resourceName: resource.name,
                version,
                versionTag: generic.versionTag,
                resourceId: generic.id,
                tenantId,
                resourceKey,
                deploymentKey,
                content: resource.content,
              },
            });
          }
          metadata.push({ ...empty, resource: { resourceId: generic.id, resourceName: resource.name, version, tenantId, resourceKey } });
        }

        const result: DeploymentResult = { deploymentKey, tenantId, deployments: metadata };
        writes.push({ entity: 'deployment', row: { deploymentKey, tenantId, deployments: metadata as unknown as EntityRow<'deployment'>['deployments'] } });
        await store.projections.write(writes);
        return result;
      };
      let written: Awaited<ReturnType<typeof versionAndWrite>> | undefined;
      for (let attempt = 0; !written; attempt++) {
        try {
          written = await versionAndWrite();
        } catch (error) {
          if (attempt >= 4 || !isStoreError(error, 'conflict')) throw error;
        }
      }
      const result = written;

      // Start events of every deployed process, also an unchanged one (a retried deployment repairs registrations a failed
      // attempt left behind). Every step is idempotent.
      for (const { process } of processes) await reconcileStarts(process.bpmnProcessId, tenantId);
      if (request.beans && options.beans) {
        options.beans.register(request.beans, { tenantId, deploymentKey: result.deploymentKey });
        for (const item of result.deployments) {
          if (item.processDefinition) {
            options.beans.register(request.beans, { tenantId, processDefinitionKey: item.processDefinition.processDefinitionKey });
          }
        }
      }
      return result;
    },
    async loadDefinition(definitionKey, irSha256) {
      const row = (await store.projections.get('processDefinition', definitionKey)) as Record<string, unknown> | undefined;
      if (!row) throw new StoreError('not-found', `process definition ${definitionKey} not found`);
      const ir = row.ir as BpmnIr | undefined;
      if (!ir || ir.sha256 !== irSha256 || row.irSha256 !== irSha256) throw new StoreError('conflict', `process definition ${definitionKey} does not have IR ${irSha256}`);
      return ir;
    },
    reconcileStarts,
    async retryPendingStarts() {
      const errors = [];
      for (const { tenantId, bpmnProcessId } of await store.projections.pendingStarts()) {
        try {
          await reconcileStarts(bpmnProcessId, tenantId);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'start registration failed');
    },
    async definition(processDefinitionKey) {
      const row = (await store.projections.get('processDefinition', processDefinitionKey)) as Record<string, unknown> | undefined;
      if (!row || typeof row.irSha256 !== 'string') return undefined;
      const opts = (row.options as EngineOptions | null | undefined) ?? undefined;
      return {
        irSha256: row.irSha256,
        bpmnProcessId: String(row.processDefinitionId),
        processDefinitionVersion: Number(row.version),
        ...(typeof row.deploymentKey === 'string' ? { deploymentKey: row.deploymentKey } : {}),
        ...(opts ? { options: opts } : {}),
      };
    },
  };
}
