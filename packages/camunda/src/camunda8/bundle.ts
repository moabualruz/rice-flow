// A Camunda 8 deployment bundle as the `/v2/deployments` multipart upload carries it: `.bpmn` processes, `.dmn` decisions,
// `.form` Camunda Forms JSON and any other resource. The bundle is checked the way Camunda checks a deployment: unique
// process, decision and form ids across the bundle, and `deployment` bindings that resolve inside it.

import type { DecisionBinding, IrExpression, ResourceBinding, UserTaskBinding } from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import { type ConversionDiagnostic, Diagnostics } from '../diagnostics.js';
import type { FeelCompiler } from '../feel.js';
import { bindingKind, type IngestResult } from '../fragment.js';
import { many, str } from '../moddle-util.js';
import { ingestCamunda8 } from './ingest.js';

export interface DeploymentResource {
  readonly name: string;
  readonly content: string | Uint8Array;
}

export type ResourceKind = 'bpmn' | 'dmn' | 'form' | 'other';

export interface BundleProcess {
  readonly resource: string;
  readonly processIds: readonly string[];
  readonly ingest: IngestResult;
}

export interface BundleForm {
  readonly resource: string;
  readonly formId: string;
  readonly schema: Json;
}

export interface BundleDecisions {
  readonly resource: string;
  readonly decisionIds: readonly string[];
  readonly xml: string;
}

export interface Camunda8Bundle {
  readonly processes: readonly BundleProcess[];
  readonly decisions: readonly BundleDecisions[];
  readonly forms: readonly BundleForm[];
  readonly other: readonly DeploymentResource[];
  readonly diagnostics: readonly ConversionDiagnostic[];
}

export function resourceKind(name: string): ResourceKind {
  const lower = name.toLowerCase();
  if (lower.endsWith('.bpmn') || lower.endsWith('.bpmn20.xml')) return 'bpmn';
  if (lower.endsWith('.dmn') || lower.endsWith('.dmn11.xml')) return 'dmn';
  if (lower.endsWith('.form')) return 'form';
  return 'other';
}

const text = (content: string | Uint8Array) => (typeof content === 'string' ? content : new TextDecoder('utf-8', { fatal: true }).decode(content));

// DMN is parsed by the interchange package at deploy time; the bundle only needs the decision ids for its binding checks.
export function dmnDecisionIds(xml: string): string[] {
  return [...xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?decision\b[^>]*?\bid\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
}

export async function readCamunda8Bundle(resources: readonly DeploymentResource[], options: { readonly feel: FeelCompiler }): Promise<Camunda8Bundle> {
  return readBundle(resources, (xml) => ingestCamunda8(xml, options));
}

/** The dialect neutral bundle reader: `ingest` reads each BPMN resource (Camunda 8 or Camunda 7). */
export async function readBundle(resources: readonly DeploymentResource[], ingestBpmn: (xml: string) => Promise<IngestResult>): Promise<Camunda8Bundle> {
  const diagnostics = new Diagnostics();
  const processes: BundleProcess[] = [];
  const decisions: BundleDecisions[] = [];
  const forms: BundleForm[] = [];
  const other: DeploymentResource[] = [];
  const names = new Set<string>();

  for (const resource of resources) {
    if (names.has(resource.name)) diagnostics.error('bundle.duplicate-resource', `resource ${resource.name} appears more than once`);
    names.add(resource.name);
    const kind = resourceKind(resource.name);
    if (kind === 'other') {
      other.push(resource);
      continue;
    }
    let source: string;
    try {
      source = text(resource.content);
    } catch {
      diagnostics.error('bundle.not-utf8', `resource ${resource.name} is not UTF-8 text`);
      continue;
    }
    if (kind === 'bpmn') {
      let ingest: IngestResult;
      try {
        ingest = await ingestBpmn(source);
      } catch (error) {
        diagnostics.error('bundle.xml-invalid', `${resource.name}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        continue;
      }
      for (const d of ingest.diagnostics) diagnostics.report({ ...d, message: `${resource.name}: ${d.message}` });
      const processIds = many(ingest.definitions, 'rootElements')
        .filter((e) => e.$type === 'bpmn:Process')
        .map((e) => str(e, 'id') ?? '');
      processes.push({ resource: resource.name, processIds, ingest });
    } else if (kind === 'dmn') {
      decisions.push({ resource: resource.name, decisionIds: dmnDecisionIds(source), xml: source });
    } else {
      let schema: Json;
      try {
        schema = JSON.parse(source) as Json;
      } catch {
        diagnostics.error('bundle.form-invalid', `form ${resource.name} is not JSON`);
        continue;
      }
      const formId = schema && typeof schema === 'object' && !Array.isArray(schema) ? (schema as { readonly [key: string]: Json }).id : undefined;
      if (typeof formId !== 'string' || !formId) {
        diagnostics.error('bundle.form-id-missing', `form ${resource.name} has no string id`);
        continue;
      }
      forms.push({ resource: resource.name, formId, schema });
    }
  }

  unique(
    diagnostics,
    'bundle.duplicate-process-id',
    'process',
    processes.flatMap((p) => p.processIds),
  );
  unique(
    diagnostics,
    'bundle.duplicate-decision-id',
    'decision',
    decisions.flatMap((d) => d.decisionIds),
  );
  unique(
    diagnostics,
    'bundle.duplicate-form-id',
    'form',
    forms.map((f) => f.formId),
  );

  const known = {
    process: new Set(processes.flatMap((p) => p.processIds)),
    decision: new Set(decisions.flatMap((d) => d.decisionIds)),
    form: new Set(forms.map((f) => f.formId)),
  };
  for (const process of processes) {
    for (const fragment of process.ingest.fragments.values()) {
      const check = (kind: keyof typeof known, ref: IrExpression, binding: ResourceBinding) => {
        if (typeof ref !== 'string' || binding.mode !== 'deployment' || known[kind].has(ref)) return;
        diagnostics.error('bundle.unresolved-deployment-binding', `${process.resource}: ${kind} ${ref} is bound to this deployment but is not in it`, fragment.element);
      };
      const binding = fragment.binding;
      const kind = binding && bindingKind(binding);
      if (kind === 'decision') check('decision', (binding as DecisionBinding).decisionId, (binding as DecisionBinding).binding);
      if (kind === 'userTask') {
        const form = (binding as UserTaskBinding).form;
        if (form?.kind === 'formId' && form.binding) check('form', form.value, form.binding);
        if (form?.kind === 'formKey' && typeof form.value === 'string' && form.value.startsWith('camunda-forms:bpmn:')) {
          const embedded = form.value.slice('camunda-forms:bpmn:'.length);
          const declared = [...process.ingest.fragments.values()].some((f) => {
            const forms = f.extensions?.userTaskForms;
            return !!forms && typeof forms === 'object' && embedded in (forms as Record<string, Json>);
          });
          if (!declared) diagnostics.error('bundle.embedded-form-missing', `${process.resource}: embedded form ${embedded} is not declared`, fragment.element);
        }
      }
      if (fragment.called) check('process', fragment.called.element, fragment.called.binding);
    }
  }
  return { processes, decisions, forms, other, diagnostics: diagnostics.list };
}

function unique(diagnostics: Diagnostics, code: string, kind: string, ids: readonly string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) diagnostics.error(code, `${kind} id ${id} appears in more than one resource of the bundle`);
    seen.add(id);
  }
}
