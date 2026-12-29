// Linked Camunda forms: the start form of a process and the form of a user task, resolved to a deployed form key.
//
// A reference names a form id with a binding (`latest`, `deployment`, `versionTag`), a form key, or an external
// reference. Only linked forms resolve (Camunda's form endpoints return linked forms only); embedded and external forms
// resolve to nothing, which the API answers as "no form" (204).
import type { BpmnIr } from '@moabualruz/rice-flow-bpmn';
import { type RiceFlowStore, searchAll } from '@moabualruz/rice-flow-store';
import { deploymentMembers } from './membership.js';

export interface FormRef {
  readonly kind: 'formId' | 'formKey' | 'externalReference';
  readonly value: string;
  readonly binding?:
    | { readonly mode: 'latest' | 'deployment' }
    | { readonly mode: 'versionTag'; readonly versionTag: string }
    | { readonly mode: 'version'; readonly version: number };
}

/** The start form a process's none start event links (`zeebe:formDefinition`, kept as start event extension data). */
export function startFormOf(ir: BpmnIr): FormRef | undefined {
  const scope = ir.scopes.find((s) => s.kind === 'process');
  for (const element of ir.elements) {
    if (element.kind !== 'startEvent' || element.scope !== scope?.id) continue;
    const form = (element.extensions as Record<string, Record<string, unknown>> | undefined)?.startForm;
    if (!form) continue;
    if (typeof form.formId === 'string' && form.formId) {
      const mode = form.bindingType === 'deployment' ? 'deployment' : form.bindingType === 'versionTag' ? 'versionTag' : 'latest';
      return {
        kind: 'formId',
        value: form.formId,
        binding: mode === 'versionTag' ? { mode, versionTag: String(form.versionTag ?? '') } : { mode },
      };
    }
    if (typeof form.formKey === 'string' && form.formKey) return { kind: 'formKey', value: form.formKey };
    if (typeof form.externalReference === 'string' && form.externalReference) return { kind: 'externalReference', value: form.externalReference };
  }
  return undefined;
}

/**
 * The key of the deployed form a reference links, for a definition deployed in `deploymentKey`. A form key is used as is
 * when it names a deployed form (embedded `camunda-forms:bpmn:` keys do not).
 */
export async function resolveFormKey(store: RiceFlowStore, ref: FormRef | undefined, tenantId: string, deploymentKey: string | null): Promise<string | undefined> {
  if (!ref) return undefined;
  if (ref.kind === 'formKey') return (await store.projections.get('form', ref.value)) ? ref.value : undefined;
  if (ref.kind !== 'formId') return undefined;
  const binding = ref.binding ?? { mode: 'latest' };
  if (binding.mode === 'latest') return (await store.projections.latestVersion('form', ref.value, tenantId))?.formKey;
  if (binding.mode === 'deployment') {
    const members = await deploymentMembers(store, tenantId, deploymentKey);
    if (members) {
      const key = members.find((m) => m.form?.formId === ref.value)?.form?.formKey;
      const form = key && (await store.projections.get('form', key));
      return form && form.tenantId === tenantId && form.formId === ref.value ? form.formKey : undefined;
    }
  }
  const filter: Record<string, unknown> = { formId: ref.value, tenantId };
  if (binding.mode === 'version') filter.version = binding.version;
  for await (const item of searchAll(store.projections, 'form', { filter, sort: [{ field: 'version', order: 'DESC' }], pageSize: 1000 })) {
    const row = (await store.projections.get('form', String(item.formKey))) as Record<string, unknown> | undefined;
    if (!row) continue;
    if (binding.mode === 'deployment' && row.deploymentKey !== deploymentKey) continue;
    if (binding.mode === 'versionTag' && row.versionTag !== binding.versionTag) continue;
    return String(row.formKey);
  }
  return undefined;
}
