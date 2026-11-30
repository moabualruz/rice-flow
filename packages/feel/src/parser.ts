// A hand-written recursive descent parser for FEEL (DMN 1.5 chapter 10 grammar) producing the JSON AST in ast.ts.
//
// Names may contain spaces and, when the name is known, keywords and the additional name symbols (. / - ' + *). At a
// name position the parser takes the longest of (a) a known name matching the source with flexible whitespace and
// (b) the greedy join of adjacent identifier parts that are not reserved words. Known names are the caller's names,
// the built-in function names and names the expression introduces (context entries, iteration variables, function
// parameters). Two adjacent names are never valid FEEL otherwise, so the greedy join is unambiguous.
import type { Ast, Iter } from './ast.js';
import type { FeelType } from './types.js';

export class FeelSyntaxError extends Error {
  readonly from: number;
  readonly to: number;
  constructor(message: string, from: number, to: number) {
    super(message);
    this.from = from;
    this.to = to;
  }
}

/** Multi-word and symbol-bearing built-in names, matched as known names. */
export const BUILTIN_NAMES: readonly string[] = [
  'date and time',
  'years and months duration',
  'days and time duration',
  'string length',
  'upper case',
  'lower case',
  'substring before',
  'substring after',
  'starts with',
  'ends with',
  'string join',
  'list contains',
  'insert before',
  'index of',
  'distinct values',
  'list replace',
  'get value',
  'get entries',
  'context put',
  'context merge',
  'round up',
  'round down',
  'round half up',
  'round half down',
  'day of year',
  'day of week',
  'month of year',
  'week of year',
  'met by',
  'overlaps before',
  'overlaps after',
  'finished by',
  'started by',
  'time offset',
  'start included',
  'end included',
];

const RESERVED = new Set([
  'and',
  'or',
  'between',
  'in',
  'instance',
  'of',
  'if',
  'then',
  'else',
  'for',
  'return',
  'some',
  'every',
  'satisfies',
  'function',
  'external',
  'true',
  'false',
  'null',
]);

const NAME_START = /[\p{L}\p{Nl}_$\u{10000}-\u{EFFFF}]/u;
const NAME_PART = /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}_$'’·‿⁀\u{10000}-\u{EFFFF}]/u;
const NAME_SYMBOLS = new Set(['.', '/', '-', "'", '’', '+', '*']);

type Token =
  | { k: 'num'; v: string; s: number; e: number }
  | { k: 'str'; v: string; s: number; e: number }
  | { k: 'id'; v: string; s: number; e: number }
  | { k: 'op'; v: string; s: number; e: number }
  | { k: 'eof'; v: ''; s: number; e: number };

const OPERATORS = ['**', '!=', '<=', '>=', '->', '..', '+', '-', '*', '/', '=', '<', '>', '(', ')', '[', ']', '{', '}', ',', ':', '.', '?', '@'];

class Parser {
  private pos = 0;
  private readonly scopes: Set<string>[];
  private known: string[] | undefined;
  /** Set while parsing an interval end point, where a following `[` closes the interval instead of filtering. */
  private noFilter = false;

  constructor(
    private readonly src: string,
    names: readonly string[],
  ) {
    this.scopes = [new Set([...names.map(normalizeName), ...BUILTIN_NAMES])];
  }

  // -------------------------------------------------------------------------------------------------------------
  // Lexing.

  private skip(): void {
    const s = this.src;
    for (;;) {
      while (this.pos < s.length && /\s/u.test(s[this.pos])) this.pos++;
      if (s.startsWith('//', this.pos)) {
        while (this.pos < s.length && s[this.pos] !== '\n' && s[this.pos] !== '\r') this.pos++;
      } else if (s.startsWith('/*', this.pos)) {
        const end = s.indexOf('*/', this.pos + 2);
        if (end < 0) throw new FeelSyntaxError('unterminated comment', this.pos, s.length);
        this.pos = end + 2;
      } else return;
    }
  }

  private lex(at: number): Token {
    const s = this.src;
    const c = s[at];
    if (at >= s.length) return { k: 'eof', v: '', s: at, e: at };
    if (c === '"') return this.lexString(at);
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(s[at + 1] ?? '') && s[at - 1] !== '.')) {
      const m = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(at)) as RegExpExecArray;
      return { k: 'num', v: m[0], s: at, e: at + m[0].length };
    }
    const cp = s.codePointAt(at) as number;
    const ch = String.fromCodePoint(cp);
    if (NAME_START.test(ch)) {
      let end = at + ch.length;
      while (end < s.length) {
        const next = String.fromCodePoint(s.codePointAt(end) as number);
        if (!NAME_PART.test(next)) break;
        end += next.length;
      }
      return { k: 'id', v: s.slice(at, end), s: at, e: end };
    }
    for (const op of OPERATORS) if (s.startsWith(op, at)) return { k: 'op', v: op, s: at, e: at + op.length };
    throw new FeelSyntaxError(`unexpected character ${JSON.stringify(ch)}`, at, at + ch.length);
  }

  private lexString(at: number): Token {
    const s = this.src;
    let out = '';
    let i = at + 1;
    while (i < s.length && s[i] !== '"') {
      if (s[i] === '\\') {
        const n = s[i + 1];
        const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', "'": "'" };
        if (n in simple) {
          out += simple[n];
          i += 2;
        } else if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
          out += String.fromCharCode(Number.parseInt(s.slice(i + 2, i + 6), 16));
          i += 6;
        } else if (n === 'U' && /^[0-9a-fA-F]{6}$/.test(s.slice(i + 2, i + 8))) {
          const cp = Number.parseInt(s.slice(i + 2, i + 8), 16);
          if (cp > 0x10ffff) throw new FeelSyntaxError('invalid code point escape', i, i + 8);
          out += String.fromCodePoint(cp);
          i += 8;
        } else {
          // FEEL keeps an unknown escape as written, so regular expressions such as "\d" read naturally.
          out += s[i];
          i++;
        }
      } else {
        out += s[i];
        i++;
      }
    }
    if (i >= s.length) throw new FeelSyntaxError('unterminated string', at, s.length);
    return { k: 'str', v: out, s: at, e: i + 1 };
  }

  private peek(): Token {
    this.skip();
    return this.lex(this.pos);
  }

  private next(): Token {
    const t = this.peek();
    this.pos = t.e;
    return t;
  }

  private isOp(v: string): boolean {
    const t = this.peek();
    return t.k === 'op' && t.v === v;
  }

  private isKw(v: string): boolean {
    const t = this.peek();
    return t.k === 'id' && t.v === v;
  }

  private eatOp(v: string): boolean {
    if (!this.isOp(v)) return false;
    this.next();
    return true;
  }

  private eatKw(v: string): boolean {
    if (!this.isKw(v)) return false;
    this.next();
    return true;
  }

  private expectOp(v: string): void {
    const t = this.peek();
    if (t.k !== 'op' || t.v !== v) throw this.error(`expected ${JSON.stringify(v)}`, t);
    this.pos = t.e;
  }

  private expectKw(v: string): void {
    const t = this.peek();
    if (t.k !== 'id' || t.v !== v) throw this.error(`expected ${JSON.stringify(v)}`, t);
    this.pos = t.e;
  }

  private error(message: string, t: Token): FeelSyntaxError {
    return new FeelSyntaxError(`${message} at ${t.k === 'eof' ? 'end of input' : JSON.stringify(this.src.slice(t.s, t.e))}`, t.s, t.e);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Names.

  private pushScope(names: Iterable<string> = []): Set<string> {
    const scope = new Set(names);
    this.scopes.push(scope);
    this.known = undefined;
    return scope;
  }

  private popScope(): void {
    this.scopes.pop();
    this.known = undefined;
  }

  private declare(scope: Set<string>, name: string): void {
    scope.add(name);
    this.known = undefined;
  }

  private knownNames(): string[] {
    if (this.known === undefined) {
      const all = new Set<string>();
      for (const scope of this.scopes) for (const n of scope) if (/[\s./\-'’+*]/u.test(n) || RESERVED.has(n)) all.add(n);
      this.known = [...all].sort((a, b) => b.length - a.length);
    }
    return this.known;
  }

  /** Where `name` ends when it matches the source at `at`, or -1. */
  private matchName(name: string, at: number): number {
    const s = this.src;
    let p = at;
    for (let i = 0; i < name.length; i++) {
      const c = name[i];
      if (c === ' ') {
        if (!/\s/u.test(s[p] ?? '')) {
          if (NAME_SYMBOLS.has(name[i + 1] ?? '') || NAME_SYMBOLS.has(name[i - 1] ?? '')) continue;
          return -1;
        }
        while (/\s/u.test(s[p] ?? '')) p++;
      } else if (NAME_SYMBOLS.has(c)) {
        while (/\s/u.test(s[p] ?? '')) p++;
        if (s[p] !== c) return -1;
        p++;
        if (name[i + 1] !== ' ') while (/\s/u.test(s[p] ?? '')) p++;
      } else {
        if (s[p] !== c) return -1;
        p++;
      }
    }
    const after = s.codePointAt(p);
    if (after !== undefined && NAME_PART.test(String.fromCodePoint(after)) && NAME_PART.test(name[name.length - 1])) return -1;
    return p;
  }

  /** Parses a name at the current position, or returns undefined (position unchanged) when none starts here. */
  private parseName(allowReserved = false): string | undefined {
    const t = this.peek();
    if (t.k !== 'id') return undefined;
    let bestName: string | undefined;
    let bestEnd = -1;
    for (const known of this.knownNames()) {
      if (known.length <= bestEnd - t.s) break;
      const end = this.matchName(known, t.s);
      if (end > bestEnd) {
        bestEnd = end;
        bestName = known;
      }
    }
    if (allowReserved || !RESERVED.has(t.v)) {
      const parts = [t.v];
      let end = t.e;
      for (;;) {
        const save = this.pos;
        this.pos = end;
        this.skip();
        const n = this.lex(this.pos);
        this.pos = save;
        // Digits may continue a name (`Extra days case 1`): a name followed by a number is never valid otherwise.
        const part = (n.k === 'id' && !RESERVED.has(n.v)) || (n.k === 'num' && /^\d+$/.test(n.v));
        if (!part) break;
        parts.push(n.v);
        end = n.e;
      }
      if (end > bestEnd) {
        bestEnd = end;
        bestName = parts.join(' ');
      }
    }
    if (bestName === undefined) return undefined;
    this.pos = bestEnd;
    return bestName;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Grammar.

  parseExpressionTop(): Ast {
    const e = this.expression();
    const t = this.peek();
    if (t.k !== 'eof') throw this.error('unexpected input', t);
    return e;
  }

  parseUnaryTestsTop(): Ast {
    const t = this.peek();
    if (t.k === 'op' && t.v === '-') {
      const save = this.pos;
      this.next();
      if (this.peek().k === 'eof') return { t: 'any' };
      this.pos = save;
    }
    if (t.k === 'id' && t.v === 'not') {
      const save = this.pos;
      this.next();
      if (this.eatOp('(')) {
        try {
          const items = this.testList('expression');
          this.expectOp(')');
          if (this.peek().k === 'eof') return { t: 'tests', items, negated: true };
        } catch (error) {
          if (!(error instanceof FeelSyntaxError)) throw error;
        }
      }
      this.pos = save;
    }
    const items = this.testList('expression');
    const end = this.peek();
    if (end.k !== 'eof') throw this.error('unexpected input', end);
    return { t: 'tests', items, negated: false };
  }

  private testList(level: 'expression' | 'operand'): Ast[] {
    const items = [this.positiveUnaryTest(level)];
    while (this.eatOp(',')) items.push(this.positiveUnaryTest(level));
    return items;
  }

  private positiveUnaryTest(level: 'expression' | 'operand'): Ast {
    const t = this.peek();
    if (t.k === 'op' && ['<', '<=', '>', '>=', '=', '!='].includes(t.v)) {
      this.next();
      return { t: 'unaryCmp', op: t.v as '<', e: this.operand() };
    }
    const interval = this.tryInterval();
    if (interval) return interval;
    return level === 'expression' ? this.expression() : this.operand();
  }

  private tryInterval(): Ast | undefined {
    const t = this.peek();
    if (t.k !== 'op' || !['[', '(', ']'].includes(t.v)) return undefined;
    const save = this.pos;
    try {
      this.next();
      const lo = this.operand();
      if (!this.eatOp('..')) {
        this.pos = save;
        return undefined;
      }
      const saved = this.noFilter;
      this.noFilter = true;
      let hi: Ast;
      try {
        hi = this.operand();
      } finally {
        this.noFilter = saved;
      }
      const close = this.next();
      if (close.k !== 'op' || ![']', ')', '['].includes(close.v)) {
        this.pos = save;
        return undefined;
      }
      return { t: 'interval', lo, hi, loIn: t.v === '[', hiIn: close.v === ']' };
    } catch (error) {
      if (!(error instanceof FeelSyntaxError)) throw error;
      this.pos = save;
      return undefined;
    }
  }

  private expression(): Ast {
    return this.disjunction();
  }

  private disjunction(): Ast {
    let l = this.conjunction();
    while (this.eatKw('or')) l = { t: 'or', l, r: this.conjunction() };
    return l;
  }

  private conjunction(): Ast {
    let l = this.comparison();
    while (this.eatKw('and')) l = { t: 'and', l, r: this.comparison() };
    return l;
  }

  private comparison(): Ast {
    let l = this.operand();
    for (;;) {
      const t = this.peek();
      if (t.k === 'op' && ['=', '!=', '<', '<=', '>', '>='].includes(t.v)) {
        this.next();
        l = { t: 'cmp', op: t.v as '=', l, r: this.operand() };
      } else if (t.k === 'id' && t.v === 'between') {
        this.next();
        const lo = this.operand();
        this.expectKw('and');
        l = { t: 'between', e: l, lo, hi: this.operand() };
      } else if (t.k === 'id' && t.v === 'in') {
        this.next();
        l = { t: 'in', e: l, tests: this.inTests() };
      } else return l;
    }
  }

  private inTests(): Ast[] {
    const interval = this.tryInterval();
    if (interval) return [interval];
    if (this.isOp('(')) {
      const save = this.pos;
      this.next();
      const items = this.testList('expression');
      if (this.eatOp(')')) return items;
      this.pos = save;
    }
    return [this.positiveUnaryTest('operand')];
  }

  /** An operand of a comparison: instance of over arithmetic. */
  private operand(): Ast {
    let l = this.additive();
    while (this.isKw('instance')) {
      this.next();
      this.expectKw('of');
      l = { t: 'instanceOf', e: l, type: this.type() };
    }
    return l;
  }

  private additive(): Ast {
    let l = this.multiplicative();
    for (;;) {
      const t = this.peek();
      if (t.k === 'op' && (t.v === '+' || t.v === '-')) {
        this.next();
        l = { t: 'arith', op: t.v, l, r: this.multiplicative() };
      } else return l;
    }
  }

  private multiplicative(): Ast {
    let l = this.exponent();
    for (;;) {
      const t = this.peek();
      if (t.k === 'op' && (t.v === '*' || t.v === '/')) {
        this.next();
        l = { t: 'arith', op: t.v, l, r: this.exponent() };
      } else return l;
    }
  }

  private exponent(): Ast {
    let l = this.unary();
    while (this.eatOp('**')) l = { t: 'arith', op: '**', l, r: this.unary() };
    return l;
  }

  private unary(): Ast {
    if (this.eatOp('-')) return { t: 'neg', e: this.unary() };
    return this.postfix();
  }

  private postfix(): Ast {
    let e = this.primary();
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const name = this.parseName(true);
        if (name === undefined) throw this.error('expected a name after "."', this.peek());
        e = { t: 'path', e, n: name };
      } else if (this.isOp('[') && !this.noFilter) {
        this.next();
        this.pushScope(['item']);
        const f = this.expression();
        this.popScope();
        this.expectOp(']');
        e = { t: 'filter', e, f };
      } else if (this.isOp('(')) {
        this.next();
        const saved = this.noFilter;
        this.noFilter = false;
        try {
          e = this.invocation(e);
        } finally {
          this.noFilter = saved;
        }
      } else return e;
    }
  }

  private invocation(f: Ast): Ast {
    if (this.eatOp(')')) return { t: 'call', f, args: [] };
    const save = this.pos;
    const first = this.parseName(true);
    if (first !== undefined && this.isOp(':')) {
      this.next();
      const args: [string, Ast][] = [[first, this.expression()]];
      while (this.eatOp(',')) {
        const name = this.parseName(true);
        if (name === undefined) throw this.error('expected a parameter name', this.peek());
        this.expectOp(':');
        args.push([name, this.expression()]);
      }
      this.expectOp(')');
      return { t: 'callNamed', f, args };
    }
    this.pos = save;
    const args = [this.expression()];
    while (this.eatOp(',')) args.push(this.expression());
    this.expectOp(')');
    return { t: 'call', f, args };
  }

  private primary(): Ast {
    const t = this.peek();
    switch (t.k) {
      case 'num':
        this.next();
        return { t: 'num', v: t.v };
      case 'str':
        this.next();
        return { t: 'str', v: t.v };
      case 'eof':
        throw this.error('unexpected end of input', t);
      case 'op':
        return this.primaryOp(t);
      case 'id':
        return this.primaryId(t);
    }
  }

  private primaryOp(t: Token): Ast {
    const saved = this.noFilter;
    this.noFilter = false;
    try {
      return this.primaryOpInner(t);
    } finally {
      this.noFilter = saved;
    }
  }

  private primaryOpInner(t: Token): Ast {
    switch (t.v) {
      case '?':
        this.next();
        return { t: 'input' };
      case '@': {
        this.next();
        const s = this.next();
        if (s.k !== 'str') throw this.error('expected a string after "@"', s);
        return { t: 'at', v: s.v };
      }
      case '[': {
        const interval = this.tryInterval();
        if (interval) return interval;
        this.next();
        const items: Ast[] = [];
        if (!this.eatOp(']')) {
          items.push(this.expression());
          while (this.eatOp(',')) items.push(this.expression());
          this.expectOp(']');
        }
        return { t: 'list', items };
      }
      case '(': {
        const interval = this.tryInterval();
        if (interval) return interval;
        this.next();
        const e = this.expression();
        this.expectOp(')');
        return e;
      }
      case ']': {
        const interval = this.tryInterval();
        if (interval) return interval;
        throw this.error('unexpected', t);
      }
      case '{':
        return this.contextLiteral();
      case '<':
      case '<=':
      case '>':
      case '>=':
      case '=':
      case '!=':
        this.next();
        return { t: 'unaryCmp', op: t.v as '<', e: this.operand() };
      default:
        throw this.error('unexpected', t);
    }
  }

  private primaryId(t: Token): Ast {
    const save = this.pos;
    if (RESERVED.has(t.v)) {
      const known = this.parseName();
      if (known !== undefined && this.pos > t.e) return { t: 'name', n: known };
      this.pos = save;
      switch (t.v) {
        case 'true':
        case 'false':
          this.next();
          return { t: 'bool', v: t.v === 'true' };
        case 'null':
          this.next();
          return { t: 'null' };
        case 'if': {
          this.next();
          const c = this.expression();
          this.expectKw('then');
          const a = this.expression();
          this.expectKw('else');
          return { t: 'if', c, a, b: this.expression() };
        }
        case 'for': {
          this.next();
          const scope = this.pushScope(['partial']);
          const iters = this.iterators(scope);
          this.expectKw('return');
          const body = this.expression();
          this.popScope();
          return { t: 'for', iters, body };
        }
        case 'some':
        case 'every': {
          this.next();
          const scope = this.pushScope();
          const iters = this.iterators(scope);
          this.expectKw('satisfies');
          const cond = this.expression();
          this.popScope();
          return { t: t.v, iters, cond };
        }
        case 'function':
          return this.functionDefinition();
        default:
          throw this.error('unexpected keyword', t);
      }
    }
    const name = this.parseName();
    if (name === undefined) throw this.error('expected a name', t);
    return { t: 'name', n: name };
  }

  private iterators(scope: Set<string>): Iter[] {
    const iters: Iter[] = [];
    do {
      const name = this.parseName();
      if (name === undefined) throw this.error('expected an iteration variable', this.peek());
      this.expectKw('in');
      const e = this.expression();
      const iter: Iter = { n: name, e };
      if (this.eatOp('..')) iter.to = this.expression();
      iters.push(iter);
      this.declare(scope, name);
    } while (this.eatOp(','));
    return iters;
  }

  private functionDefinition(): Ast {
    this.expectKw('function');
    this.expectOp('(');
    const params: { n: string; type?: FeelType }[] = [];
    if (!this.eatOp(')')) {
      do {
        const n = this.parseName(true);
        if (n === undefined) throw this.error('expected a parameter name', this.peek());
        const param: { n: string; type?: FeelType } = { n };
        if (this.eatOp(':')) param.type = this.type();
        params.push(param);
      } while (this.eatOp(','));
      this.expectOp(')');
    }
    const external = this.eatKw('external');
    this.pushScope(params.map((p) => p.n));
    const body = this.expression();
    this.popScope();
    return { t: 'fn', params, body, external };
  }

  private contextLiteral(): Ast {
    this.expectOp('{');
    const scope = this.pushScope();
    const entries: [string, Ast][] = [];
    if (!this.eatOp('}')) {
      do {
        const t = this.peek();
        let key: string | undefined;
        if (t.k === 'str') {
          this.next();
          key = t.v;
        } else {
          key = this.parseName(true);
          if (!this.isOp(':')) {
            // A key may hold the additional name symbols (`{foo+bar: 1}`); it runs to the colon.
            const colon = this.src.indexOf(':', t.s);
            const raw = colon < 0 ? '' : this.src.slice(t.s, colon);
            if (!/^[\p{L}\p{N}\p{M}_$'\u2019+\-*/.\s?\u{10000}-\u{EFFFF}]+$/u.test(raw)) throw this.error('expected ":"', this.peek());
            key = normalizeName(raw);
            this.pos = colon;
          }
        }
        if (key === undefined) throw this.error('expected a context key', t);
        this.expectOp(':');
        entries.push([key, this.expression()]);
        this.declare(scope, key);
      } while (this.eatOp(','));
      this.expectOp('}');
    }
    this.popScope();
    return { t: 'ctx', entries };
  }

  private type(): FeelType {
    const t = this.peek();
    if (t.k !== 'id') throw this.error('expected a type', t);
    const generic = (name: string) => t.v === name && this.lex(this.posAfterSkip(t.e)).v === '<';
    if (generic('list') || generic('range')) {
      this.next();
      this.expectOp('<');
      const item = this.type();
      this.closeAngle();
      return { kind: t.v as 'list', item };
    }
    if (generic('context')) {
      this.next();
      this.expectOp('<');
      const fields: { name: string; type: FeelType }[] = [];
      if (!this.eatCloseAngle()) {
        do {
          const name = this.peek().k === 'str' ? this.next().v : this.parseName(true);
          if (name === undefined) throw this.error('expected a field name', this.peek());
          this.expectOp(':');
          fields.push({ name, type: this.type() });
        } while (this.eatOp(','));
        this.closeAngle();
      }
      return { kind: 'context', fields };
    }
    if (generic('function')) {
      this.next();
      this.expectOp('<');
      const parameters: FeelType[] = [];
      if (!this.eatCloseAngle()) {
        do parameters.push(this.type());
        while (this.eatOp(','));
        this.closeAngle();
      }
      this.expectOp('->');
      return { kind: 'function', parameters, result: this.type() };
    }
    for (const [text, kind] of [
      ['date and time', 'dateTime'],
      ['days and time duration', 'daysTimeDuration'],
      ['years and months duration', 'yearsMonthsDuration'],
    ] as const) {
      const end = this.matchName(text, t.s);
      if (end >= 0) {
        this.pos = end;
        return { kind };
      }
    }
    this.next();
    let name = t.v;
    while (this.isOp('.')) {
      this.next();
      const part = this.next();
      if (part.k !== 'id') throw this.error('expected a type name', part);
      name += `.${part.v}`;
    }
    const simple: Record<string, FeelType> = {
      Any: { kind: 'any' },
      Null: { kind: 'null' },
      number: { kind: 'number' },
      string: { kind: 'string' },
      boolean: { kind: 'boolean' },
      date: { kind: 'date' },
      time: { kind: 'time' },
      list: { kind: 'list', item: { kind: 'any' } },
      range: { kind: 'range', item: { kind: 'any' } },
      context: { kind: 'context', fields: [] },
      function: { kind: 'function', result: { kind: 'any' } },
    };
    return simple[name] ?? { kind: 'named', name };
  }

  private posAfterSkip(at: number): number {
    const save = this.pos;
    this.pos = at;
    this.skip();
    const p = this.pos;
    this.pos = save;
    return p;
  }

  // `>>` never lexes as one token here, but `>=` might follow a nested generic (`list<list<number>>=`); close one `>`.
  private closeAngle(): void {
    if (!this.eatCloseAngle()) throw this.error('expected ">"', this.peek());
  }

  private eatCloseAngle(): boolean {
    const t = this.peek();
    if (t.k === 'op' && t.v === '>') {
      this.next();
      return true;
    }
    if (t.k === 'op' && t.v === '>=') {
      this.pos = t.s + 1;
      return true;
    }
    return false;
  }
}

/** Collapses whitespace in a name, the normal form for scope lookups. */
export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/gu, ' ');
}

export function parseExpression(source: string, names: readonly string[]): Ast {
  return new Parser(source, names).parseExpressionTop();
}

export function parseUnaryTests(source: string, names: readonly string[]): Ast {
  return new Parser(source, names).parseUnaryTestsTop();
}
