// The C1 FEEL contract (docs/plans/full-bpmn-dmn-camunda-plan.md, section "C1 FEEL"). Every type here is data or an
// interface: dependents (DMN, the BPMN IR compiler, the token engine, the Camunda converters) compile against these
// names from the first commit. Values are immutable; evaluation never reads host time, locale or random state.

/** JSON as stored by the IR, the projection store and the API. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** Pins the exact evaluator a compiled program was produced by and must be evaluated with. */
export interface EvaluatorIdentity {
  readonly id: string;
  readonly version: string;
  /** sha256 (lowercase hex) over the evaluator's semantic implementation identity. */
  readonly implementationDigest: string;
}

/** Every FEEL value. `null`, booleans and strings are the plain JavaScript values. */
export type FeelValue =
  | null
  | boolean
  | string
  | FeelNumber
  | FeelDate
  | FeelTime
  | FeelDateTime
  | FeelDaysTimeDuration
  | FeelYearsMonthsDuration
  | FeelRange
  | FeelList
  | FeelContext
  | FeelFunction;

/**
 * A FEEL number with IEEE 754 decimal128 semantics (34 significant digits, round half even). `decimal` is the canonical
 * decimal string: an optional minus sign, digits, an optional fraction without trailing zeros, and an exponent
 * (`1E+6144`) only when plain notation would exceed the decimal128 coefficient.
 */
export interface FeelNumber {
  readonly kind: 'number';
  readonly decimal: string;
}

/** A proleptic Gregorian calendar date. `year` ranges over -999999999..999999999. */
export interface FeelDate {
  readonly kind: 'date';
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Wall clock fields shared by time and date and time values. */
export interface FeelClock {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** 0..999999999 */
  readonly nanosecond: number;
  /** A fixed UTC offset in seconds, or null when the value is local or carries a zone. */
  readonly offsetSeconds: number | null;
  /** An IANA time zone id (`Europe/Paris`), or null. */
  readonly zone: string | null;
}

export interface FeelTime extends FeelClock {
  readonly kind: 'time';
}

export interface FeelDateTime extends FeelClock {
  readonly kind: 'dateTime';
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** A days and time duration. `seconds` is a signed exact decimal string with at most nine fraction digits. */
export interface FeelDaysTimeDuration {
  readonly kind: 'daysTimeDuration';
  readonly seconds: string;
}

/** A years and months duration as a signed total number of months. */
export interface FeelYearsMonthsDuration {
  readonly kind: 'yearsMonthsDuration';
  readonly months: number;
}

/**
 * A range. An unbounded side has `start` or `end` undefined and is never included (the unary comparison `< 10` is the
 * range with an undefined start and an excluded end of 10). A null endpoint is a bound whose value is null, so tests
 * against it are null (`5 in (null..10]` is null).
 */
export interface FeelRange {
  readonly kind: 'range';
  readonly start: FeelValue | undefined;
  readonly end: FeelValue | undefined;
  readonly startIncluded: boolean;
  readonly endIncluded: boolean;
  /**
   * Set for the unary comparison values `= e` and `!= e` (start and end both e, included). `= e` matches values equal
   * to e and `!= e` the others; neither equals an interval.
   */
  readonly operator?: '=' | '!=';
}

export interface FeelList {
  readonly kind: 'list';
  readonly items: readonly FeelValue[];
}

/** An ordered FEEL context; keys keep insertion order. */
export interface FeelContext {
  readonly kind: 'context';
  readonly entries: ReadonlyMap<string, FeelValue>;
}

/** A serializable FEEL type, as used by `instance of`, function parameters and item definition coercion. */
export type FeelType =
  | { readonly kind: 'any' }
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'string' }
  | { readonly kind: 'number' }
  | { readonly kind: 'date' }
  | { readonly kind: 'time' }
  | { readonly kind: 'dateTime' }
  | { readonly kind: 'daysTimeDuration' }
  | { readonly kind: 'yearsMonthsDuration' }
  | { readonly kind: 'list'; readonly item: FeelType }
  | { readonly kind: 'range'; readonly item: FeelType }
  | { readonly kind: 'context'; readonly fields: readonly { readonly name: string; readonly type: FeelType }[] }
  /** `parameters` is absent for the bare `function` type, which every function value conforms to. */
  | { readonly kind: 'function'; readonly parameters?: readonly FeelType[]; readonly result: FeelType }
  /** A named type the host resolves through `FeelEnvironment.types` (a DMN item definition). */
  | { readonly kind: 'named'; readonly name: string };

export interface FeelParameter {
  readonly name: string;
  readonly type?: FeelType;
}

/** A function value. Built-ins, FEEL function definitions, DMN business knowledge models and external functions. */
export interface FeelFunction {
  readonly kind: 'function';
  readonly name?: string;
  readonly parameters: readonly FeelParameter[];
  /** True when the function takes a variable number of trailing arguments (built-ins such as `max`). */
  readonly variadic?: boolean;
  /** Invokes the function with positional arguments already bound to `parameters`. */
  invoke(args: readonly FeelValue[], context: FeelInvocationContext): FeelValue;
}

/** What a function sees when it runs: the environment and a sink for warnings. */
export interface FeelInvocationContext {
  readonly env: FeelEnvironment;
  warn(warning: FeelWarning): void;
}

/** An external function implementation (`function(...) external { java: {...} }`). */
export type ExternalFunction = (args: readonly FeelValue[]) => FeelValue;

/** Resolves an external function definition context (for example `{ java: { class: ..., method signature: ... } }`). */
export interface ExternalFunctionRegistry {
  resolve(definition: FeelContext): ExternalFunction | undefined;
}

/** Resolves named types (DMN item definitions) for `instance of` and typed parameters. */
export interface FeelTypeRegistry {
  resolve(name: string): FeelType | undefined;
  /** True when `value` conforms to the named type, including its allowed values and type constraints. */
  isInstance?(name: string, value: FeelValue): boolean;
}

export interface FeelLimits {
  /** Maximum evaluation steps (AST node visits and iteration steps) for one evaluation. */
  readonly maxSteps: number;
  /** Maximum length of any list or string a single operation may produce. */
  readonly maxListLength: number;
  /** Maximum nesting depth of evaluation (recursion through functions included). */
  readonly maxDepth: number;
}

export interface FeelEnvironment {
  readonly variables: FeelContext;
  /** Injected current instant; workflow time inside Temporal. Drives `now()` and `today()`. */
  readonly now: FeelDateTime;
  readonly externalFunctions?: ExternalFunctionRegistry;
  readonly types?: FeelTypeRegistry;
  readonly limits: FeelLimits;
}

/** A compiled program. Serializable: the AST is plain JSON, so the IR can store it. */
export interface FeelProgram {
  readonly kind: 'expression' | 'unaryTests';
  readonly ast: Json;
  readonly source: string;
  readonly evaluator: EvaluatorIdentity;
}

export interface FeelDiagnostic {
  /** A stable code, for example `feel.syntax`. */
  readonly code: string;
  readonly message: string;
  /** Source offsets (UTF-16 code units), half open. */
  readonly from: number;
  readonly to: number;
}

export interface FeelDiagnostics {
  readonly kind: 'diagnostics';
  readonly diagnostics: readonly FeelDiagnostic[];
}

/** A runtime warning. FEEL semantic errors evaluate to null and add a warning; they never throw. */
export interface FeelWarning {
  readonly code: string;
  readonly message: string;
}

export interface FeelResult {
  readonly value: FeelValue;
  readonly warnings: readonly FeelWarning[];
  /** Set when evaluation was aborted (a limit was exceeded); `value` is then null. */
  readonly failure?: FeelWarning;
}

export interface FeelEvaluator {
  readonly identity: EvaluatorIdentity;
  /** Compiles an expression. `names` lists the names in scope, so names with spaces or operator characters parse. */
  compileExpression(source: string, names: readonly string[]): FeelProgram | FeelDiagnostics;
  /** Compiles unary tests (decision table input entries, `?` bound to the input value). */
  compileUnaryTests(source: string, names: readonly string[]): FeelProgram | FeelDiagnostics;
  /** Evaluates a program. Unary tests receive the tested value as `input` and return a boolean (or null). */
  evaluate(program: FeelProgram, env: FeelEnvironment, input?: FeelValue): FeelResult;
}
