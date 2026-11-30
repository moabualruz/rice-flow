// The dialect neutral result of reading Camunda extensions: one fragment per BPMN element id, holding exactly the C3 IR
// fields the extensions and the dialect's expression language decide. The IR compiler (packages/bpmn) merges fragments
// into the elements it compiles from the base BPMN tree; export writes fragments back as dialect extensions.

import type { DecisionBinding, FeelScript, IoMapping, IrAdHoc, IrExpression, IrListener, JobBinding, LoopSpec, ResourceBinding, UserTaskBinding } from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import type { ConversionDiagnostic } from './diagnostics.js';
import type { Dialect, ModdleElement } from './moddle.js';

/** Base BPMN expression sites whose text the dialect's expression language decides. */
export type ExpressionSite =
  | 'condition'
  | 'timeDate'
  | 'timeDuration'
  | 'timeCycle'
  | 'loopCardinality'
  | 'completionCondition'
  | 'activationCondition'
  | 'name'
  | 'errorCode'
  | 'escalationCode';

export interface CalledElementFragment {
  readonly element: IrExpression;
  readonly binding: ResourceBinding;
  readonly propagate: { readonly toChild: boolean; readonly toParent: boolean };
}

export interface ElementFragment {
  readonly element: string;
  readonly bpmnType: string;
  binding?: JobBinding | UserTaskBinding | DecisionBinding | FeelScript;
  io?: IoMapping;
  loop?: LoopSpec;
  called?: CalledElementFragment;
  correlationKey?: IrExpression;
  listeners?: IrListener[];
  async?: { readonly before: boolean; readonly after: boolean };
  adHoc?: IrAdHoc;
  conditionalFilter?: { readonly variables?: readonly string[]; readonly events?: readonly string[] };
  expressions?: Partial<Record<ExpressionSite, IrExpression>>;
  extensions?: Record<string, Json>;
}

export interface IngestResult {
  readonly dialect: Dialect;
  readonly definitions: ModdleElement;
  readonly fragments: ReadonlyMap<string, ElementFragment>;
  readonly diagnostics: readonly ConversionDiagnostic[];
}

export type BindingKind = 'job' | 'decision' | 'script' | 'userTask';

export function bindingKind(binding: NonNullable<ElementFragment['binding']>): BindingKind {
  return binding.kind === 'feelScript' ? 'script' : binding.kind;
}
