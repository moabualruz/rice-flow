// An owned translator from a JUEL subset to FEEL, used only where a translation is the point: converting a Camunda 7 model
// to Camunda 8, where every translation is reported as approximate (EL coerces operands and treats null differently from
// FEEL, so even `a + b` and `a == b` differ for some inputs). Ingest never executes these translations: it carries JUEL
// as JUEL (ingest.ts) and uses FEEL only for exact constants (`juelConstant`). The translator refuses, with a stable code,
// anything that needs the Java runtime: bean and arbitrary method calls, engine context objects (`execution`, `task`,
// ...), functions and ambiguous indexing.

export type JuelTranslation =
  | { readonly ok: true; readonly kind: 'literal'; readonly value: string }
  | { readonly ok: true; readonly kind: 'expression'; readonly feel: string }
  | { readonly ok: false; readonly code: JuelCode; readonly message: string };

export const JUEL_CODES = {
  syntax: 'juel.syntax',
  engineContext: 'juel.engine-context',
  method: 'juel.method-unsupported',
  function: 'juel.function-unsupported',
  index: 'juel.index-ambiguous',
  name: 'juel.name-unsupported',
  operator: 'juel.operator-unsupported',
} as const;
export type JuelCode = (typeof JUEL_CODES)[keyof typeof JUEL_CODES];

/** Engine objects a JUEL expression can reach in Camunda 7; they have no FEEL equivalent. */
export const ENGINE_CONTEXT = new Set(['execution', 'task', 'caseExecution', 'externalTask', 'authenticatedUserId', 'connector', 'variableScope', 'processEngine', 'environment']);
// FEEL reserved words that cannot be a plain name.
const FEEL_RESERVED = new Set(['for', 'return', 'if', 'then', 'else', 'some', 'every', 'satisfies', 'between', 'instance', 'of', 'function', 'external', 'in', 'item']);

class JuelError extends Error {
  constructor(
    readonly code: JuelCode,
    message: string,
  ) {
    super(message);
  }
}

type Token = { t: 'num' | 'str' | 'id' | 'op'; v: string };

const KEYWORD_OPS = new Set(['and', 'or', 'not', 'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'div', 'mod', 'empty', 'instanceof']);
const TOKEN = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|(==|!=|<=|>=|&&|\|\||[-+*/%<>!?:.,()[\]])|([A-Za-z_$][A-Za-z0-9_$]*))/y;

function lex(source: string): Token[] {
  const out: Token[] = [];
  let index = 0;
  while (index < source.length) {
    if (/^\s*$/.test(source.slice(index))) break;
    TOKEN.lastIndex = index;
    const m = TOKEN.exec(source);
    if (!m) throw new JuelError(JUEL_CODES.syntax, `unexpected input at ${index}: ${source.slice(index, index + 20)}`);
    index = TOKEN.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: m[1] });
    else if (m[2] !== undefined) out.push({ t: 'str', v: unquote(m[2]) });
    else if (m[3] !== undefined) out.push({ t: 'op', v: m[3] });
    else if (KEYWORD_OPS.has(m[4])) out.push({ t: 'op', v: m[4] });
    else out.push({ t: 'id', v: m[4] });
  }
  return out;
}

function unquote(raw: string): string {
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

type Node =
  | { k: 'lit'; feel: string; type: 'string' | 'number' | 'boolean' | 'null' }
  | { k: 'name'; name: string }
  | { k: 'prop'; target: Node; name: string }
  | { k: 'index'; target: Node; index: Node }
  | { k: 'call'; target: Node | undefined; name: string; args: Node[] }
  | { k: 'unary'; op: string; arg: Node }
  | { k: 'binary'; op: string; left: Node; right: Node }
  | { k: 'cond'; test: Node; then: Node; else: Node };

const BINARY_LEVELS: readonly (readonly string[])[] = [
  ['||', 'or'],
  ['&&', 'and'],
  ['==', '!=', 'eq', 'ne'],
  ['<', '>', '<=', '>=', 'lt', 'gt', 'le', 'ge'],
  ['+', '-'],
  ['*', '/', '%', 'div', 'mod'],
];

function parse(source: string): Node {
  const tokens = lex(source);
  let i = 0;
  const peek = () => tokens[i];
  const isOp = (...vs: string[]) => peek()?.t === 'op' && vs.includes(peek().v);
  const expect = (v: string) => {
    if (!isOp(v)) throw new JuelError(JUEL_CODES.syntax, `expected ${v} in ${source}`);
    i++;
  };
  const expr = (): Node => {
    const test = binary(0);
    if (isOp('?')) {
      i++;
      const then = expr();
      expect(':');
      return { k: 'cond', test, then, else: expr() };
    }
    return test;
  };
  const binary = (level: number): Node => {
    if (level >= BINARY_LEVELS.length) return unary();
    let left = binary(level + 1);
    while (isOp(...BINARY_LEVELS[level])) {
      const op = tokens[i++].v;
      left = { k: 'binary', op, left, right: binary(level + 1) };
    }
    return left;
  };
  const unary = (): Node => {
    if (isOp('-', '!', 'not', 'empty')) {
      const op = tokens[i++].v;
      return { k: 'unary', op, arg: unary() };
    }
    if (isOp('instanceof')) throw new JuelError(JUEL_CODES.operator, 'instanceof needs Java types');
    return postfix(primary());
  };
  const args = (): Node[] => {
    expect('(');
    const out: Node[] = [];
    if (!isOp(')')) {
      out.push(expr());
      while (isOp(',')) {
        i++;
        out.push(expr());
      }
    }
    expect(')');
    return out;
  };
  const postfix = (node: Node): Node => {
    for (;;) {
      if (isOp('.')) {
        i++;
        const name = tokens[i++];
        if (!name || name.t !== 'id') throw new JuelError(JUEL_CODES.syntax, `expected a property name in ${source}`);
        node = isOp('(') ? { k: 'call', target: node, name: name.v, args: args() } : { k: 'prop', target: node, name: name.v };
      } else if (isOp('[')) {
        i++;
        const index = expr();
        expect(']');
        node = { k: 'index', target: node, index };
      } else return node;
    }
  };
  const primary = (): Node => {
    const token = tokens[i++];
    if (!token) throw new JuelError(JUEL_CODES.syntax, `unexpected end of ${source}`);
    if (token.t === 'num') return { k: 'lit', feel: token.v, type: 'number' };
    if (token.t === 'str') return { k: 'lit', feel: JSON.stringify(token.v), type: 'string' };
    if (token.t === 'id') {
      if (token.v === 'true' || token.v === 'false') return { k: 'lit', feel: token.v, type: 'boolean' };
      if (token.v === 'null') return { k: 'lit', feel: 'null', type: 'null' };
      if (isOp(':') && tokens[i + 1]?.t === 'id' && tokens[i + 2]?.v === '(') throw new JuelError(JUEL_CODES.function, `function ${token.v}:${tokens[i + 1].v} is not supported`);
      if (isOp('(')) return { k: 'call', target: undefined, name: token.v, args: args() };
      return { k: 'name', name: token.v };
    }
    if (token.v === '(') {
      const inner = expr();
      expect(')');
      return inner;
    }
    throw new JuelError(JUEL_CODES.syntax, `unexpected ${token.v} in ${source}`);
  };
  const node = expr();
  if (i < tokens.length) throw new JuelError(JUEL_CODES.syntax, `unexpected ${tokens[i].v} in ${source}`);
  return node;
}

const isIdentifier = (s: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
const group = (node: Node, feel: string) => (node.k === 'binary' || node.k === 'cond' || node.k === 'unary' ? `(${feel})` : feel);

const OPS: Readonly<Record<string, string>> = {
  '||': 'or',
  or: 'or',
  '&&': 'and',
  and: 'and',
  '==': '=',
  eq: '=',
  '!=': '!=',
  ne: '!=',
  '<': '<',
  lt: '<',
  '>': '>',
  gt: '>',
  '<=': '<=',
  le: '<=',
  '>=': '>=',
  ge: '>=',
  '+': '+',
  '-': '-',
  '*': '*',
  '/': '/',
  div: '/',
};

/** `.method(args)` on a variable to FEEL; `r` is the receiver's FEEL text. */
const METHODS: Readonly<Record<string, (r: string, a: string[]) => string>> = {
  size: (r) => `count(${r})`,
  isEmpty: (r) => `(if ${r} instance of string then string length(${r}) = 0 else count(${r}) = 0)`,
  length: (r) => `string length(${r})`,
  contains: (r, [x]) => `(if ${r} instance of string then contains(${r}, ${x}) else list contains(${r}, ${x}))`,
  equals: (r, [x]) => `${r} = ${x}`,
  toUpperCase: (r) => `upper case(${r})`,
  toLowerCase: (r) => `lower case(${r})`,
  startsWith: (r, [x]) => `starts with(${r}, ${x})`,
  endsWith: (r, [x]) => `ends with(${r}, ${x})`,
  toString: (r: string) => `string(${r})`,
  substring: (r, [from, to]) => (to === undefined ? `substring(${r}, ${from} + 1)` : `substring(${r}, ${from} + 1, ${to} - ${from})`),
};
const METHOD_ARITY: Readonly<Record<string, readonly number[]>> = {
  size: [0],
  isEmpty: [0],
  length: [0],
  contains: [1],
  equals: [1],
  toUpperCase: [0],
  toLowerCase: [0],
  startsWith: [1],
  endsWith: [1],
  toString: [0],
  substring: [1, 2],
};

function emit(node: Node): string {
  switch (node.k) {
    case 'lit':
      return node.feel;
    case 'name':
      if (ENGINE_CONTEXT.has(node.name)) throw new JuelError(JUEL_CODES.engineContext, `${node.name} is an engine object with no FEEL equivalent`);
      if (FEEL_RESERVED.has(node.name) || node.name.includes('$')) throw new JuelError(JUEL_CODES.name, `${node.name} is not a valid FEEL name`);
      return node.name;
    case 'prop':
      return `${group(node.target, emit(node.target))}.${property(node.name)}`;
    case 'index': {
      const target = group(node.target, emit(node.target));
      if (node.index.k === 'lit' && node.index.type === 'string') {
        const key = JSON.parse(node.index.feel) as string;
        return isIdentifier(key) && !FEEL_RESERVED.has(key) ? `${target}.${key}` : `get value(${target}, ${node.index.feel})`;
      }
      if (node.index.k === 'lit' && node.index.type === 'number' && /^\d+$/.test(node.index.feel)) return `${target}[${Number(node.index.feel) + 1}]`;
      throw new JuelError(JUEL_CODES.index, 'a computed index may be a list position or a map key; FEEL needs to know which');
    }
    case 'call': {
      if (!node.target) {
        if (node.name === 'now' && node.args.length === 0) return 'now()';
        throw new JuelError(JUEL_CODES.function, `function ${node.name}() is not supported`);
      }
      const method = Object.hasOwn(METHODS, node.name) ? METHODS[node.name] : undefined;
      if (isBeanReceiver(node.target)) throw new JuelError(JUEL_CODES.method, `a call chain ending in .${node.name}() needs the Java runtime`);
      const receiver = group(node.target, emit(node.target));
      if (!method || !METHOD_ARITY[node.name].includes(node.args.length)) {
        throw new JuelError(JUEL_CODES.method, `method call .${node.name}(${node.args.length} arguments) needs the Java runtime`);
      }
      return method(
        receiver,
        node.args.map((a) => group(a, emit(a))),
      );
    }
    case 'unary': {
      const arg = group(node.arg, emit(node.arg));
      if (node.op === '-') return `-${arg}`;
      if (node.op === 'empty')
        return `(if ${arg} = null then true else if ${arg} instance of string then ${arg} = "" else if ${arg} instance of list<Any> then count(${arg}) = 0 else if ${arg} instance of context then count(get entries(${arg})) = 0 else false)`;
      return `not(${emit(node.arg)})`;
    }
    case 'binary': {
      const left = group(node.left, emit(node.left));
      const right = group(node.right, emit(node.right));
      if (node.op === '%' || node.op === 'mod') return `modulo(${left}, ${right})`;
      return `${left} ${OPS[node.op]} ${right}`;
    }
    case 'cond':
      return `if ${emit(node.test)} then ${emit(node.then)} else ${emit(node.else)}`;
  }
}

// A receiver that is not a variable path (a call result) means a bean chain such as `${bean.service().run()}`.
function isBeanReceiver(node: Node): boolean {
  return node.k === 'call';
}

function property(name: string): string {
  if (FEEL_RESERVED.has(name) || name.includes('$')) throw new JuelError(JUEL_CODES.name, `${name} is not a valid FEEL name`);
  return name;
}

/** Splits composite text into literal and expression parts; `${` and `#{` open an expression. */
function split(text: string): ({ lit: string } | { expr: string })[] {
  const parts: ({ lit: string } | { expr: string })[] = [];
  let i = 0;
  let literal = '';
  while (i < text.length) {
    if ((text[i] === '$' || text[i] === '#') && text[i + 1] === '{' && text[i - 1] !== '\\') {
      let depth = 1;
      let j = i + 2;
      let quote = '';
      for (; j < text.length && depth > 0; j++) {
        const c = text[j];
        if (quote) {
          if (c === '\\') j++;
          else if (c === quote) quote = '';
        } else if (c === "'" || c === '"') quote = c;
        else if (c === '{') depth++;
        else if (c === '}') depth--;
      }
      if (depth !== 0) throw new JuelError(JUEL_CODES.syntax, `unclosed expression in ${text}`);
      if (literal) parts.push({ lit: literal });
      literal = '';
      parts.push({ expr: text.slice(i + 2, j - 1) });
      i = j;
    } else {
      literal += text[i] === '\\' && (text[i + 1] === '$' || text[i + 1] === '#') ? '' : text[i];
      i++;
    }
  }
  if (literal) parts.push({ lit: literal });
  return parts;
}

/** Translates JUEL text (an expression, composite text or a plain literal) to FEEL. */
export function translateJuel(text: string): JuelTranslation {
  try {
    const parts = split(text);
    if (parts.every((p) => 'lit' in p)) return { ok: true, kind: 'literal', value: parts.map((p) => (p as { lit: string }).lit).join('') };
    if (parts.length === 1) return { ok: true, kind: 'expression', feel: emit(parse((parts[0] as { expr: string }).expr)) };
    const feel = parts.map((p) => ('lit' in p ? JSON.stringify(p.lit) : `string(${emit(parse(p.expr))})`)).join(' + ');
    return { ok: true, kind: 'expression', feel };
  } catch (error) {
    if (error instanceof JuelError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
}

/** True when the text holds a `${` or `#{` expression; plain text is a JUEL literal. */
export function isJuelExpression(text: string): boolean {
  try {
    return split(text).some((p) => 'expr' in p);
  } catch {
    return true;
  }
}

/**
 * The FEEL literal of a JUEL text that is one `${...}` holding a single string, number, boolean or null literal: the only
 * JUEL whose FEEL form is exact for every input. Undefined for anything else.
 */
export function juelConstant(text: string): string | undefined {
  try {
    const parts = split(text);
    if (parts.length !== 1 || !('expr' in parts[0])) return undefined;
    const node = parse(parts[0].expr);
    return node.k === 'lit' ? node.feel : undefined;
  } catch {
    return undefined;
  }
}

/** A JUEL text for a FEEL source, when the FEEL is a plain name path or a literal; undefined otherwise. */
export function juelForFeel(feel: string): string | undefined {
  const text = feel.trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(text) && !FEEL_RESERVED.has(text)) return `\${${text}}`;
  if (/^-?\d+(\.\d+)?$/.test(text) || text === 'true' || text === 'false' || text === 'null') return `\${${text}}`;
  if (/^"(?:[^"\\]|\\.)*"$/.test(text)) {
    // A FEEL string is a program, not literal text: `${"..."}` keeps it a JUEL constant, so it reads back as the same program.
    const value = JSON.parse(text) as string;
    return value.includes('${') || value.includes('#{') ? undefined : `\${"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"}`;
  }
  return undefined;
}
