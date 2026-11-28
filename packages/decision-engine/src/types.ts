// Internal bounded decision model. Both front ends (canonical contracts model and DMN 1.5 XML import)
// compile into this shape after profile validation; every engine core evaluates only this shape.
// All data is structured-clone safe (plain objects, strings, booleans, numbers, bigint).

export type ScalarKind = 'boolean' | 'string' | 'enum' | 'integer' | 'money' | 'instant' | 'local-date' | 'time-zone';

export interface FieldType {
  readonly kind: ScalarKind;
  /** Closed string set (enum declarations, DMN allowedValues/inputValues/outputValues). */
  readonly allowed?: ReadonlyArray<string>;
  /** Money columns compare within exactly one currency, fixed by the column's literals. */
  readonly currency?: string;
}

export type Value =
  | { readonly t: 'null' }
  | { readonly t: 'boolean'; readonly v: boolean }
  | { readonly t: 'string'; readonly v: string }
  | { readonly t: 'integer'; readonly v: bigint }
  | { readonly t: 'money'; readonly currency: string; readonly minor: bigint }
  | { readonly t: 'local-date'; readonly v: string }
  | { readonly t: 'instant'; readonly ms: number; readonly iso: string };

export type UnknownPolicy = 'hold' | 'deny' | 'error';

export interface InputDecl {
  /** Unique binding name (canonical input name, or DMN inputData name / dotted component path). */
  readonly name: string;
  /** Location in the submitted fact document. */
  readonly path: ReadonlyArray<string>;
  readonly type: FieldType;
  readonly required: boolean;
  readonly nullable: boolean;
  /** Declared non-permissive route for a missing or null required fact; optional inputs have none (D3). */
  readonly unknown: UnknownPolicy | null;
}

export type Ref = { readonly kind: 'input'; readonly input: string } | { readonly kind: 'decision'; readonly decision: string; readonly output: string | null };

export type Operand = { readonly kind: 'literal'; readonly value: Value } | { readonly kind: 'ref'; readonly ref: Ref };

export type Positive =
  | { readonly op: 'eq'; readonly operand: Operand }
  | { readonly op: 'lt' | 'le' | 'gt' | 'ge'; readonly operand: Operand }
  | { readonly op: 'range'; readonly low: Operand; readonly high: Operand; readonly lowClosed: boolean; readonly highClosed: boolean };

/** A unary-test cell: '-' or a disjunction of positive tests, optionally negated as a whole. */
export type Cell = { readonly kind: 'any' } | { readonly kind: 'tests'; readonly negated: boolean; readonly tests: ReadonlyArray<Positive> };

export interface Column {
  readonly id: string;
  readonly ref: Ref;
  readonly type: FieldType;
}

export interface OutputColumn {
  readonly id: string;
  readonly name: string;
  readonly type: FieldType;
}

export interface Rule {
  readonly id: string;
  readonly cells: ReadonlyArray<Cell>;
  readonly outputs: ReadonlyArray<Operand>;
}

export type HitPolicy = 'UNIQUE' | 'FIRST';

export interface DecisionTable {
  readonly id: string;
  readonly name: string;
  readonly hitPolicy: HitPolicy;
  readonly columns: ReadonlyArray<Column>;
  readonly outputs: ReadonlyArray<OutputColumn>;
  /** DMN single-output tables yield a scalar; canonical tables always yield an object keyed by output id. */
  readonly scalarResult: boolean;
  readonly rules: ReadonlyArray<Rule>;
  /** Default output entries, applied only when no rule matched. */
  readonly defaults: ReadonlyArray<Operand> | null;
  /** Required decision ids (acyclic). */
  readonly requires: ReadonlyArray<string>;
}

export interface EvaluatorPin {
  readonly id: string;
  readonly kind: string;
  readonly version: string;
}

export interface BoundedRelease {
  readonly format: 'rice-flow-bounded-release/1';
  readonly profile: { readonly id: string; readonly configurationVersion: number };
  readonly source: 'canonical' | 'dmn-xml';
  readonly modelId: string;
  /** Evaluator pinned by the model (canonical models); null for imported interchange XML. */
  readonly evaluator: EvaluatorPin | null;
  readonly inputs: ReadonlyArray<InputDecl>;
  readonly decisions: ReadonlyArray<DecisionTable>;
  /** Decision ids in dependency order (dependencies first). */
  readonly order: ReadonlyArray<string>;
}

export type Severity = 'error' | 'warning' | 'info';

export interface Diagnostic {
  readonly code: string;
  readonly severity: Severity;
  readonly message: string;
  readonly decisionId?: string;
  readonly ruleId?: string;
  readonly input?: string;
  readonly path?: ReadonlyArray<string | number>;
  readonly detail?: Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>>;
}

export type DecisionOutcome = 'permit' | 'deny' | 'unknown' | 'conflict' | 'error' | 'require-evidence' | 'hold';

/**
 * decided: one rule selected; default: no rule matched and the reviewed default applied;
 * no-match: nothing matched and no default; conflict: UNIQUE matched more than one rule;
 * unknown: a required fact was missing or null; blocked: a required decision did not decide;
 * error: invalid facts, invalid output, resource or evaluator failure.
 */
export type DecisionStatus = 'decided' | 'default' | 'no-match' | 'conflict' | 'unknown' | 'blocked' | 'error';

export type JsonValue = null | boolean | number | string | { readonly [key: string]: JsonValue };

export interface TraceEntry {
  readonly decisionId: string;
  readonly name: string;
  readonly hitPolicy: HitPolicy;
  readonly status: DecisionStatus;
  readonly matchedRules: ReadonlyArray<string>;
  readonly selectedRule: string | null;
  readonly unknownInputs: ReadonlyArray<string>;
}

export interface EvaluatorIdentity {
  readonly id: string;
  readonly kind: string;
  readonly version: string;
  /** sha256 over the evaluator implementation files loaded by the worker. */
  readonly implementationDigest: string;
}

export interface DecisionResult {
  readonly decisionId: string;
  readonly outcome: DecisionOutcome;
  readonly status: DecisionStatus;
  readonly value: JsonValue | null;
  readonly trace: ReadonlyArray<TraceEntry>;
  readonly diagnostics: ReadonlyArray<Diagnostic>;
  readonly evaluator: EvaluatorIdentity;
  readonly profile: { readonly id: string; readonly configurationVersion: number };
}

/** Result of one table evaluation by an engine core. */
export type TableResult =
  | { readonly status: 'decided'; readonly matchedRules: ReadonlyArray<string>; readonly selectedRule: string; readonly outputs: ReadonlyArray<Value> }
  | { readonly status: 'default'; readonly outputs: ReadonlyArray<Value> }
  | { readonly status: 'no-match' }
  | { readonly status: 'conflict'; readonly matchedRules: ReadonlyArray<string> }
  | { readonly status: 'error'; readonly diagnostics: ReadonlyArray<Diagnostic>; readonly matchedRules?: ReadonlyArray<string> };

/** Column inputs are resolved and validated before a core sees them: never a missing or unknown value. */
export interface TableEnvironment {
  /** Value for a column or reference; 'absent' only for optional facts that were not supplied. */
  readonly resolve: (ref: Ref) => Value | 'absent';
}

export interface TableCore {
  readonly evaluateTable: (release: BoundedRelease, table: DecisionTable, env: TableEnvironment) => TableResult;
}
