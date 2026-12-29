import { SyntaxNodeRef, SyntaxNode, Tree } from '@lezer/common';

import { builtins, setRegexBudget, toString } from './builtins.js';

import {
  equals,
  compare,
  isArray,
  getType,
  isDuration,
  isNumber,
  isContext,
  isBoolean,
  isString,
  isNil
} from './types.js';

import {
  isRange,
  createRange,
  setEquals,
  FeelRange
} from './range.js';

import {
  FeelFunction,
  isFunction,
  invalidArguments,
  isInvocationFailure,
  wrapFunction
} from './function.js';

import {
  getFromContext,
  has
} from './utils.js';

import {
  parseExpression,
  parseUnaryTests
} from './parser.js';

import {
  isTemporal,
  isDate,
  addDuration,
  subtractTemporals,
  addDurations,
  negateDuration,
  scaleDuration,
  divideDurations,
  dateFrom,
  setClock,
  toFeel
} from './temporal.js';

// rice-flow: decimal128 numbers, the conformance checks, limits and the injected environment
import { Decimal, Num, dec, num, parseNumber } from '../number.js';

import { conformsTo, conformsWithConversion, type TypeEnvironment } from './conformance.js';

import type { FeelDateTime as DateTimeData, FeelType } from '../types.js';

import * as C from '../calendar.js';

setEquals((a, b) => equals(a, b));


export type WarningType =
  | 'NO_VARIABLE_FOUND'
  | 'NO_CONTEXT_ENTRY_FOUND'
  | 'NO_PROPERTY_FOUND'
  | 'NOT_COMPARABLE'
  | 'INVALID_TYPE'
  | 'INVALID_ARGUMENTS'
  | 'NO_FUNCTION_FOUND'
  | 'FUNCTION_INVOCATION_FAILURE'
  | 'UNSUPPORTED'

  // rice-flow
  | 'NULL_OPERAND'
  | 'DIVISION_BY_ZERO'
  | 'INVALID_RANGE'
  | 'INVALID_ITERATION'
  | 'DUPLICATE_KEY';

export type SourceLocation = {
  from: number,
  to: number
};

export type Warning = {
  type: WarningType;
  message: string;
  position: SourceLocation;
  details: {
    template: string,
    values: Record<string, unknown>
  }
};

export type EvaluationResult<T> = {
  value: T;
  warnings: Warning[];
};

/**
 * Context passed to the interpreter as global variables.
 */
export type EvalContext = Record<string, unknown>;

export class SyntaxError extends Error {

  input: string;

  position: SourceLocation;

  constructor(
      message: string,
      details: {
        input: string,
        position: SourceLocation
      }
  ) {
    super(message);

    Object.assign(this, details);
  }
}

/**
 * rice-flow: thrown when an evaluation exceeds one of its limits; aborts
 * the evaluation instead of producing a value.
 */
export class LimitExceeded extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type Limits = {
  maxSteps: number,
  maxListLength: number,
  maxDepth: number
};

/**
 * rice-flow: what one evaluation runs with besides its variables.
 */
export type RunOptions = {
  limits: Limits,

  /** the instant `now()` and `today()` return */
  clock: DateTimeData | null,

  types?: TypeEnvironment,

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  externalFunction?: (definition: Record<string, any>) => ((...args: any[]) => any) | undefined
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatDetails(template: string, values: Record<string, any>) {

  return Object.keys(values).reduce((message, key) => {
    // rice-flow: a function, because a value may hold "$&", which replace() reads as an instruction
    return message.replace(`{${key}}`, () => `'${ formatValue(values[key]) }'`);
  }, template);
}

class InterpreterContext {
  warnings: Warning[] = [];

  steps = 0;

  depth = 0;

  constructor(readonly options: RunOptions) {}

  addWarning(node: Node, type: WarningType, details: { template: string, values: Record<string, unknown> }): void {

    if (this.warnings.length >= 100) {
      return;
    }

    this.warnings.push({
      type,
      message: formatDetails(details.template, details.values),
      details,
      position: node.position
    });
  }

  getWarnings(): Warning[] {
    return this.warnings;
  }

  tick(steps = 1): void {
    this.steps += steps;

    if (this.steps > this.options.limits.maxSteps) {
      throw new LimitExceeded('feel.limit.steps', `evaluation exceeded ${this.options.limits.maxSteps} steps`);
    }
  }

  checkSize(value: unknown): void {
    const size = Array.isArray(value) || typeof value === 'string' ? value.length : 0;

    if (size > this.options.limits.maxListLength) {
      throw new LimitExceeded('feel.limit.length', `a list or string exceeded ${this.options.limits.maxListLength} elements`);
    }
  }

  enter(): void {
    if (++this.depth > this.options.limits.maxDepth) {
      throw new LimitExceeded('feel.limit.depth', `evaluation exceeded depth ${this.options.limits.maxDepth}`);
    }
  }

  leave(): void {
    this.depth--;
  }
}

type Node = {
  name: string,
  input: string,
  position: SourceLocation
};

type StackEntry = {
  args: unknown[],
  node: Node
};

/**
 * rice-flow: the JSON-storable compiled form, the syntax tree without
 * skipped nodes: `[name, from, to, children]`.
 */
export type CompiledNode = [ string, number, number, CompiledNode[] ];

/**
 * Converts a lezer syntax tree to the compiled form; throws a
 * {@link SyntaxError} for the first error node.
 */
export function compileTree(tree: Tree, input: string) : CompiledNode {

  const root: CompiledNode = [ '__ROOT', 0, input.length, [] ];

  const stack: CompiledNode[] = [ root ];

  tree.iterate({
    enter(nodeRef) {

      const {
        isError,
        isSkipped
      } = nodeRef.type;

      if (isError) {
        throw lintError(input, nodeRef);
      }

      if (isSkipped) {
        return false;
      }

      const node: CompiledNode = [ nodeRef.name, nodeRef.from, nodeRef.to, [] ];

      stack[stack.length - 1][3].push(node);
      stack.push(node);
    },

    leave(nodeRef) {

      if (nodeRef.type.isSkipped) {
        return;
      }

      stack.pop();
    }
  });

  return root[3][0];
}

class Interpreter {

  _buildExecutionTree(compiled: CompiledNode, input: string, interpreterContext: InterpreterContext) {

    const root: StackEntry = {
      args: [],
      node: {
        name: '__ROOT',
        input,
        position: {
          from: 0,
          to: input.length
        }
      }
    };

    // rice-flow: walk the compiled form instead of the lezer tree, so a
    // stored program evaluates without re-parsing
    const visit = (entry: CompiledNode, parent: StackEntry) => {

      const [ name, from, to, children ] = entry;

      const current: StackEntry = {
        args: [],
        node: {
          name,

          // materialize the node text only when actually inspected
          // (operator dispatch, literals, error messages)
          get input() {
            return input.slice(from, to);
          },
          position: {
            from,
            to
          }
        }
      };

      for (const child of children) {
        visit(child, current);
      }

      const expr = guard(evalNode(current.node, current.args, interpreterContext), interpreterContext);

      parent.args.push(expr);
    };

    visit(compiled, root);

    return {
      root: root.args[root.args.length - 1]
    };
  }
}

/**
 * rice-flow: counts steps, depth and result sizes around every evaluation
 * function, keeping the tags enclosing nodes read.
 */
function guard(expr, interpreterContext: InterpreterContext) {

  if (typeof expr !== 'function') {
    return expr;
  }

  const guarded = function(...args) {
    interpreterContext.tick();
    interpreterContext.enter();

    try {
      const result = expr.apply(this, args);

      interpreterContext.checkSize(result);

      return result;
    } finally {
      interpreterContext.leave();
    }
  };

  return Object.assign(guarded, expr);
}

const interpreter = new Interpreter();

const NUMBER_ONLY = [ 'number' ];

const LIST_OR_RANGE = new Set([ 'list', 'range' ]);

/**
 * rice-flow: parses source to the compiled form. `names` are the names in
 * scope, so names with spaces and operator characters parse.
 */
export function compile(expression: string, kind: 'expression' | 'unaryTests', names: readonly string[], dialect?: string) : CompiledNode {

  const parseContext = Object.fromEntries(names.map(name => [ name, null ]));

  const tree = kind === 'expression'
    ? parseExpression(expression, parseContext, dialect)
    : parseUnaryTests(expression, parseContext, dialect);

  return compileTree(tree, expression);
}

/**
 * rice-flow: evaluates a compiled program. For unary tests, `evalContext['?']`
 * is the tested value.
 */
export function run(
    compiled: CompiledNode,
    expression: string,
    kind: 'expression' | 'unaryTests',
    evalContext: EvalContext,
    options: RunOptions
) : EvaluationResult<unknown> {

  const interpreterContext = new InterpreterContext(options);

  setClock(options.clock);

  // rice-flow: regex matching charges this evaluation's step budget and respects its string bound
  setRegexBudget({ charge: (steps) => interpreterContext.tick(steps), maxLength: options.limits.maxListLength });

  try {
    const { root } = interpreter._buildExecutionTree(compiled, expression, interpreterContext);

    const result = (root as (context: EvalContext) => any)(evalContext);

    const value = kind === 'unaryTests' ? result(has(evalContext, '?') ? evalContext['?'] : null) : result;

    return {
      value,
      warnings: interpreterContext.getWarnings()
    };
  } finally {
    setClock(null);
    setRegexBudget({ charge: () => undefined, maxLength: Number.MAX_SAFE_INTEGER });
  }
}

const DEFAULT_OPTIONS: RunOptions = {
  limits: { maxSteps: 1_000_000, maxListLength: 1_000_000, maxDepth: 512 },
  clock: null
};

export function unaryTest(
    expression: string,
    evalContext: EvalContext = {},
    dialect?: string
) : EvaluationResult<boolean | null> {

  evalContext = coerceContext(evalContext);

  const compiled = compile(expression, 'unaryTests', Object.keys(evalContext), dialect);

  return run(compiled, expression, 'unaryTests', evalContext, DEFAULT_OPTIONS) as EvaluationResult<boolean | null>;
}

export function evaluate(
    expression: string,
    evalContext: EvalContext = {},
    dialect?: string
): EvaluationResult<unknown> {

  evalContext = coerceContext(evalContext);

  const compiled = compile(expression, 'expression', Object.keys(evalContext), dialect);

  return run(compiled, expression, 'expression', evalContext, DEFAULT_OPTIONS);
}

/**
 * Deep-coerce plain temporal data values in a user context into
 * FEEL-native wrapper values, so that consumers may pass either flavor.
 */
function coerceContext(value) {

  if (isArray(value)) {
    return value.map(coerceContext);
  }

  if (isContext(value) && typeof value.kind !== 'string') {
    return Object.fromEntries(
      Object.entries(value).map(([ key, entry ]) => [ key, coerceContext(entry) ])
    );
  }

  return toFeel(value);
}


// rice-flow: operators //////////////////////////////////////////////

type Warn = (type: WarningType, template: string, values?: Record<string, unknown>) => null;

/**
 * Binary arithmetic on decimal numbers, strings, temporal values and
 * durations (DMN 1.5 10.3.2.3). Invalid operands warn and give null.
 */
function arithmetic(op: string, a, b, warn: Warn) {

  if (isNil(a) || isNil(b)) {
    return warn('NULL_OPERAND', `Can't ${op} {left} and {right}`, { left: a, right: b });
  }

  const invalid = () => warn('INVALID_TYPE', `Can't ${op} {left} and {right}`, { left: a, right: b });

  if (isNumber(a) && isNumber(b)) {
    const x = dec(a);
    const y = dec(b);

    switch (op) {
    case '+': return num(x.plus(y));
    case '-': return num(x.minus(y));
    case '*': return num(x.times(y));
    case '/': return y.isZero() ? warn('DIVISION_BY_ZERO', 'Division of {left} by zero', { left: a }) : num(x.div(y));
    default: {
      if (x.isZero() && y.isNeg()) {
        return warn('DIVISION_BY_ZERO', 'Zero to a negative power', {});
      }

      const r = x.pow(y);

      return r.isFinite() ? num(r) : invalid();
    }
    }
  }

  if (op === '+' && isString(a) && isString(b)) {
    return a + b;
  }

  if (op === '+' || op === '-') {
    const sign = op === '+' ? 1 : -1;

    if (isDuration(a) && isDuration(b)) {
      return addDurations(a, b, sign) ?? invalid();
    }

    if (isTemporal(a) && isDuration(b)) {
      return addDuration(a, b, sign) ?? invalid();
    }

    if (op === '+' && isDuration(a) && isTemporal(b)) {
      return addDuration(b, a, 1) ?? invalid();
    }

    if (op === '-' && isTemporal(a) && isTemporal(b)) {
      return subtractTemporals(a, b) ?? invalid();
    }

    return invalid();
  }

  if (op === '*') {
    if (isDuration(a) && isNumber(b)) {
      return scaleDuration(a, dec(b)) ?? invalid();
    }

    if (isNumber(a) && isDuration(b)) {
      return scaleDuration(b, dec(a)) ?? invalid();
    }

    return invalid();
  }

  if (op === '/') {
    if (isDuration(a) && isNumber(b)) {
      return dec(b).isZero() ? invalid() : scaleDuration(a, dec(b), true) ?? invalid();
    }

    if (isDuration(a) && isDuration(b)) {
      return divideDurations(a, b) ?? invalid();
    }
  }

  return invalid();
}

function negate(value, warn: Warn) {

  if (isNumber(value)) {
    return num(dec(value).neg());
  }

  if (isDuration(value)) {
    return negateDuration(value);
  }

  return warn('INVALID_TYPE', 'Can\'t negate {value}', { value });
}

/**
 * A comparison: equality is defined for every pair (null when the types
 * differ), ordering only for comparable values.
 */
function comparison(op: string, a, b) : boolean | null {

  if (op === '=') {
    return equals(a, b);
  }

  if (op === '!=') {
    const e = equals(a, b);

    return e === null ? null : !e;
  }

  if (isNil(a) || isNil(b)) {
    return null;
  }

  const c = compare(a, b);

  if (c === undefined) {
    return null;
  }

  switch (op) {
  case '<': return c < 0;
  case '<=': return c <= 0;
  case '>': return c > 0;
  default: return c >= 0;
  }
}


// eslint-disable-next-line @typescript-eslint/no-explicit-any
function evalNode(node: Node, args: any[], interpreterContext: InterpreterContext) {

  const warn: Warn = (type, template, values = {}) => {
    interpreterContext.addWarning(node, type, { template, values });

    return null;
  };

  // resolve a raw function invocation result: emit the appropriate
  // warning for a failure signal and normalise it to `null`, so the
  // signal never leaks into an enclosing expression
  const resolveInvocation = (result) => {

    if (isInvocationFailure(result)) {
      interpreterContext.addWarning(node, result.warning as WarningType, {
        template: result.template,
        values: result.values
      });

      return null;
    }

    return result;
  };

  // rice-flow: binds and converts typed parameters, then invokes
  const invoke = (target, contextOrArgs) => {

    const wrappedFn = wrapFunction(target);

    if (!wrappedFn) {
      return warn('NO_FUNCTION_FOUND', 'Cannot invoke {target}', { target });
    }

    if (contextOrArgs === DUPLICATE_PARAMETER) {
      return warn('FUNCTION_INVOCATION_FAILURE', 'Repeated parameter name', {});
    }

    return resolveInvocation(wrappedFn.invoke(contextOrArgs, interpreterContext.options.types));
  };

  switch (node.name) {
  case 'ArithOp': return (context) => {

    // rice-flow: decimal, string and temporal arithmetic in one place
    return (a, b) => arithmetic(node.input === '^' ? '**' : node.input, a(context), b(context), warn);
  };

  case 'CompareOp': return tag(() => {

    const op = node.input;

    // rice-flow: unary comparisons are range values; `= e` and `!= e`
    // carry their operator. An unbounded side is `undefined`.
    const unaryRange = (b) => {

      if (isNil(b)) {
        return warn('INVALID_RANGE', 'A range bound is null', {});
      }

      if (op === '=' || op === '!=') {
        return createRange(b, b, true, true, op);
      }

      try {
        switch (op) {
        case '>': return createRange(b, undefined, false, false);
        case '>=': return createRange(b, undefined, true, false);
        case '<': return createRange(undefined, b, false, false);
        default: return createRange(undefined, b, false, true);
        }
      } catch {
        return warn('INVALID_RANGE', 'Range bounds must be comparable values', {});
      }
    };

    return Object.assign(unaryRange, { op });
  }, 'test');

  case 'BacktickIdentifier': return node.input.replace(/`/g, '');

  case 'Wildcard': return (_context) => true;

  case 'null': return tag((_context) => {
    return null;
  }, 'nil');

  case 'Disjunction': return tag((context) => {

    const left = args[0](context);

    // rice-flow: short-circuit, so the right side's errors only count when it decides
    if (left === true) {
      return true;
    }

    const right = args[2](context);

    const a = typeof left === 'boolean' ? left : null;
    const b = typeof right === 'boolean' ? right : null;

    // FEEL three-valued or
    if (a === true || b === true) {
      return true;
    }

    if (a === false && b === false) {
      return false;
    }

    return null;
  }, 'test');

  case 'Conjunction': return tag((context) => {
    const left = args[0](context);

    if (left === false) {
      return false;
    }

    const right = args[2](context);

    const a = typeof left === 'boolean' ? left : null;
    const b = typeof right === 'boolean' ? right : null;

    // FEEL three-valued and
    if (a === false || b === false) {
      return false;
    }

    if (a === true && b === true) {
      return true;
    }

    return null;
  }, 'test');

  case 'Context': {

    const entries = args.slice(1, -1);

    return (context) => {

      // entries may reference earlier keys, so evaluate each against
      // the outer context plus the keys collected so far
      const merged = { ...context };
      const result = {};

      for (const arg of entries) {
        const [ key, value ] = arg(merged);

        // rice-flow: a duplicate key is an error
        if (has(result, key)) {
          return warn('DUPLICATE_KEY', `Duplicate context key '${key}'`, {});
        }

        merged[key] = value;
        result[key] = value;
      }

      return result;
    };
  }

  case 'FunctionBody': return args[0];

  case 'FormalParameters': return args.filter(arg => arg !== ',');

  // rice-flow: a parameter keeps its declared type
  case 'FormalParameter': return {
    name: args[0],
    type: args.find(isTypeDescriptor) ? toFeelType(args.find(isTypeDescriptor)) : undefined
  };

  case 'ParameterName': return args.join(' ');

  case 'FunctionDefinition': return (context) => {
    const parameters: { name: string, type?: FeelType }[] = isArray(args[2]) ? args[2] : [];

    const parameterNames = parameters.map(p => p.name);

    const external = args[4] === 'external';

    const fnBody = args[external ? 5 : 4];

    // rice-flow: external functions resolve through the host registry
    if (external) {
      const definition = fnBody(context);

      const resolved = isContext(definition) && interpreterContext.options.externalFunction
        ? interpreterContext.options.externalFunction(definition)
        : undefined;

      if (!resolved) {
        return warn('UNSUPPORTED', 'The external function {definition} is not available', { definition });
      }

      // a Java method that fails (no result) is an error of the invocation
      return new FeelFunction((...args) => {
        const result = resolved(...args);

        return isNil(result) ? invalidArguments('The external function failed for {args}', { args }) : result;
      }, parameterNames);
    }

    return new FeelFunction((...args) => {

      const fnContext = parameters.reduce((context, { name }, idx) => {

        // support positional parameters
        context[name] = args[idx] === undefined ? null : args[idx];

        return context;
      }, { ...context });

      return fnBody(fnContext);
    }, parameterNames, parameters.map(p => p.type));
  };

  case 'ContextEntry': return (context) => {

    const key = typeof args[0] === 'function' ? args[0](context) : args[0];

    const value = args[1](context);

    return [ key, value ];
  };

  case 'Key': return args[0];

  case 'Identifier': return node.input;

  case 'SpecialFunctionName': {

    // builtins are fixed; resolve once at build time
    const fn = getBuiltin(node.input, null);

    return () => fn;
  }

  // preserve spaces in name, but compact multiple
  // spaces into one (token)
  case 'Name': return node.input.replace(/\s{2,}/g, ' ');

  case 'PathName': return tag((context, quiet = false) => {
    const name = args.join(' ');

    const contextValue = getFromContext(name, context);

    if (typeof contextValue !== 'undefined') {
      return contextValue;
    }

    // rice-flow: a missing key of a list item is null without an error
    if (quiet) {
      return null;
    }

    if (isNil(context)) {
      return warn('NO_PROPERTY_FOUND', `Property '${name}' not found in null`, {});
    }

    interpreterContext.addWarning(node, 'NO_PROPERTY_FOUND', {
      template: `Property '${name}' not found in {target}`,
      values: {
        target: context
      }
    });

    return null;
  }, 'any');

  case 'VariableName': {

    const name = args.join(' ');

    // builtins are fixed; resolve the fallback once at build time
    const builtin = getBuiltin(name, null);

    return tag((context) => {
      const contextValue = getFromContext(name, context);

      if (typeof contextValue !== 'undefined') {
        return contextValue;
      }

      if (builtin) {
        return builtin;
      }

      // rice-flow: inside a filter over context items, a name an item
      // lacks is null
      if (has(context, FILTER_ITEM)) {
        return null;
      }

      interpreterContext.addWarning(node, 'NO_VARIABLE_FOUND', {
        template: `Variable '${name}' not found`,
        values: {}
      });

      return null;
    }, 'any');
  }

  case 'QualifiedName': return {
    kind: 'name',
    name: normalizeTypeName(node.input)
  };

  case '?': return (context) => getFromContext('?', context);

  // expression
  // expression ".." expression
  case 'IterationContext': return (context) => {

    const a = args[0](context);

    // rice-flow: `a..b` iterates the integers or dates between a and b
    if (args.length === 3) {
      return iterationValues(a, args[2](context), true, true, warn);
    }

    if (isArray(a)) {
      return a;
    }

    if (isRange(a)) {
      if (isNil(a.start) || isNil(a.end)) {
        return warn('INVALID_ITERATION', 'Cannot iterate the unbounded range {range}', { range: a });
      }

      return iterationValues(a.start, a.end, a['start included'], a['end included'], warn);
    }

    if (isNil(a)) {
      return warn('INVALID_ITERATION', 'The iteration context is null', {});
    }

    return [ a ];
  };

  case 'Type': return args[0];

  // (x in [ [1,2], [3,4] ]), (y in x)
  case 'InExpressions': return (context) => {

    // we build up evaluation contexts from left to right,
    // ending up with the cartesian product over all available contexts
    //
    // previous context is provided to later context providers
    // producing <null> as a context during evaluation causes the
    // whole result to turn <null>

    type Context = EvalContext;
    type MaybeContext = (Context | null);
    type ContextsProducer = (context: Context) => (MaybeContext[] | null);

    const isValidContexts = (
        contexts: MaybeContext[] | null
    ) => {
      if (contexts === null || contexts.some(arr => getType(arr) === 'nil')) {
        return false;
      }

      return true;
    };

    const join = (
        aContexts: EvalContext[],
        bContextProducer: ContextsProducer
    ) => {

      const result = [];

      for (const aContext of aContexts) {

        const bContexts = bContextProducer({ ...context, ...aContext });

        if (!isValidContexts(bContexts)) {
          return null;
        }

        for (const bContext of bContexts) {
          interpreterContext.tick();

          result.push({ ...aContext, ...bContext });
        }

        interpreterContext.checkSize(result);
      }

      return result;
    };

    const cartesian = (
        aContexts: MaybeContext[],
        bContextProducer?: ContextsProducer,
        ...otherContextProducers: ContextsProducer[]
    ) : (MaybeContext[] | null) => {

      if (!isValidContexts(aContexts)) {
        return null;
      }

      if (!bContextProducer) {
        return aContexts;
      }

      return cartesian(join(aContexts, bContextProducer), ...otherContextProducers);
    };

    const cartesianProduct = (contextProducers: ContextsProducer[]) => {

      const [ aContextProducer, ...otherContextProducers ] = contextProducers;

      const aContexts = aContextProducer(context);

      return cartesian(aContexts, ...otherContextProducers);
    };

    const product = cartesianProduct(args.filter(arg => typeof arg === 'function'));

    return product && product.map(p => {
      return { ...context, ...p };
    });
  };

  // Name kw<"in"> Expr
  case 'InExpression': return (context) => {
    return extractValue(context, args[0], args[2]);
  };

  case 'SpecialType': return {
    kind: 'name',
    name: normalizeTypeName(node.input)
  };

  case 'ListType': return {
    kind: 'list',
    element: args.find(isTypeDescriptor)
  };

  // rice-flow: range<T>
  case 'RangeType': return {
    kind: 'range',
    element: args.find(isTypeDescriptor)
  };

  case 'ContextType': return {
    kind: 'context',
    entries: args.find(Array.isArray) || []
  };

  case 'ContextEntryTypes': return args.filter(
    arg => arg && arg.name
  );

  case 'ContextEntryType': return {
    name: args[0],
    type: args.find(isTypeDescriptor)
  };

  // rice-flow: function<T, ...> -> R keeps its signature
  case 'FunctionType': return {
    kind: 'function',
    parameters: (args.find(Array.isArray) || []),
    result: args.filter(isTypeDescriptor).pop()
  };

  case 'ArgumentTypes': return args.filter(isTypeDescriptor);

  case 'ArgumentType': return args.find(isTypeDescriptor);

  case 'InstanceOfExpression': return tag((context) => {

    const value = args[0](context);

    // rice-flow: DMN 1.5 type conformance, named types through the host registry
    const type = toFeelType(args[3]);

    if (type.kind === 'any') {
      return !isNil(value);
    }

    if (isNil(value)) {
      return type.kind === 'null';
    }

    return conformsTo(value, type, interpreterContext.options.types);
  }, 'test');

  // rice-flow: three-valued quantifiers (DMN 1.5 10.3.2.13)
  case 'every': return tag((context) => {
    return (_contexts, _condition) => {
      const contexts = _contexts(context);

      if (getType(contexts) !== 'list') {
        return null;
      }

      let unknown = false;

      for (const ctx of contexts) {
        const r = _condition(ctx);

        if (r === false) {
          return false;
        }

        if (r !== true) {
          unknown = true;
        }
      }

      return unknown ? null : true;
    };

  }, 'test');

  case 'some': return tag((context) => {
    return (_contexts, _condition) => {
      const contexts = _contexts(context);

      if (getType(contexts) !== 'list') {
        return null;
      }

      let unknown = false;

      for (const ctx of contexts) {
        const r = _condition(ctx);

        if (r === true) {
          return true;
        }

        if (r !== false) {
          unknown = true;
        }
      }

      return unknown ? null : false;
    };
  }, 'test');

  case 'NumericLiteral': {

    // rice-flow: parse once at build time to a decimal128 number
    const value = parseNumber(node.input.replace(/\s+/g, ''));

    return constant(value ?? null, 'number');
  }

  case 'BooleanLiteral': {

    const value = node.input === 'true';

    return constant(value, 'boolean');
  }

  case 'StringLiteral': {

    const value = parseString(node.input);

    return constant(value, 'string');
  }

  case 'PositionalParameters': {

    const params = args.filter(arg => arg !== ',');

    // constant parameters: enable constant folding of the enclosing
    // invocation (e.g. date("2026-12-12"))
    if (params.every(isConstant)) {
      return constant(params.map(arg => arg.constantValue), 'parameters');
    }

    return (context) => params.map(arg => arg(context));
  }

  case 'NamedParameter': return (context) => {

    const name = args[0];
    const value = args[1](context);

    return [ name, value ];
  };

  case 'NamedParameters': return (context) => {

    const named = {};

    for (const arg of args.filter(arg => arg !== ',')) {
      const [ name, value ] = arg(context);

      // rice-flow: a repeated parameter name is an error
      if (has(named, name)) {
        return DUPLICATE_PARAMETER;
      }

      named[name] = value;
    }

    return named;
  };

  case 'DateTimeConstructor':

    // date / time / date and time / duration are pure builtins, resolved
    // independent of the evaluation context
    return constant(getBuiltin(node.input, null), 'function');

  case 'DateTimeLiteral': {

    return tag((context) => {

      // AtLiteral
      if (args.length === 1) {
        return args[0](context);
      }

      // FunctionInvocation
      else {
        const target = args[0](context);

        return invoke(target, args[2](context));
      }

    }, 'date');
  }

  case 'AtLiteral': {

    const arg = args[1] ?? args[0];

    // builtins are fixed; resolve and wrap '@' once at build time
    const at = getBuiltin('@', null);

    return tag((context) => invoke(at, [ arg(context) ]), 'date');
  }

  case 'FunctionInvocation': return tag((context) => {

    const target = args[0](context);

    return invoke(target, args[2](context));
  }, 'any');

  case 'IfExpression': return (function() {

    const ifCondition = args[1];

    const thenValue = args[3];
    const elseValue = args[5];

    const type = coalecenseTypes(thenValue, elseValue);

    return tag((context) => {

      // rice-flow: only true selects the then branch
      if (ifCondition(context) === true) {
        return thenValue(context);
      } else {
        return elseValue ? elseValue(context) : null;
      }
    }, type);

  })();

  case 'Parameters': return args.length === 3 ? args[1] : (_context) => [];

  case 'Comparison': return tag((context) => {

    const operator = args[1];

    // expression !compare kw<"in"> PositiveUnaryTest |
    // expression !compare kw<"in"> !unaryTest "(" PositiveUnaryTests ")"
    if (operator === 'in') {
      const value = args[0](context);

      if (isNil(value)) {
        return warn('NULL_OPERAND', 'in with a null operand', {});
      }

      // `in (a, b)` lists tests; `in [a, b]` is one test whose value is a list
      const tests = args[2] === '(' ? args[3](context) : [ args[2](context) ];

      return compareIn(value, tests, warn);
    }

    // expression !compare kw<"between"> expression kw<"and"> expression
    if (operator === 'between') {

      const value = args[0](context);
      const start = args[2](context);
      const end = args[4](context);

      if (isNil(value) || isNil(start) || isNil(end)) {
        return warn('NULL_OPERAND', 'between with a null operand', {});
      }

      const lower = comparison('>=', value, start);
      const upper = comparison('<=', value, end);

      if (lower === null || upper === null) {
        return warn('NOT_COMPARABLE', 'Cannot compare {value} with {start} and {end}', { value, start, end });
      }

      return lower && upper;
    }

    // expression !compare CompareOp<"=" | "!="> expression |
    // expression !compare CompareOp<Gt | Gte | Lt | Lte> expression |
    const left = args[0](context);
    const right = args[2](context);

    // rice-flow: compare directly; incomparable non-null operands warn
    const op = operator().op;

    const result = comparison(op, left, right);

    if (result === null && !isNil(left) && !isNil(right)) {
      warn('NOT_COMPARABLE', `Cannot compare {left} ${op} {right}`, { left, right });
    }

    return result;
  }, 'test');

  case 'QuantifiedExpression': return tag((context) => {

    const testFn = args[0](context);

    const contexts = args[1];

    const condition = args[3];

    return testFn(contexts, condition);
  }, 'test');

  // DMN 1.2 - 10.3.2.14
  // kw<"for"> commaSep1<InExpression<IterationContext>> kw<"return"> expression
  case 'ForExpression': return (context) => {
    const extractor = args[args.length - 1];

    const iterationContexts = args[1](context);

    if (getType(iterationContexts) !== 'list') {
      return iterationContexts;
    }

    const partial = [];

    for (const ctx of iterationContexts) {

      // iteration contexts are fresh objects (created by InExpressions),
      // so expose the partial results by mutation instead of copying
      // the context per iteration
      ctx.partial = partial.slice();

      partial.push(extractor(ctx));
    }

    return partial;
  };

  case 'ArithmeticExpression': return (function() {

    // binary expression (a + b)
    if (args.length === 3) {
      const [ a, op, b ] = args;

      return tag((context) => {
        return op(context)(a, b);
      }, coalecenseTypes(a, b));
    }

    // unary expression (-b)
    if (args.length === 2) {
      const [ op, value ] = args;

      // rice-flow: negation of numbers and durations
      return tag((context) => {
        const v = value(context);

        return node.input.trimStart().startsWith('+') ? v : negate(v, warn);
      }, value.type);
    }
  })();

  // rice-flow: a boolean or null test result counts as the result only when
  // the test reads the tested value (`? > 3`); otherwise it is compared. So a
  // condition that fails on a missing value does not match that value.
  case 'PositiveUnaryTest': return Object.assign((context) => args[0](context), {
    usesInput: /\?/.test(node.input.replace(/"(?:[^"\\]|\\.)*"/g, ''))
  });

  case 'ParenthesizedExpression': return args[1];

  // expr "."" pathName
  case 'PathExpression': return tag((context) => {

    const pathTarget = args[0](context);

    // PathName
    const pathProp = args[2];

    if (isArray(pathTarget)) {
      return pathTarget.map(value => isNil(value) ? null : pathProp(value, true));
    } else {
      return pathProp(pathTarget);
    }
  }, 'any');

  // expression !filter "[" expression "]"
  case 'FilterExpression': return tag((context) => {

    const target = args[0](context);

    const filterFn = args[2];

    // null[..]
    if (target === null) {
      return null;
    }

    const filterTarget = isArray(target) ? target : [ target ];

    // rice-flow: the filter decides per item. A number selects by index
    // (decided on the first item), true keeps the item, anything else
    // drops it. Context items expose their entries as names.
    const itemContext = (el) => ({
      ...context,
      [FILTER_ITEM]: true,
      item: el,
      ...(isContext(el) ? el : {})
    });

    if (filterTarget.length === 0) {
      const probe = filterFn(itemContext(null));

      return isNumber(probe) ? null : [];
    }

    const result = [];

    for (let i = 0; i < filterTarget.length; i++) {

      const el = filterTarget[i];

      let r = filterFn(itemContext(el));

      if (i === 0 && isNumber(r)) {
        const index = dec(r);

        if (!index.isInteger()) {
          return null;
        }

        const n = index.toNumber();

        const value = filterTarget[n < 0 ? filterTarget.length + n : n - 1];

        return n === 0 || value === undefined ? null : value;
      }

      // test is fn(val) => boolean SimpleUnaryTest
      if (isRange(r)) {
        r = r.includes(el);
      }

      if (r === true) {
        result.push(el);
      }
    }

    return result;
  }, 'any');

  case 'SimplePositiveUnaryTest': return tag((context) => {

    // <Interval>
    if (args.length === 1) {
      return args[0](context);
    }

    // <CompareOp> <Expr>
    return args[0](context)(args[1](context));
  }, 'test');

  case 'List': {

    const elements = args.slice(1, -1).filter(arg => arg !== ',');

    return (context) => {
      return elements.map(arg => arg(context));
    };
  }

  // "[" endpoint ".." endpoint "]"
  case 'Interval': {

    const startBracket = args[0] === '[';
    const endBracket = args[4] === ']';

    return tag((context) => {

      const left = args[1](context);
      const right = args[3](context);

      // rice-flow: a null end point is a bound whose value is null
      if (isNil(left) && isNil(right)) {
        return warn('INVALID_RANGE', 'A range needs at least one bound', {});
      }

      try {
        const range = createRange(left, right, startBracket, endBracket);

        if (!isNil(left) && !isNil(right) && compare(left, right) > 0) {
          return warn('INVALID_RANGE', 'A range start must not exceed its end', {});
        }

        return range;
      } catch {
        return warn('INVALID_RANGE', 'Range bounds must be comparable values of one type', {});
      }
    }, 'test');
  }

  case 'PositiveUnaryTests':
  case 'Expressions': {
    const items = args.filter(a => a !== ',');

    return Object.assign((context) => items.map(a => a(context)), { items });
  }

  case 'Expression': return (context) => {
    return args[0](context);
  };

  case 'UnaryTests': {

    const negate = args[0] === 'not';

    const tests = negate ? args[2] : args[0];

    return (context) => {

      return (value = null) => {

        // rice-flow: the tested value is `?` inside the tests
        const testContext = { ...context, '?': value };

        let unknown = false;
        let result: boolean | null = false;

        // `-` (Wildcard) matches anything
        if (!tests.items) {
          return tests(testContext);
        }

        for (const test of tests.items) {
          const v = test(testContext);
          const r = test.usesInput && (v === null || typeof v === 'boolean') ? v : testMatch(value, v);

          if (r === true) {
            result = true;
            break;
          }

          if (r === null) {
            unknown = true;
          }
        }

        result = result === true ? true : (unknown ? null : false);

        return result === null ? null : (negate ? !result : result);
      };
    };
  }

  default: return node.name;
  }
}

/** Marks named parameters that repeat a name. */
const DUPLICATE_PARAMETER = Object.freeze({});

/** Marks the context of a filter over context items. */
const FILTER_ITEM = '\u0000filter item';

function getBuiltin(name, _context) {
  return getFromContext(name, builtins);
}

function extractValue(context, prop, _target) {

  const target = _target(context);

  if (LIST_OR_RANGE.has(getType(target))) {
    return target.map(t => (
      { [prop]: t }
    ));
  }

  return null;
}

/**
 * rice-flow: the values of `a..b` iteration: integers or dates, ascending
 * or descending.
 */
function iterationValues(start, end, startIncluded: boolean, endIncluded: boolean, warn: Warn) {

  if (isNumber(start) && isNumber(end)) {
    const a = dec(start);
    const b = dec(end);

    if (!a.isInteger() || !b.isInteger()) {
      return warn('INVALID_ITERATION', 'Range iteration needs integer bounds', {});
    }

    const step = a.lte(b) ? 1 : -1;
    const count = a.minus(b).abs().toNumber() + 1;
    const out = [];

    for (let i = 0, x = a; i < count; i++, x = x.plus(step)) {
      if ((i === 0 && !startIncluded) || (i === count - 1 && !endIncluded)) {
        continue;
      }

      out.push(num(x));
    }

    return out;
  }

  if (isDate(start) && isDate(end)) {
    const a = C.dateDays(start.data);
    const b = C.dateDays(end.data);
    const step = a <= b ? 1 : -1;
    const count = Math.abs(b - a) + 1;
    const out = [];

    for (let i = 0; i < count; i++) {
      if ((i === 0 && !startIncluded) || (i === count - 1 && !endIncluded)) {
        continue;
      }

      const d = C.civilFromDays(a + i * step);

      out.push(dateFrom(d.year, d.month, d.day));
    }

    return out;
  }

  return warn('INVALID_ITERATION', 'Range iteration needs number or date bounds', {});
}

/**
 * rice-flow: `value in tests`. A range test with an included null bound is
 * an error, a list test checks membership, anything else equality.
 */
function compareIn(value, tests, warn: Warn) {

  if (!isArray(tests)) {
    tests = [ tests ];
  }

  for (const test of tests) {
    if (isRange(test) && !test.operator && ((test['start included'] && test.start === null) || (test['end included'] && test.end === null))) {
      warn('NULL_OPERAND', 'A range end point is null', {});
    }
  }

  return testsMatch(value, tests);
}

/**
 * rice-flow: unary test semantics. A matching test wins; otherwise any
 * null test result makes the whole result null.
 */
function testsMatch(value, tests) : boolean | null {

  let unknown = false;

  for (const test of tests) {
    const result = testMatch(value, test);

    if (result === true) {
      return true;
    }

    if (result === null) {
      unknown = true;
    }
  }

  return unknown ? null : false;
}

function testMatch(value, test) : boolean | null {

  if (isRange(test)) {
    return test.includes(value);
  }

  if (isArray(test)) {
    if (isArray(value) && equals(value, test) === true) {
      return true;
    }

    // list membership: an item that is not comparable simply does not match
    for (const item of test) {
      if ((isRange(item) ? item.includes(value) : equals(value, item)) === true) {
        return true;
      }
    }

    return false;
  }

  if (isFunction(test)) {
    const r = test.invoke([ value ]);

    return typeof r === 'boolean' ? r : null;
  }

  return equals(value, test);
}

function coalecenseTypes(a, b) {

  if (!b) {
    return a.type;
  }

  if (a.type === b.type) {
    return a.type;
  }

  return 'any';
}

type ContextFn<T> = (context: InterpreterContext) => T;
type TaggedFn = {
  type: string,
  constantValue?: unknown
};

function tag<Z, T extends ContextFn<Z>>(fn: T, type: string) : T & TaggedFn {

  return Object.assign(fn, {
    type,
    toString() {
      return `TaggedFunction[${type}] ${Function.prototype.toString.call(fn)}`;
    }
  });
}

/**
 * A tagged evaluation function for a value known at build time; the
 * `constantValue` marker lets enclosing nodes (e.g. AtLiteral) fold
 * themselves at build time, too.
 */
function constant<Z>(value: Z, type: string) : ContextFn<Z> & TaggedFn {

  return Object.assign(tag(() => value, type), {
    constantValue: value
  });
}

/**
 * Whether an evaluation function carries a build-time constant value.
 */
function isConstant(fn: ContextFn<unknown> & TaggedFn) : boolean {
  return typeof fn === 'function' && 'constantValue' in fn;
}


// instance of //////////////////////////////////////////////////////

/**
 * A parsed FEEL type, as it appears on the right-hand side of an
 * `instance of` expression.
 *
 * @typedef {(
 *   { kind: 'name', name: string } |
 *   { kind: 'list', element: TypeDescriptor } |
 *   { kind: 'range', element: TypeDescriptor } |
 *   { kind: 'context', entries: { name: string, type: TypeDescriptor }[] } |
 *   { kind: 'function', parameters?: TypeDescriptor[], result?: TypeDescriptor }
 * )} TypeDescriptor
 */

const NAMED_TYPES: Record<string, FeelType> = {
  'Any': { kind: 'any' },
  'Null': { kind: 'null' },
  'number': { kind: 'number' },
  'string': { kind: 'string' },
  'boolean': { kind: 'boolean' },
  'date': { kind: 'date' },
  'time': { kind: 'time' },
  'date and time': { kind: 'dateTime' },
  'days and time duration': { kind: 'daysTimeDuration' },
  'years and months duration': { kind: 'yearsMonthsDuration' },
  'context': { kind: 'context', fields: [] },
  'list': { kind: 'list', item: { kind: 'any' } },
  'range': { kind: 'range', item: { kind: 'any' } },
  'function': { kind: 'function', result: { kind: 'any' } }
};

function normalizeTypeName(name: string) : string {
  return name.replace(/\s+/g, ' ').trim();
}

function isTypeDescriptor(obj) : boolean {
  return obj && typeof obj === 'object' && typeof obj.kind === 'string';
}

/**
 * rice-flow: converts a parsed type descriptor to the serializable C1
 * FeelType.
 */
export function toFeelType(descriptor) : FeelType {

  if (!isTypeDescriptor(descriptor)) {
    return { kind: 'any' };
  }

  switch (descriptor.kind) {
  case 'name': return NAMED_TYPES[descriptor.name] ?? { kind: 'named', name: descriptor.name };
  case 'list': return { kind: 'list', item: toFeelType(descriptor.element) };
  case 'range': return { kind: 'range', item: toFeelType(descriptor.element) };
  case 'context': return { kind: 'context', fields: descriptor.entries.map(({ name, type }) => ({ name, type: toFeelType(type) })) };
  default: return { kind: 'function', parameters: (descriptor.parameters ?? []).map(toFeelType), result: toFeelType(descriptor.result) };
  }
}

export { conformsWithConversion };

/**
 * Parses a FEEL string literal: the DMN 1.5 escapes (`\"`, `\\`, `\n`,
 * `\r`, `\t`, `\uXXXX` including surrogate pairs, `\UXXXXXX`); any other
 * backslash sequence is kept as written, so regular expressions such as
 * `"\d"` read naturally.
 */
function parseString(str: string) {

  if (str.startsWith('"')) {
    str = str.slice(1);
  }

  if (str.endsWith('"')) {
    str = str.slice(0, -1);
  }

  return str.replace(/\\(["\\nrt'bf/]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{6})/g, (_m, esc: string) => {
    switch (esc[0]) {
    case 'n': return '\n';
    case 'r': return '\r';
    case 't': return '\t';
    case 'b': return '\b';
    case 'f': return '\f';
    case 'u': return String.fromCharCode(parseInt(esc.slice(1), 16));
    case 'U': {
      const cp = parseInt(esc.slice(1), 16);

      return cp > 0x10ffff ? _m : String.fromCodePoint(cp);
    }
    default: return esc;
    }
  });
}


type LintError = {
  message: string
};

function lintErrorDetails(errorNodeRef: SyntaxNodeRef) : {
  message: string,
  position: SourceLocation
} {

  const node = errorNodeRef.node;
  const parent = node.parent;

  const {
    from,
    to
  } = node;

  if (node.from !== node.to) {
    return {
      message: `Unrecognized token in <${parent.name}>`,
      position: {
        from,
        to
      }
    };
  }

  const next = findNext(node);

  if (next) {
    return {
      message: `Unrecognized token <${next.name}> in <${parent.name}>`,
      position: {
        from: next.from,
        to: next.to
      }
    };
  } else {
    const unfinished = parent.enterUnfinishedNodesBefore(errorNodeRef.to);

    return {
      message: `Incomplete <${ (unfinished || parent).name }>`,
      position: {
        from,
        to
      }
    };
  }
}

function lintError(input: string, errorNodeRef: SyntaxNodeRef): LintError {

  const {
    message,
    position
  } = lintErrorDetails(errorNodeRef);

  return new SyntaxError(
    message,
    {
      input: input.slice(position.from, position.to),
      position
    }
  );
}

function findNext(nodeRef: SyntaxNodeRef) : SyntaxNode | null {

  const node = nodeRef.node;

  let next, parent = node;

  do {
    next = parent.nextSibling;

    if (next) {
      return next;
    }

    parent = parent.parent;
  } while (parent);

  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatValue(value: any) {
  const type = getType(value);

  if (type === 'string') {
    return `"${ String(value) }"`;
  }

  if (type === 'list') {
    return `[${value.length} items]`;
  }

  if (type === 'context') {
    return '{...}';
  }

  if (type === 'function') {

    const parameterNames = value.parameterNames;

    if (parameterNames) {
      return `function(${ parameterNames.join(', ') })`;
    }

    return 'function';
  }

  if (type === 'nil') {
    return 'null';
  }

  // rice-flow: numbers, ranges, dates and durations as FEEL writes them
  return toString(value);
}

export { Num, Decimal, FeelRange, NUMBER_ONLY };
