// Type-only shim of plan contract C3 (rice-flow-bpmn, schema `rice-flow.bpmn-ir/1`) and its supporting types. It mirrors
// docs/plans/full-bpmn-dmn-camunda-plan.md and is replaced by imports from the bpmn package once that package lands.
import type { EvaluatorIdentity, FeelProgram, Json } from '@moabualruz/rice-flow-feel';

export type IrExpression = FeelProgram | string;

export interface IoParameter {
  readonly target: string;
  readonly source?: IrExpression;
}

export interface IoMapping {
  readonly inputs: readonly IoParameter[];
  readonly outputs: readonly IoParameter[];
  readonly propagateAll?: { readonly toChild: boolean; readonly toParent: boolean };
}

export type ResourceBinding =
  | { readonly mode: 'latest' | 'deployment' }
  | { readonly mode: 'versionTag'; readonly versionTag: string }
  | { readonly mode: 'version'; readonly version: number };

export interface FormReference {
  readonly kind: 'formId' | 'formKey' | 'externalReference';
  readonly value: IrExpression;
  readonly binding?: ResourceBinding;
}

export interface JobBinding {
  readonly mode: 'job' | 'native';
  readonly type: IrExpression;
  readonly retries: number | FeelProgram;
  readonly headers: Readonly<Record<string, string>>;
  readonly taskQueue?: string;
}

export interface UserTaskBinding {
  readonly form?: FormReference;
  readonly assignee?: IrExpression;
  readonly candidateUsers?: IrExpression;
  readonly candidateGroups?: IrExpression;
  readonly dueDate?: IrExpression;
  readonly followUpDate?: IrExpression;
  readonly priority?: IrExpression;
  readonly headers: Readonly<Record<string, string>>;
}

export interface DecisionBinding {
  readonly decisionId: IrExpression;
  readonly resultVariable: string;
  readonly binding: ResourceBinding;
}

export interface FeelScript {
  readonly expression: FeelProgram;
  readonly resultVariable: string;
}

export type LoopSpec =
  | {
      readonly kind: 'multiInstance';
      readonly sequential: boolean;
      readonly cardinality?: FeelProgram;
      readonly inputCollection?: FeelProgram;
      readonly inputElement?: string;
      readonly outputCollection?: string;
      readonly outputElement?: FeelProgram;
      readonly completionCondition?: FeelProgram;
    }
  | { readonly kind: 'standard'; readonly condition?: FeelProgram; readonly testBefore: boolean; readonly maximum?: number };

export type IrListenerEvent = 'start' | 'end' | 'creating' | 'assigning' | 'updating' | 'completing' | 'canceling';

export interface IrListener {
  readonly event: IrListenerEvent;
  readonly job: JobBinding;
}

export type IrEventDefinition =
  | { readonly type: 'none' | 'cancel' | 'terminate' }
  | { readonly type: 'message'; readonly message?: string; readonly correlationKey?: FeelProgram }
  | { readonly type: 'signal'; readonly signal?: string }
  | { readonly type: 'timer'; readonly timer: { readonly kind: 'date' | 'duration' | 'cycle'; readonly value: IrExpression } }
  | { readonly type: 'error'; readonly error?: string }
  | { readonly type: 'escalation'; readonly escalation?: string }
  | { readonly type: 'compensation'; readonly activity?: string; readonly waitForCompletion: boolean }
  | { readonly type: 'conditional'; readonly condition: FeelProgram; readonly variables?: readonly string[] }
  | { readonly type: 'link'; readonly name: string }
  | { readonly type: 'multiple' | 'parallelMultiple'; readonly definitions: readonly IrEventDefinition[] };

interface IrElementCommon {
  readonly id: string;
  readonly scope: string;
  readonly listeners?: readonly IrListener[];
  readonly extensions?: Readonly<Record<string, Json>>;
}

export type IrTaskType = 'service' | 'send' | 'receive' | 'user' | 'manual' | 'script' | 'businessRule' | 'none';

export type IrElement =
  | (IrElementCommon & {
      readonly kind: 'startEvent' | 'endEvent' | 'intermediateCatch' | 'intermediateThrow' | 'boundaryEvent';
      readonly event: IrEventDefinition;
      readonly interrupting?: boolean;
      readonly attachedTo?: string;
    })
  | (IrElementCommon & {
      readonly kind: 'task';
      readonly taskType: IrTaskType;
      readonly binding?: JobBinding | UserTaskBinding | DecisionBinding | FeelScript;
      readonly io: IoMapping;
      readonly loop?: LoopSpec;
      readonly compensation?: string;
      readonly async?: { readonly before: boolean; readonly after: boolean };
    })
  | (IrElementCommon & {
      readonly kind: 'gateway';
      readonly gatewayType: 'exclusive' | 'parallel' | 'inclusive' | 'complex' | 'eventBased';
      readonly activation?: FeelProgram;
      readonly instantiate?: boolean;
      readonly default?: string;
    })
  | (IrElementCommon & {
      readonly kind: 'subProcess';
      readonly inner: string;
      readonly triggeredByEvent: boolean;
      readonly transaction: boolean;
      readonly loop?: LoopSpec;
    })
  | (IrElementCommon & {
      readonly kind: 'callActivity';
      readonly called: IrExpression;
      readonly binding: 'latest' | 'deployment' | 'version' | { readonly mode: 'versionTag'; readonly versionTag: string };
      readonly propagate: IoMapping;
      readonly loop?: LoopSpec;
    });

export interface IrFlow {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly condition?: FeelProgram;
  readonly isDefault: boolean;
}

export interface IrScope {
  readonly id: string;
  readonly kind: string;
  readonly parent?: string;
}

export type SourceFormat = 'bpmn' | 'camunda7' | 'camunda8';

export interface BpmnIr {
  readonly schema: 'rice-flow.bpmn-ir/1';
  readonly sha256: string;
  readonly bpmnProcessId: string;
  readonly feel: EvaluatorIdentity;
  readonly elements: readonly IrElement[];
  readonly flows: readonly IrFlow[];
  readonly scopes: readonly IrScope[];
  readonly messages: readonly unknown[];
  readonly signals: readonly unknown[];
  readonly errors: readonly unknown[];
  readonly escalations: readonly unknown[];
  readonly collaboration?: unknown;
  readonly source: { readonly format: SourceFormat; readonly resourceSha256: string };
}
