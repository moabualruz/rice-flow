// The C2 DMN contract (docs/plans/full-bpmn-dmn-camunda-plan.md, section "C2 DMN"), plus the compiled form the evaluator
// produces. Everything is plain JSON: a CompiledDmn can be stored and evaluated later, in another process or activity.
import type { EvaluatorIdentity, FeelContext, FeelEnvironment, FeelProgram, FeelType, FeelValue } from '@moabualruz/rice-flow-feel';
import type { DmnBuiltinAggregator, DmnDefinitions, DmnHitPolicy } from '@moabualruz/rice-flow-interchange/dmn/types';

export type { DmnDefinitions };

/** Evaluation environment: the FEEL environment without variables (the evaluator builds the scope). */
export type DmnEnvironment = Omit<FeelEnvironment, 'variables'>;

export interface DmnDiagnostic {
  /** A stable code, for example `dmn.unknown-reference` or `feel.syntax`. */
  readonly code: string;
  readonly message: string;
  /** The DMN element the problem belongs to (id, or name when the element has no id). */
  readonly element?: string;
  readonly namespace?: string;
}

export interface DmnDiagnostics {
  readonly kind: 'diagnostics';
  readonly diagnostics: readonly DmnDiagnostic[];
}

/** A compiled set of models: the main model and the models it imports, with every FEEL source precompiled. */
export interface CompiledDmn {
  readonly kind: 'compiledDmn';
  readonly format: 'rice-flow.dmn-compiled/1';
  /** sha256 over the canonical JSON of the main definitions and its imports (in namespace order). */
  readonly sha256: string;
  readonly namespace: string;
  readonly evaluator: EvaluatorIdentity;
  readonly models: Readonly<Record<string, CompiledModel>>;
}

export interface DecisionTrace {
  /** The decision (or decision service) name. */
  readonly id: string;
  readonly result: FeelValue;
  /** Rule ids (or 1-based positions when a rule has no id) of the matched decision table rules. */
  readonly matchedRules: readonly string[];
  readonly errors: readonly string[];
}

export interface DmnResult {
  /** The requested decision's (or every decision service output's) result by name. */
  readonly outputs: Readonly<Record<string, FeelValue>>;
  /** Every decision evaluated, in evaluation order. */
  readonly decisions: readonly DecisionTrace[];
}

export interface DmnEvaluator {
  readonly identity: EvaluatorIdentity;
  compile(defs: DmnDefinitions, imports: readonly DmnDefinitions[]): CompiledDmn | DmnDiagnostics;
  evaluateDecision(model: CompiledDmn, decision: string, input: FeelContext, env: DmnEnvironment): DmnResult;
  /** Select a decision of the main model by XML id and key its output by that id. */
  evaluateDecisionById(model: CompiledDmn, id: string, input: FeelContext, env: DmnEnvironment): DmnResult;
  evaluateService(model: CompiledDmn, service: string, input: FeelContext, env: DmnEnvironment): DmnResult;
  /** Invokes a business knowledge model with its parameters bound from `input` by name. */
  evaluateBkm(model: CompiledDmn, bkm: string, input: FeelContext, env: DmnEnvironment): DmnResult;
}

// ---------------------------------------------------------------------------------------------------------------
// Compiled form.

/** A type: a FEEL type plus the constraints of the item definitions it came from. */
export interface CompiledType {
  readonly type: FeelType;
  /** `allowedValues` (each element of a collection) and `typeConstraint` (the whole value) unary tests. */
  readonly allowedValues?: FeelProgram;
  readonly typeConstraint?: FeelProgram;
  /** For a collection with allowed values, the constraint applies per item. */
  readonly collection?: boolean;
  /** The named base type the constraints refine, when the item definition references one. */
  readonly base?: string;
  /** Item components' constraints by component name. */
  readonly components?: Readonly<Record<string, string>>;
}

export interface CompiledModel {
  readonly namespace: string;
  readonly name: string;
  /** Import prefix to imported namespace (DMN imports only). */
  readonly imports: readonly { readonly prefix: string; readonly namespace: string }[];
  /** Item definitions by name (component types get synthesized names `Parent.component`). */
  readonly types: Readonly<Record<string, CompiledType>>;
  readonly elements: Readonly<Record<string, CompiledElement>>;
  /** Element id by name. */
  readonly byName: Readonly<Record<string, string>>;
}

/** A reference to a DRG element: its namespace and id. */
export interface ElementRef {
  readonly namespace: string;
  readonly id: string;
}

export type CompiledElement =
  | {
      readonly kind: 'inputData';
      readonly id: string;
      readonly name: string;
      readonly typeRef?: string;
    }
  | {
      readonly kind: 'decision';
      readonly id: string;
      readonly name: string;
      readonly typeRef?: string;
      readonly requires: readonly ElementRef[];
      readonly knowledge: readonly ElementRef[];
      readonly logic?: CompiledExpression;
    }
  | {
      readonly kind: 'businessKnowledgeModel';
      readonly id: string;
      readonly name: string;
      readonly typeRef?: string;
      readonly knowledge: readonly ElementRef[];
      readonly logic?: CompiledExpression;
    }
  | {
      readonly kind: 'decisionService';
      readonly id: string;
      readonly name: string;
      readonly typeRef?: string;
      readonly outputs: readonly ElementRef[];
      readonly encapsulated: readonly ElementRef[];
      readonly inputDecisions: readonly ElementRef[];
      readonly inputData: readonly ElementRef[];
    };

export interface CompiledParameter {
  readonly name: string;
  readonly typeRef?: string;
}

export type CompiledExpression =
  | { readonly kind: 'literal'; readonly typeRef?: string; readonly program?: FeelProgram; readonly error?: string }
  | { readonly kind: 'context'; readonly typeRef?: string; readonly entries: readonly { readonly name?: string; readonly typeRef?: string; readonly value?: CompiledExpression }[] }
  | {
      readonly kind: 'decisionTable';
      readonly typeRef?: string;
      readonly hitPolicy: DmnHitPolicy;
      readonly aggregation?: DmnBuiltinAggregator;
      readonly inputs: readonly { readonly expression?: CompiledExpression; readonly allowedValues?: FeelProgram; readonly typeRef?: string }[];
      readonly outputs: readonly {
        readonly name?: string;
        readonly typeRef?: string;
        readonly allowedValues?: FeelProgram;
        /** The output values as a list program, for PRIORITY and OUTPUT ORDER. */
        readonly priorities?: FeelProgram;
        readonly defaultValue?: CompiledExpression;
      }[];
      readonly rules: readonly { readonly id: string; readonly inputs: readonly (FeelProgram | null)[]; readonly outputs: readonly CompiledExpression[] }[];
    }
  | {
      readonly kind: 'invocation';
      readonly typeRef?: string;
      readonly function?: CompiledExpression;
      readonly bindings: readonly { readonly name: string; readonly value?: CompiledExpression }[];
    }
  | { readonly kind: 'list'; readonly typeRef?: string; readonly items: readonly CompiledExpression[] }
  | { readonly kind: 'relation'; readonly typeRef?: string; readonly columns: readonly string[]; readonly rows: readonly (readonly CompiledExpression[])[] }
  | {
      readonly kind: 'function';
      readonly typeRef?: string;
      readonly functionKind: 'FEEL' | 'Java' | 'PMML';
      readonly parameters: readonly CompiledParameter[];
      readonly body?: CompiledExpression;
    }
  | { readonly kind: 'conditional'; readonly typeRef?: string; readonly if: CompiledExpression; readonly then: CompiledExpression; readonly else: CompiledExpression }
  | { readonly kind: 'filter'; readonly typeRef?: string; readonly in: CompiledExpression; readonly match: CompiledExpression }
  | { readonly kind: 'for'; readonly typeRef?: string; readonly variable: string; readonly in: CompiledExpression; readonly return: CompiledExpression }
  | { readonly kind: 'some' | 'every'; readonly typeRef?: string; readonly variable: string; readonly in: CompiledExpression; readonly satisfies: CompiledExpression };

export type { FeelValue };
