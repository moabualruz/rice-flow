// The EL 2.2 parser (Jakarta Expression Language 2.2, section 1.22 grammar): composite literal text with `${}` and `#{}`
// evaluation parts, every operator in symbol and word form, `empty`, the ternary, `.` and `[]` access, method calls on
// values (section 1.19) and `prefix:name` functions (section 1.15). The result is the JSON AST of the contract.

import type { JuelDiagnostic, JuelNode } from './types.js';

export class JuelSyntaxError extends Error {
  constructor(
    message: string,
    readonly from: number,
    readonly to: number,
  ) {
    super(message);
  }
}

type TokenKind = 'integer' | 'float' | 'string' | 'ident' | 'op' | 'end';

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  /** The decoded value of a string literal. */
  readonly value?: string;
  readonly from: number;
  readonly to: number;
}

/** EL reserved words (section 1.17). `instanceof` is reserved and has no operator in EL 2.2. */
const RESERVED = new Set(['and', 'or', 'not', 'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'true', 'false', 'null', 'instanceof', 'empty', 'div', 'mod']);
const WORD_OPERATORS: Readonly<Record<string, string>> = {
  and: '&&',
  or: '||',
  not: '!',
  eq: '==',
  ne: '!=',
  lt: '<',
  gt: '>',
  le: '<=',
  ge: '>=',
  div: '/',
  mod: '%',
};
/** Nesting bound for parentheses, ternaries, indexes, arguments and unary chains, so parsing never exhausts the stack. */
export const MAX_NESTING = 200;
const SYMBOLS = ['==', '!=', '<=', '>=', '&&', '||', '<', '>', '!', '+', '-', '*', '/', '%', '?', ':', '.', ',', '(', ')', '[', ']', '}'];

const isIdentStart = (c: string): boolean => /[A-Za-z_$À-￿]/.test(c);
const isIdentPart = (c: string): boolean => /[A-Za-z0-9_$À-￿]/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/** Scans tokens from `start` until the closing `}` of an evaluation part. */
function scanExpression(source: string, start: number): { tokens: Token[]; end: number } {
  const tokens: Token[] = [];
  let i = start;
  for (;;) {
    while (i < source.length && /\s/.test(source[i])) i++;
    if (i >= source.length) throw new JuelSyntaxError('an evaluation part is missing its closing }', start, source.length);
    const c = source[i];
    const from = i;
    if (c === '}') return { tokens, end: i + 1 };
    if (c === "'" || c === '"') {
      let value = '';
      i++;
      for (;;) {
        if (i >= source.length) throw new JuelSyntaxError('unterminated string literal', from, source.length);
        const d = source[i++];
        if (d === '\\') {
          const e = source[i++];
          if (e === '\\' || e === c) value += e;
          else throw new JuelSyntaxError(`invalid escape sequence \\${e ?? ''} in a string literal (only \\${c} and \\\\)`, i - 2, i);
        } else if (d === c) break;
        else value += d;
      }
      tokens.push({ kind: 'string', text: source.slice(from, i), value, from, to: i });
      continue;
    }
    if (isDigit(c) || (c === '.' && isDigit(source[i + 1]))) {
      let floating = false;
      while (isDigit(source[i])) i++;
      if (source[i] === '.') {
        floating = true;
        i++;
        while (isDigit(source[i])) i++;
      }
      if ((source[i] === 'e' || source[i] === 'E') && (isDigit(source[i + 1]) || ((source[i + 1] === '+' || source[i + 1] === '-') && isDigit(source[i + 2])))) {
        floating = true;
        i += 2;
        while (isDigit(source[i])) i++;
      }
      tokens.push({ kind: floating ? 'float' : 'integer', text: source.slice(from, i), from, to: i });
      continue;
    }
    if (isIdentStart(c)) {
      while (i < source.length && isIdentPart(source[i])) i++;
      tokens.push({ kind: 'ident', text: source.slice(from, i), from, to: i });
      continue;
    }
    const symbol = SYMBOLS.find((s) => source.startsWith(s, i));
    if (!symbol) throw new JuelSyntaxError(`unexpected character ${JSON.stringify(c)}`, i, i + 1);
    i += symbol.length;
    tokens.push({ kind: 'op', text: symbol, from, to: i });
  }
}

class Parser {
  private index = 0;
  readonly identifiers = new Set<string>();
  readonly functions = new Set<string>();

  constructor(
    private readonly tokens: readonly Token[],
    private readonly end: number,
  ) {}

  parse(): JuelNode {
    if (this.tokens.length === 0) throw new JuelSyntaxError('an evaluation part is empty', this.end - 1, this.end);
    const node = this.expression();
    const rest = this.peek();
    if (rest.kind !== 'end') throw new JuelSyntaxError(`unexpected ${rest.text}`, rest.from, rest.to);
    return node;
  }

  private peek(offset = 0): Token {
    return this.tokens[this.index + offset] ?? { kind: 'end', text: '}', from: this.end - 1, to: this.end };
  }

  private next(): Token {
    const token = this.peek();
    this.index++;
    return token;
  }

  /** The operator a token stands for (word forms normalized), or undefined. */
  private operator(token: Token): string | undefined {
    if (token.kind === 'op') return token.text;
    if (token.kind === 'ident') return WORD_OPERATORS[token.text] ?? (token.text === 'empty' || token.text === 'instanceof' ? token.text : undefined);
    return undefined;
  }

  private accept(...ops: string[]): string | undefined {
    const op = this.operator(this.peek());
    if (op !== undefined && ops.includes(op)) {
      this.index++;
      return op;
    }
    return undefined;
  }

  private expect(op: string): Token {
    const token = this.next();
    if (this.operator(token) !== op) throw new JuelSyntaxError(`expected ${op} but found ${token.kind === 'end' ? 'the end' : token.text}`, token.from, token.to);
    return token;
  }

  private nesting = 0;

  private expression(): JuelNode {
    if (++this.nesting > MAX_NESTING) {
      const token = this.peek();
      throw new JuelSyntaxError(`expressions nest deeper than ${MAX_NESTING} levels`, token.from, token.to);
    }
    try {
      return this.choice();
    } finally {
      this.nesting--;
    }
  }

  private choice(): JuelNode {
    const test = this.or();
    if (!this.accept('?')) return test;
    const then = this.expression();
    this.expect(':');
    const otherwise = this.expression();
    return { k: 'choice', test, then, else: otherwise };
  }

  private binaryLevel(next: () => JuelNode, ops: readonly string[]): JuelNode {
    let left = next();
    for (;;) {
      const op = this.accept(...ops);
      if (op === undefined) return left;
      const right = next();
      left = { k: 'binary', op: op as never, left, right };
    }
  }

  private or = (): JuelNode => this.binaryLevel(this.and, ['||']);
  private and = (): JuelNode => this.binaryLevel(this.equality, ['&&']);
  private equality = (): JuelNode => this.binaryLevel(this.relational, ['==', '!=']);
  private relational = (): JuelNode => {
    const node = this.binaryLevel(this.additive, ['<', '>', '<=', '>=']);
    const token = this.peek();
    if (this.operator(token) === 'instanceof') throw new JuelSyntaxError('instanceof is reserved and is not an EL 2.2 operator', token.from, token.to);
    return node;
  };
  private additive = (): JuelNode => this.binaryLevel(this.multiplicative, ['+', '-']);
  private multiplicative = (): JuelNode => this.binaryLevel(this.unary, ['*', '/', '%']);

  private unary = (): JuelNode => {
    const op = this.accept('-', '!', 'empty');
    if (op === undefined) return this.value();
    if (++this.nesting > MAX_NESTING) {
      const token = this.peek();
      throw new JuelSyntaxError(`expressions nest deeper than ${MAX_NESTING} levels`, token.from, token.to);
    }
    try {
      return { k: 'unary', op: op as '-' | '!' | 'empty', arg: this.unary() };
    } finally {
      this.nesting--;
    }
  };

  private value(): JuelNode {
    let node = this.prefix();
    for (;;) {
      if (this.accept('.')) {
        const name = this.next();
        if (name.kind !== 'ident' || RESERVED.has(name.text)) throw new JuelSyntaxError(`expected a property name after . but found ${name.text}`, name.from, name.to);
        const property: JuelNode = { k: 'literal', type: 'string', value: name.text };
        node =
          this.operator(this.peek()) === '(' ? { k: 'call', base: node, method: property, dot: true, args: this.arguments() } : { k: 'member', base: node, property, dot: true };
      } else if (this.accept('[')) {
        const property = this.expression();
        this.expect(']');
        node =
          this.operator(this.peek()) === '(' ? { k: 'call', base: node, method: property, dot: false, args: this.arguments() } : { k: 'member', base: node, property, dot: false };
      } else return node;
    }
  }

  private arguments(): JuelNode[] {
    this.expect('(');
    const args: JuelNode[] = [];
    if (this.accept(')')) return args;
    for (;;) {
      args.push(this.expression());
      if (this.accept(')')) return args;
      this.expect(',');
    }
  }

  private prefix(): JuelNode {
    const token = this.next();
    switch (token.kind) {
      case 'integer':
        if (BigInt(token.text) > 2n ** 63n - 1n) throw new JuelSyntaxError(`integer literal ${token.text} is out of the Long range`, token.from, token.to);
        return { k: 'literal', type: 'long', value: BigInt(token.text).toString() };
      case 'float':
        return { k: 'literal', type: 'double', value: token.text };
      case 'string':
        return { k: 'literal', type: 'string', value: token.value ?? '' };
      case 'op':
        if (token.text === '(') {
          const inner = this.expression();
          this.expect(')');
          return inner;
        }
        throw new JuelSyntaxError(`unexpected ${token.text}`, token.from, token.to);
      case 'end':
        throw new JuelSyntaxError('unexpected end of the expression', token.from, token.to);
      default:
        break;
    }
    // An identifier: a keyword literal, a function call or a variable.
    if (token.text === 'true' || token.text === 'false') return { k: 'literal', type: 'boolean', value: token.text };
    if (token.text === 'null') return { k: 'literal', type: 'null', value: 'null' };
    if (RESERVED.has(token.text)) throw new JuelSyntaxError(`reserved word ${token.text} cannot be an identifier`, token.from, token.to);
    const colon = this.peek();
    const after = this.peek(1);
    if (this.operator(colon) === ':' && after.kind === 'ident' && !RESERVED.has(after.text) && this.operator(this.peek(2)) === '(') {
      this.index += 2;
      this.functions.add(`${token.text}:${after.text}`);
      return { k: 'function', prefix: token.text, name: after.text, args: this.arguments() };
    }
    if (this.operator(colon) === '(') {
      this.functions.add(token.text);
      return { k: 'function', prefix: '', name: token.text, args: this.arguments() };
    }
    this.identifiers.add(token.text);
    return { k: 'ident', name: token.text };
  }
}

export interface ParsedSource {
  readonly ast: JuelNode;
  readonly identifiers: readonly string[];
  readonly functions: readonly string[];
  readonly literal: boolean;
}

/**
 * Parses JUEL source as EL 2.2 composite text (section 1.2.1): literal text, `\${` and `\#{` escapes, and evaluation
 * parts. Mixing `${}` and `#{}` in one expression is an error (section 1.2.1.2).
 */
export function parseJuel(source: string): ParsedSource | { readonly diagnostics: readonly JuelDiagnostic[] } {
  const parts: JuelNode[] = [];
  const identifiers = new Set<string>();
  const functions = new Set<string>();
  let text = '';
  let kinds = 0; // bit 1: immediate, bit 2: deferred
  try {
    let i = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '\\' && (source[i + 1] === '$' || source[i + 1] === '#') && source[i + 2] === '{') {
        text += `${source[i + 1]}{`;
        i += 3;
        continue;
      }
      if ((c === '$' || c === '#') && source[i + 1] === '{') {
        if (text.length > 0) parts.push({ k: 'text', value: text });
        text = '';
        const deferred = c === '#';
        kinds |= deferred ? 2 : 1;
        if (kinds === 3) throw new JuelSyntaxError('an expression cannot mix ${} and #{} evaluation parts', i, i + 2);
        const { tokens, end } = scanExpression(source, i + 2);
        const parser = new Parser(tokens, end);
        const expr = parser.parse();
        for (const name of parser.identifiers) identifiers.add(name);
        for (const name of parser.functions) functions.add(name);
        parts.push({ k: 'eval', deferred, expr });
        i = end;
        continue;
      }
      text += c;
      i++;
    }
  } catch (error) {
    if (error instanceof JuelSyntaxError) return { diagnostics: [{ code: 'juel.syntax', message: error.message, from: error.from, to: error.to }] };
    throw error;
  }
  if (text.length > 0 || parts.length === 0) parts.push({ k: 'text', value: text });
  const ast: JuelNode = parts.length === 1 ? parts[0] : { k: 'composite', parts };
  return { ast, identifiers: [...identifiers].sort(), functions: [...functions].sort(), literal: kinds === 0 };
}
