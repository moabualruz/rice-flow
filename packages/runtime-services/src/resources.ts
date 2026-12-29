// Deployed resources as the Camunda `/v2` API reads and deletes them: forms (by key, the start form of a process, the
// form of a user task), generic resources (metadata, text content, binary content), and resource deletion.
//
// Deletion follows Camunda 8.10: a form or generic resource is removed at once; a decision requirements definition is
// removed with its decisions; a process definition stops starting (its start subscriptions and timer start Schedules
// go) and, while instances still run, stays `DRAINING` until the last one ends, then is removed. A repeated deletion of a
// draining definition is accepted and changes nothing. `deleteHistory` is the batch operation service's work (plan item
// 3): requested here, it is refused until that service lands.
import type { BpmnIr } from '@moabualruz/rice-flow-bpmn';
import { type EntityRow, type RiceFlowStore, type RowWrite, StoreError } from '@moabualruz/rice-flow-store';
import type { DeploymentService } from './deployment.js';
import { type FormRef, resolveFormKey, startFormOf } from './forms.js';

/** The Camunda form item (`GET /v2/forms/{formKey}`), fields in documented order. */
export interface FormItem {
  readonly tenantId: string;
  readonly formId: string;
  readonly schema: string;
  readonly version: number;
  readonly formKey: string;
}

/** The Camunda resource item (`GET /v2/resources/{resourceKey}`), fields in documented order. */
export interface ResourceItem {
  readonly resourceName: string;
  readonly version: number;
  readonly versionTag: string | null;
  readonly resourceId: string;
  readonly tenantId: string;
  readonly resourceKey: string;
}

export interface DeleteResult {
  readonly resourceKey: string;
  readonly batchOperation: null;
}

export interface ResourceService {
  form(formKey: string): Promise<FormItem>;
  /** Undefined when the process exists but links no deployed form (the API answers 204). */
  startForm(processDefinitionKey: string): Promise<FormItem | undefined>;
  /** Undefined when the user task exists but links no deployed form (the API answers 204). */
  userTaskForm(userTaskKey: string): Promise<FormItem | undefined>;
  resource(resourceKey: string): Promise<ResourceItem>;
  /** The resource's content as deployed. */
  content(resourceKey: string): Promise<string>;
  deleteResource(resourceKey: string, options?: { readonly deleteHistory?: boolean }): Promise<DeleteResult>;
  /** Called when a process instance ends: removes its definition once it is draining and no instance runs. */
  instanceEnded(processDefinitionKey: string): Promise<void>;
}

const notFound = (what: string, key: string): never => {
  throw new StoreError('not-found', `${what} with key ${key} not found`);
};

const formItem = (row: Record<string, unknown>): FormItem => ({
  tenantId: String(row.tenantId),
  formId: String(row.formId),
  schema: String(row.schema),
  version: Number(row.version),
  formKey: String(row.formKey),
});

export function createResourceService(options: { readonly store: RiceFlowStore; readonly deployments: Pick<DeploymentService, 'reconcileStarts'> }): ResourceService {
  const { store, deployments } = options;
  const row = async (entity: Parameters<RiceFlowStore['projections']['get']>[0], key: string) => (await store.projections.get(entity, key)) as Record<string, unknown> | undefined;

  /** Instances that have not ended; a suspended one still needs its definition. */
  async function openInstances(processDefinitionKey: string): Promise<number> {
    const page = await store.projections.search('processInstance', { filter: { processDefinitionKey, state: { $in: ['ACTIVE', 'SUSPENDED'] } }, page: { limit: 1 } });
    return page.page.totalItems;
  }

  async function formFor(ref: FormRef | undefined, tenantId: string, deploymentKey: string | null): Promise<FormItem | undefined> {
    const key = await resolveFormKey(store, ref, tenantId, deploymentKey);
    if (!key) return undefined;
    const form = await row('form', key);
    return form ? formItem(form) : undefined;
  }

  return {
    async form(formKey) {
      const form = await row('form', formKey);
      return form ? formItem(form) : notFound('Form', formKey);
    },
    async startForm(processDefinitionKey) {
      const definition = await row('processDefinition', processDefinitionKey);
      if (!definition) return notFound('Process definition', processDefinitionKey);
      const ir = definition.ir as BpmnIr | undefined;
      return ir ? formFor(startFormOf(ir), String(definition.tenantId), (definition.deploymentKey as string | null) ?? null) : undefined;
    },
    async userTaskForm(userTaskKey) {
      const task = await row('userTask', userTaskKey);
      if (!task) return notFound('User task', userTaskKey);
      const formKey = task.formKey as string | null;
      if (!formKey) return undefined;
      const form = await row('form', formKey);
      return form ? formItem(form) : undefined;
    },
    async resource(resourceKey) {
      const resource = await row('resource', resourceKey);
      if (!resource) return notFound('Resource', resourceKey);
      return {
        resourceName: String(resource.resourceName),
        version: Number(resource.version),
        versionTag: (resource.versionTag as string | null) ?? null,
        resourceId: String(resource.resourceId),
        tenantId: String(resource.tenantId),
        resourceKey: String(resource.resourceKey),
      };
    },
    async content(resourceKey) {
      const resource = await row('resource', resourceKey);
      if (!resource) return notFound('Resource', resourceKey);
      return String(resource.content ?? '');
    },
    async deleteResource(resourceKey, deleteOptions = {}) {
      if (deleteOptions.deleteHistory) throw new StoreError('unsupported', 'history deletion needs the batch operation service');
      const definition = await row('processDefinition', resourceKey);
      if (definition) {
        if (definition.state === 'DRAINING') return { resourceKey, batchOperation: null };
        if ((await openInstances(resourceKey)) > 0) {
          await store.projections.write([{ entity: 'processDefinition', row: { ...definition, state: 'DRAINING' } as EntityRow<'processDefinition'> }]);
        } else {
          await store.projections.write([{ entity: 'processDefinition', key: resourceKey, delete: true }]);
        }
        // The definition stops starting: the highest remaining active version owns the start events again (or none).
        await deployments.reconcileStarts(String(definition.processDefinitionId), String(definition.tenantId));
        return { resourceKey, batchOperation: null };
      }
      const drg = await row('decisionRequirements', resourceKey);
      if (drg) {
        const decisions = await store.projections.search('decisionDefinition', { filter: { decisionRequirementsKey: resourceKey }, page: { limit: 10_000 } });
        await store.projections.write([
          ...decisions.items.map((d) => ({ entity: 'decisionDefinition' as const, key: String((d as Record<string, unknown>).decisionDefinitionKey), delete: true as const })),
          { entity: 'decisionRequirements', key: resourceKey, delete: true },
        ]);
        return { resourceKey, batchOperation: null };
      }
      for (const entity of ['form', 'resource'] as const) {
        if (await row(entity, resourceKey)) {
          await store.projections.write([{ entity, key: resourceKey, delete: true } as RowWrite]);
          return { resourceKey, batchOperation: null };
        }
      }
      return notFound('Resource', resourceKey);
    },
    async instanceEnded(processDefinitionKey) {
      const definition = await row('processDefinition', processDefinitionKey);
      if (definition?.state !== 'DRAINING') return;
      if ((await openInstances(processDefinitionKey)) === 0) await store.projections.write([{ entity: 'processDefinition', key: processDefinitionKey, delete: true }]);
    },
  };
}
