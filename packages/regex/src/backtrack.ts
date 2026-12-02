// A backtracking java.util.regex matcher that charges every step to the evaluation's step budget, so a catastrophic
// pattern fails with `juel.limit` instead of hanging. It serves what RE2 cannot express (backreferences, lookaround,
// atomic groups, possessive quantifiers); everything else runs on re2js in linear time (engine.ts).

import { caseVariants } from './fold.js';
import { type CharSet, JavaRegexSyntaxError, type Node, type Pattern } from './syntax.js';

/** Charges evaluation steps; throws when the budget is exhausted. */
export type Charge = (steps: number) => void;

/** Group spans: [start0, end0, start1, end1, ...], -1 when a group did not participate. */
export type Spans = number[];

const isLineTerminator = (c: number): boolean => c === 10 || c === 13 || c === 0x85 || c === 0x2028 || c === 0x2029;
const isAsciiWord = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

const UNICODE_PROPERTY_CACHE = new Map<string, RegExp | null>();

/** A single-character test through the host's Unicode property tables: linear, it only ever sees one character. */
function unicodeProperty(name: string): RegExp {
  let re = UNICODE_PROPERTY_CACHE.get(name);
  if (re === undefined) {
    const candidates = name.startsWith('Is')
      ? [`\\p{Script=${name.slice(2)}}`, `\\p{${name.slice(2)}}`]
      : name.startsWith('In')
        ? []
        : [`\\p{${name}}`, `\\p{General_Category=${name}}`];
    re = null;
    for (const candidate of candidates) {
      try {
        re = new RegExp(`^${candidate}$`, 'u');
        break;
      } catch {
        // try the next spelling
      }
    }
    UNICODE_PROPERTY_CACHE.set(name, re);
  }
  if (!re) throw new JavaRegexSyntaxError(`unknown character property ${name}`);
  return re;
}

/** POSIX classes as java.util.regex defines them (US-ASCII only). */
const POSIX: Readonly<Record<string, (c: number) => boolean>> = {
  Lower: (c) => c >= 97 && c <= 122,
  Upper: (c) => c >= 65 && c <= 90,
  ASCII: (c) => c <= 0x7f,
  Alpha: (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122),
  Digit: (c) => c >= 48 && c <= 57,
  Alnum: (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122),
  Punct: (c) => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126),
  Graph: (c) => c >= 33 && c <= 126,
  Print: (c) => c >= 32 && c <= 126,
  Blank: (c) => c === 32 || c === 9,
  Cntrl: (c) => c < 32 || c === 127,
  XDigit: (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102),
  Space: (c) => c === 32 || (c >= 9 && c <= 13),
};

export function predicate(name: string): (c: number) => boolean {
  switch (name) {
    case 'digit':
      return (c) => c >= 48 && c <= 57;
    case 'word':
      return isAsciiWord;
    case 'space':
      return (c) => c === 32 || (c >= 9 && c <= 13);
    case 'hspace':
      return (c) => c === 32 || c === 9 || c === 0xa0 || c === 0x1680 || c === 0x180e || (c >= 0x2000 && c <= 0x200a) || c === 0x202f || c === 0x205f || c === 0x3000;
    case 'vspace':
      return (c) => (c >= 10 && c <= 13) || c === 0x85 || c === 0x2028 || c === 0x2029;
    default: {
      const property = name.slice(2);
      const posix = POSIX[property];
      if (posix) return posix;
      const javaNames: Readonly<Record<string, string>> = {
        javaLowerCase: 'Ll',
        javaUpperCase: 'Lu',
        javaWhitespace: 'White_Space',
        javaLetter: 'L',
        javaDigit: 'Nd',
        javaLetterOrDigit: 'L',
      };
      if (property === 'javaLetterOrDigit') {
        const letter = unicodeProperty('L');
        const digit = unicodeProperty('Nd');
        return (c) => letter.test(String.fromCharCode(c)) || digit.test(String.fromCharCode(c));
      }
      const re = unicodeProperty(javaNames[property] ?? property);
      return (c) => re.test(String.fromCharCode(c));
    }
  }
}

function setContains(set: CharSet, c: number): boolean {
  switch (set.t) {
    case 'range':
      return c >= set.from && c <= set.to;
    case 'pred':
      return predicate(set.name)(c);
    case 'union':
      return set.items.some((item) => setContains(item, c)) !== set.negated;
    case 'and':
      return setContains(set.left, c) && setContains(set.right, c);
  }
}

/** Membership with case folding at the leaves, so a negated class is negated after folding. */
function setContainsFolded(set: CharSet, variants: readonly number[]): boolean {
  switch (set.t) {
    case 'range':
    case 'pred':
      return variants.some((v) => setContains(set, v));
    case 'union':
      return set.items.some((item) => setContainsFolded(item, variants)) !== set.negated;
    case 'and':
      return setContainsFolded(set.left, variants) && setContainsFolded(set.right, variants);
  }
}

export function setMatches(set: CharSet, c: number, i: boolean, u = false): boolean {
  return i ? setContainsFolded(set, caseVariants(c, u)) : setContains(set, c);
}

type Cont = (pos: number) => boolean;

/** A compiled backtracking matcher for one parsed pattern. */
export class Backtracker {
  constructor(private readonly pattern: Pattern) {}

  get groups(): number {
    return this.pattern.groups;
  }

  /** The first match starting at or after `from`, or undefined. */
  find(input: string, from: number, charge: Charge): Spans | undefined {
    for (let start = from; start <= input.length; start++) {
      const spans = this.at(input, start, from, charge, () => true);
      if (spans) return spans;
    }
    return undefined;
  }

  /** A match of the whole input (`String.matches`). */
  matchesWhole(input: string, charge: Charge): boolean {
    return this.at(input, 0, 0, charge, (end) => end === input.length) !== undefined;
  }

  private at(input: string, start: number, searchStart: number, charge: Charge, accept: Cont): Spans | undefined {
    const caps: number[] = new Array(2 * (this.pattern.groups + 1)).fill(-1);
    const run = new Run(input, caps, charge, searchStart);
    let end = -1;
    const ok = run.m(this.pattern.root, start, (pos) => {
      if (!accept(pos)) return false;
      end = pos;
      return true;
    });
    if (!ok) return undefined;
    caps[0] = start;
    caps[1] = end;
    return caps;
  }
}

class Run {
  constructor(
    private readonly input: string,
    private readonly caps: number[],
    private readonly charge: Charge,
    private readonly searchStart: number,
  ) {}

  private code(pos: number): number {
    return this.input.charCodeAt(pos);
  }

  m(node: Node, pos: number, k: Cont): boolean {
    this.charge(1);
    const input = this.input;
    switch (node.t) {
      case 'empty':
        return k(pos);
      case 'char': {
        if (pos >= input.length) return false;
        const c = this.code(pos);
        return (c === node.code || (node.i && caseVariants(c, node.u === true).includes(node.code))) && k(pos + 1);
      }
      case 'set':
        return pos < input.length && setMatches(node.set, this.code(pos), node.i, node.u === true) && k(pos + 1);
      case 'any':
        return pos < input.length && (node.s || !isLineTerminator(this.code(pos))) && k(pos + 1);
      case 'seq':
        return this.seq(node.items, 0, pos, k);
      case 'alt':
        for (const item of node.items) if (this.m(item, pos, k)) return true;
        return false;
      case 'group': {
        if (node.index === undefined) return this.m(node.body, pos, k);
        const slot = 2 * node.index;
        const [oldStart, oldEnd] = [this.caps[slot], this.caps[slot + 1]];
        const ok = this.m(node.body, pos, (end) => {
          const [s, e] = [this.caps[slot], this.caps[slot + 1]];
          this.caps[slot] = pos;
          this.caps[slot + 1] = end;
          if (k(end)) return true;
          this.caps[slot] = s;
          this.caps[slot + 1] = e;
          return false;
        });
        if (!ok) {
          this.caps[slot] = oldStart;
          this.caps[slot + 1] = oldEnd;
        }
        return ok;
      }
      case 'atomic':
        return this.atomic(node.body, pos, k);
      case 'look':
        return this.look(node, pos, k);
      case 'repeat':
        if (node.mode === 'possessive') return this.atomic({ t: 'repeat', body: node.body, min: node.min, max: node.max, mode: 'greedy' }, pos, k);
        return this.repeat(node, 0, pos, k);
      case 'backref': {
        const [s, e] = [this.caps[2 * node.index], this.caps[2 * node.index + 1]];
        if (s < 0 || e < 0) return false;
        const length = e - s;
        if (pos + length > input.length) return false;
        for (let j = 0; j < length; j++) {
          const a = this.code(s + j);
          const b = this.code(pos + j);
          if (a !== b && !(node.i && caseVariants(a, node.u === true).includes(b))) return false;
        }
        return k(pos + length);
      }
      case 'assert':
        return this.assert(node, pos) && k(pos);
    }
  }

  private seq(items: readonly Node[], index: number, pos: number, k: Cont): boolean {
    if (index === items.length) return k(pos);
    return this.m(items[index], pos, (next) => this.seq(items, index + 1, next, k));
  }

  /** Greedy or lazy repetition. Past the minimum, an iteration must consume input, which ends empty loops. */
  private repeat(node: Extract<Node, { t: 'repeat' }>, count: number, pos: number, k: Cont): boolean {
    if (count < node.min) return this.m(node.body, pos, (next) => this.repeat(node, count + 1, next, k));
    const more = (): boolean => count < node.max && this.m(node.body, pos, (next) => next !== pos && this.repeat(node, count + 1, next, k));
    return node.mode === 'lazy' ? k(pos) || more() : more() || k(pos);
  }

  /** Matches `body` once, keeps its first success and never backtracks into it. */
  private atomic(body: Node, pos: number, k: Cont): boolean {
    const saved = [...this.caps];
    let end = -1;
    let snapshot: number[] = [];
    if (
      !this.m(body, pos, (p) => {
        end = p;
        snapshot = [...this.caps];
        return true;
      })
    ) {
      this.restore(saved);
      return false;
    }
    this.restore(snapshot);
    if (k(end)) return true;
    this.restore(saved);
    return false;
  }

  private look(node: Extract<Node, { t: 'look' }>, pos: number, k: Cont): boolean {
    const saved = [...this.caps];
    let found: boolean;
    let snapshot: number[] = saved;
    const keep = (): boolean => {
      snapshot = [...this.caps];
      return true;
    };
    if (node.ahead) found = this.m(node.body, pos, keep);
    else {
      found = false;
      for (let start = pos; start >= 0 && !found; start--) found = this.m(node.body, start, (end) => end === pos && keep());
    }
    if (found === node.negated) {
      this.restore(saved);
      return false;
    }
    this.restore(node.negated ? saved : snapshot);
    if (k(pos)) return true;
    this.restore(saved);
    return false;
  }

  private restore(values: readonly number[]): void {
    for (let j = 0; j < values.length; j++) this.caps[j] = values[j];
  }

  private assert(node: Extract<Node, { t: 'assert' }>, pos: number): boolean {
    const input = this.input;
    const length = input.length;
    const before = pos > 0 ? this.code(pos - 1) : -1;
    const at = pos < length ? this.code(pos) : -1;
    switch (node.kind) {
      case 'bol':
        if (!node.m) return pos === 0;
        // Multiline: at the start, or after a line terminator that is not the last character (and not inside \r\n).
        return pos === 0 || (pos < length && isLineTerminator(before) && !(before === 13 && at === 10));
      case 'eol':
        if (node.m) return pos === length || (isLineTerminator(at) && !(at === 10 && before === 13));
        return this.atEndz(pos);
      case 'start':
        return pos === 0;
      case 'last':
        return pos === this.searchStart;
      case 'end':
        return pos === length;
      case 'endz':
        return this.atEndz(pos);
      case 'word':
      case 'nonword': {
        const word = (c: number): boolean => c >= 0 && (isAsciiWord(c) || predicate('p:L')(c) || predicate('p:Nd')(c));
        const boundary = word(before) !== word(at);
        return node.kind === 'word' ? boundary : !boundary;
      }
    }
  }

  /** At the end, or before a final line terminator (`\Z`, and `$` outside multiline mode). */
  private atEndz(pos: number): boolean {
    const length = this.input.length;
    if (pos === length) return true;
    if (pos === length - 1) return isLineTerminator(this.code(pos)) && !(this.code(pos) === 10 && pos > 0 && this.code(pos - 1) === 13);
    return pos === length - 2 && this.code(pos) === 13 && this.code(pos + 1) === 10;
  }
}
