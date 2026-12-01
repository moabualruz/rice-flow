// The JUEL contract (docs/plans/full-bpmn-dmn-camunda-plan.md, section "C10 JUEL"): Jakarta Expression Language 2.2 as
// Camunda 7 models use it. Every type here is data or an interface; behavior lands behind them. The package is portable:
// no rice-flow runtime dependency, no Node built-ins, DOM or host globals, and evaluation never reads host time, locale or
// random state. Programs are JSON so the IR can store them.

/** JSON as stored by the IR and passed across the engine boundary. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** Pins the exact evaluator a compiled program was produced by and must be evaluated with (same shape as C1). */
export interface EvaluatorIdentity {
  readonly id: string;
  readonly version: string;
  /** sha256 (lowercase hex) over the evaluator's semantic implementation identity. */
  readonly implementationDigest: string;
}

// ---- Programs ----------------------------------------------------------------------------------

/**
 * The parsed EL abstract syntax tree, as JSON. Node kinds follow the EL 2.2 grammar (section 1.22): composite text,
 * literals, identifiers, `.` and `[]` access, function calls (`prefix:name(...)`), method calls on values, unary and
 * binary operators (each word form normalized to its symbol), `empty` and the ternary.
 */
export type JuelNode =
  | { readonly k: 'composite'; readonly parts: readonly JuelNode[] }
  | { readonly k: 'text'; readonly value: string }
  | { readonly k: 'eval'; readonly deferred: boolean; readonly expr: JuelNode }
  | { readonly k: 'literal'; readonly type: 'string' | 'boolean' | 'null' | 'long' | 'double'; readonly value: string }
  | { readonly k: 'ident'; readonly name: string }
  | { readonly k: 'member'; readonly base: JuelNode; readonly property: JuelNode; readonly dot: boolean }
  /** A method call `a.m(...)` (dot, `method` a string literal) or `a[expr](...)` (EL 2.2 section 1.19). */
  | { readonly k: 'call'; readonly base: JuelNode; readonly method: JuelNode; readonly dot: boolean; readonly args: readonly JuelNode[] }
  | { readonly k: 'function'; readonly prefix: string; readonly name: string; readonly args: readonly JuelNode[] }
  | { readonly k: 'unary'; readonly op: '-' | '!' | 'empty'; readonly arg: JuelNode }
  | {
      readonly k: 'binary';
      readonly op: '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '>' | '<=' | '>=' | '&&' | '||';
      readonly left: JuelNode;
      readonly right: JuelNode;
    }
  | { readonly k: 'choice'; readonly test: JuelNode; readonly then: JuelNode; readonly else: JuelNode }
  /**
   * rice-flow collection nodes (never produced by the EL parser, which has no collection literal in EL 2.2): a Camunda 7
   * `camunda:list` or `camunda:map` parameter whose entries are JUEL templates, built by `compileJuelCollection`.
   */
  | { readonly k: 'list'; readonly items: readonly JuelNode[] }
  | { readonly k: 'map'; readonly entries: readonly (readonly [string, JuelNode])[] };

/** The type an expression's value is coerced to (EL 2.2 section 1.18), as the expected type of a value expression. */
export type JuelExpectedType = 'object' | 'string' | 'boolean' | 'long' | 'double';

/** A compiled JUEL program. Serializable: the IR stores it next to (never instead of) its source. */
export interface JuelProgram {
  readonly kind: 'juel';
  readonly source: string;
  readonly ast: JuelNode;
  readonly expectedType: JuelExpectedType;
  /** Top level identifiers the program reads (variables, engine objects or beans), sorted. */
  readonly identifiers: readonly string[];
  /** `prefix:name` functions the program calls, sorted. */
  readonly functions: readonly string[];
  /** True when the source holds no `${}` or `#{}`: the value is the literal text, coerced to `expectedType`. */
  readonly literal: boolean;
  readonly evaluator: EvaluatorIdentity;
}

/**
 * The form the BPMN IR stores (`IrJuelProgram` in `packages/bpmn`): the program without the fields derivable from the AST
 * (`identifiers`, `functions`, `literal`). `expectedType` is absent when it is `object`. `toIrJuelProgram` produces it, and
 * `evaluate` and `toFeel` accept it as well as a full program.
 */
export interface IrJuelProgram {
  readonly kind: 'juel';
  readonly source: string;
  readonly ast: JuelNode;
  readonly expectedType?: JuelExpectedType;
  readonly evaluator: EvaluatorIdentity;
}

export interface JuelDiagnostic {
  /** A stable code, for example `juel.syntax`. */
  readonly code: string;
  readonly message: string;
  /** Source offsets (UTF-16 code units), half open. */
  readonly from?: number;
  readonly to?: number;
}

export interface JuelDiagnostics {
  readonly kind: 'diagnostics';
  readonly diagnostics: readonly JuelDiagnostic[];
}

export interface JuelCompileOptions {
  /** Defaults to `object`. Conditions use `boolean`; names, topics and assignees `string`. */
  readonly expectedType?: JuelExpectedType;
}

// ---- Evaluation --------------------------------------------------------------------------------

/**
 * A value inside evaluation. EL distinguishes integral (`Long`, `BigInteger`) and floating (`Double`, `BigDecimal`)
 * numbers for coercion and arithmetic, so numbers carry their EL type; at the boundary they become JSON numbers (or
 * decimal strings when they exceed the double range exactly).
 */
export type JuelValue =
  | null
  | boolean
  | string
  | { readonly kind: 'long'; readonly value: string }
  | { readonly kind: 'double'; readonly value: number }
  | { readonly kind: 'bigInteger'; readonly value: string }
  | { readonly kind: 'bigDecimal'; readonly value: string }
  | { readonly kind: 'list'; readonly items: readonly JuelValue[] }
  | { readonly kind: 'map'; readonly entries: readonly (readonly [string, JuelValue])[] }
  | { readonly kind: 'object'; readonly object: JuelHostObject };

/** A side effect a host object reported, applied by the engine after a successful evaluation. */
export type JuelEffect =
  | { readonly kind: 'setVariable'; readonly name: string; readonly value: Json; readonly local: boolean }
  | { readonly kind: 'removeVariable'; readonly name: string; readonly local: boolean }
  | { readonly kind: 'host'; readonly object: string; readonly operation: string; readonly payload: Json };

export type JuelHostResult = { readonly ok: true; readonly value: JuelValue; readonly effects?: readonly JuelEffect[] } | { readonly ok: false; readonly failure: JuelFailure };

/**
 * An engine object or bean the resolver exposes (`execution`, `task`, a named bean). Property reads and method calls on
 * it go through the host; everything else (Java String, Collection, Map and Number methods) is the evaluator's fixed
 * method table. A host never runs model-embedded code.
 */
export interface JuelHostObject {
  /** A stable type name, for example `execution` or `bean:mailer`. */
  readonly type: string;
  get(property: string): JuelHostResult;
  invoke(method: string, args: readonly JuelValue[]): JuelHostResult;
  /**
   * The value at the JSON boundary, for a host object that stands for data (a date answers its ISO 8601 text). Without
   * it, a host object cannot be returned as a value and the result fails with `juel.coercion`.
   */
  toJson?(): Json;
}

/** Resolves top level identifiers that are not variables: engine context objects and beans. */
export interface JuelResolver {
  /**
   * Names this resolver answers before process variables are consulted (Camunda 7 resolves `execution`, `task`,
   * `externalTask` and `authenticatedUserId` ahead of variables). Every other name is looked up in the variables first.
   */
  readonly contextNames?: readonly string[];
  /** Undefined when the name is unknown; the evaluator then fails with `juel.unknown-identifier`. */
  resolve(name: string): JuelValue | undefined;
}

/** `prefix:name` functions (EL function mapper). The evaluator has no built-in functions besides the registry's. */
export type JuelFunctionRegistry = Readonly<Record<string, (args: readonly JuelValue[]) => JuelHostResult>>;

export interface JuelLimits {
  readonly maxSteps: number;
  readonly maxDepth: number;
  readonly maxStringLength: number;
}

export interface JuelEnvironment {
  /** Process variables, looked up before the resolver (except the resolver's `contextNames`). */
  readonly variables: { readonly [name: string]: Json };
  readonly resolver?: JuelResolver;
  readonly functions?: JuelFunctionRegistry;
  readonly limits: JuelLimits;
}

export type JuelFailureCode =
  | 'juel.unknown-identifier'
  | 'juel.unknown-function'
  | 'juel.property-not-found'
  | 'juel.method-not-found'
  | 'juel.coercion'
  | 'juel.arithmetic'
  | 'juel.host'
  /** A fixed-table Java method failed (index out of bounds, invalid pattern). */
  | 'juel.invocation'
  | 'juel.limit';

export interface JuelFailure {
  readonly code: JuelFailureCode | string;
  readonly message: string;
}

/**
 * The value coerced to the program's expected type, as JSON. A host object cannot cross the boundary as a value: with
 * expected type `object` it fails with `juel.coercion` (a string expected type uses its `toString`).
 */
export type JuelResult = { readonly ok: true; readonly value: Json; readonly effects: readonly JuelEffect[] } | { readonly ok: false; readonly failure: JuelFailure };

export interface JuelEvaluator {
  readonly identity: EvaluatorIdentity;
  /** Parses JUEL text (composite `${}` and `#{}` text, or a plain literal). Never refuses valid EL 2.2. */
  compileExpression(source: string, options?: JuelCompileOptions): JuelProgram | JuelDiagnostics;
  /** Evaluates a program. Pure and deterministic given the environment and the host objects' answers. */
  evaluate(program: JuelProgram | IrJuelProgram, env: JuelEnvironment): JuelResult;
  /**
   * The FEEL source with exactly the same result for every input, when one exists; undefined otherwise. An optimization
   * only. EL coerces strings to numbers and booleans and fails on an unknown name where FEEL yields null, so only constant
   * programs (no identifier, no function) have an exact FEEL form.
   */
  toFeel(program: JuelProgram | IrJuelProgram): string | undefined;
}

/**
 * A Camunda 7 `camunda:list` or `camunda:map` parameter: each string is a JUEL template (literal text, or `${}` evaluated
 * with expected type `object`), null stays null, and nested shapes recurse. `compileJuelCollection` turns it into one
 * program whose value is a JSON array or object.
 */
export type JuelCollectionShape =
  | { readonly kind: 'list'; readonly items: readonly (string | null | JuelCollectionShape)[] }
  | { readonly kind: 'map'; readonly entries: readonly (readonly [string, string | null | JuelCollectionShape])[] };
