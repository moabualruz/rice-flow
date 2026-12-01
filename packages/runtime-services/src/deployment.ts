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
import { type EntityRow, isStoreError, type RiceFlowStore, type RowWrite, type StartSubscription, StoreError } from '@moabualruz/rice-flow-store';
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
  readonly resource: null;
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
}

export interface DeploymentService extends StartResolver {
  deploy(request: DeployRequest): Promise<DeploymentResult>;
  /** The IR of a deployed definition, for `rf.loadDefinition`; refuses a hash mismatch. */
  loadDefinition(definitionKey: string, irSha256: string): Promise<BpmnIr>;
}

type Kind = 'bpmn' | 'dmn' | 'form' | 'resource';

export function resourceKind(name: string): Kind {
  const lower = name.toLowerCase();
  if (lower.endsWith('.bpmn') || lower.endsWith('.bpmn20.xml')) return 'bpmn';
  if (lower.endsWith('.dmn') || lower.endsWith('.dmn11.xml')) return 'dmn';
  if (lower.endsWith('.form')) return 'form';
  return 'resource';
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
        } else out.timer.push({ elementId: element.id, timer: def.timer.kind === 'date' ? { timeDate: value } : { timeCycle: value } });
      }
    }
  }
  return out;
}

interface FormJson {
  readonly id: string;
}

function readForm(resource: DeploymentResource, diagnostics: Diagnostic[]): FormJson | undefined {
  try {
    const parsed = JSON.parse(resource.content) as unknown;
    const id = (parsed as { id?: unknown })?.id;
    if (typeof id === 'string' && id.length > 0) return { id };
  } catch {
    // reported below
  }
  diagnostics.push({ resource: resource.name, code: 'deploy.form-invalid', message: 'a form must be Camunda Forms JSON with an id' });
  return undefined;
}

export function createDeploymentService(options: DeploymentServiceOptions): DeploymentService {
  const { store, schedules } = options;

  /** The latest version, read from the primary store: a lagging search index must never decide a version number. */
  async function latest<E extends 'processDefinition' | 'decisionRequirements' | 'decisionDefinition' | 'form'>(entity: E, id: string, tenantId: string) {
    return (await store.projections.latestVersion(entity, id, tenantId)) as Record<string, unknown> | undefined;
  }

  return {
    async deploy(request) {
      const tenantId = request.tenantId ?? DEFAULT_TENANT;
      if (!Array.isArray(request.resources) || request.resources.length === 0) throw new DeploymentError([{ resource: '', code: 'deploy.empty', message: 'no resources' }]);
      const diagnostics: Diagnostic[] = [];
      const names = new Set<string>();
      for (const r of request.resources) {
        if (names.has(r.name)) diagnostics.push({ resource: r.name, code: 'deploy.duplicate-resource', message: 'the resource name appears twice' });
        names.add(r.name);
      }

      // Compile everything first.
      const processes: { resource: string; process: CompiledProcess; starts: StartEvents }[] = [];
      const drgs: { resource: DeploymentResource; drg: CompiledDecisionRequirements }[] = [];
      const forms: { resource: DeploymentResource; form: FormJson }[] = [];
      for (const resource of request.resources) {
        const kind = resourceKind(resource.name);
        if (kind === 'bpmn') {
          const compiled = await options.bpmn.compile(resource);
          diagnostics.push(...compiled.diagnostics);
          if (compiled.processes.length === 0 && compiled.diagnostics.length === 0) {
            diagnostics.push({ resource: resource.name, code: 'deploy.no-executable-process', message: 'the resource has no executable process' });
          }
          for (const process of compiled.processes) processes.push({ resource: resource.name, process, starts: startEvents(process.ir, resource.name, diagnostics) });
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
        } else {
          diagnostics.push({ resource: resource.name, code: 'deploy.unsupported-resource', message: 'only .bpmn, .dmn and .form resources are deployed' });
        }
      }
      const ids = new Map<string, string>();
      for (const { resource, process } of processes) {
        const seen = ids.get(`p:${process.bpmnProcessId}`);
        if (seen) diagnostics.push({ resource, code: 'deploy.duplicate-process', message: `process ${process.bpmnProcessId} is also defined in ${seen}` });
        ids.set(`p:${process.bpmnProcessId}`, resource);
      }
      if (diagnostics.length > 0) throw new DeploymentError(diagnostics);

      // Version and write. A concurrent deployment of the same definition makes the store refuse a duplicate version
      // (`conflict`): version again from the new latest.
      const versionAndWrite = async () => {
        const deploymentKey = (await store.projections.allocateKeys(1)).start;
        const writes: RowWrite[] = [];
        const metadata: DeploymentMetadata[] = [];
        const empty = { processDefinition: null, decisionDefinition: null, decisionRequirements: null, form: null, resource: null } as const;
        const startChanges: { bpmnProcessId: string; definitionKey: string; irSha256: string; version: number; starts: StartEvents }[] = [];

        for (const { resource, process, starts } of processes) {
          const current = await latest('processDefinition', process.bpmnProcessId, tenantId);
          const currentFull = current;
          let key: string;
          let version: number;
          if (currentFull && currentFull.irSha256 === process.ir.sha256) {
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
                xml: request.resources.find((r) => r.name === resource)?.content ?? null,
              },
            });
          }
          startChanges.push({ bpmnProcessId: process.bpmnProcessId, definitionKey: key, irSha256: process.ir.sha256, version, starts });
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
          if (!unchanged) writes.push({ entity: 'form', row: { tenantId, formId: form.id, schema: resource.content, version, formKey, deploymentKey } });
          metadata.push({ ...empty, form: { formId: form.id, version, resourceName: resource.name, tenantId, formKey } });
        }

        const result: DeploymentResult = { deploymentKey, tenantId, deployments: metadata };
        writes.push({ entity: 'deployment', row: { deploymentKey, tenantId, deployments: metadata as unknown as EntityRow<'deployment'>['deployments'] } });
        await store.projections.write(writes);
        return { result, startChanges };
      };
      let written: Awaited<ReturnType<typeof versionAndWrite>> | undefined;
      for (let attempt = 0; !written; attempt++) {
        try {
          written = await versionAndWrite();
        } catch (error) {
          if (attempt >= 4 || !isStoreError(error, 'conflict')) throw error;
        }
      }
      const { result, startChanges } = written;

      // Start events of every deployed process, also an unchanged one (a retried deployment repairs registrations a failed
      // attempt left behind): subscriptions in the store, Schedules in Temporal. Every step is idempotent.
      for (const change of startChanges) {
        const subscriptions: StartSubscription[] = [];
        for (const m of change.starts.message) {
          subscriptions.push({
            kind: 'message',
            name: m.name,
            tenantId,
            bpmnProcessId: change.bpmnProcessId,
            processDefinitionKey: change.definitionKey,
            elementId: m.elementId,
            subscriptionKey: (await store.projections.allocateKeys(1, `start-subscription/${change.definitionKey}/${m.elementId}`)).start,
          });
        }
        for (const s of change.starts.signal) {
          subscriptions.push({
            kind: 'signal',
            name: s.name,
            tenantId,
            bpmnProcessId: change.bpmnProcessId,
            processDefinitionKey: change.definitionKey,
            elementId: s.elementId,
            subscriptionKey: (await store.projections.allocateKeys(1, `start-subscription/${change.definitionKey}/${s.elementId}`)).start,
          });
        }
        await store.correlation.replaceStartSubscriptions(change.bpmnProcessId, tenantId, subscriptions);
        const keep = new Set(change.starts.timer.map((t) => t.elementId));
        for (const startEvent of await schedules.list({ tenantId, bpmnProcessId: change.bpmnProcessId })) {
          if (!keep.has(startEvent)) await schedules.remove({ tenantId, bpmnProcessId: change.bpmnProcessId, startEvent });
        }
        for (const t of change.starts.timer) {
          await schedules.upsert({
            tenantId,
            bpmnProcessId: change.bpmnProcessId,
            startEvent: t.elementId,
            definitionKey: change.definitionKey,
            irSha256: change.irSha256,
            processDefinitionVersion: change.version,
            timer: t.timer,
          });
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
    async definition(processDefinitionKey) {
      const row = (await store.projections.get('processDefinition', processDefinitionKey)) as Record<string, unknown> | undefined;
      if (!row || typeof row.irSha256 !== 'string') return undefined;
      return { irSha256: row.irSha256, bpmnProcessId: String(row.processDefinitionId), processDefinitionVersion: Number(row.version) };
    },
  };
}
