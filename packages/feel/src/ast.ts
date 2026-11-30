// The serializable FEEL AST stored in FeelProgram.ast. Every node is plain JSON (no functions, no Maps, no undefined),
// so a compiled program round-trips through JSON and the IR can hash and store it.
import type { FeelType } from './types.js';

export type Ast =
  | { t: 'num'; v: string }
  | { t: 'str'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'null' }
  | { t: 'name'; n: string }
  | { t: 'input' }
  | { t: 'at'; v: string }
  | { t: 'list'; items: Ast[] }
  | { t: 'ctx'; entries: [string, Ast][] }
  | { t: 'path'; e: Ast; n: string }
  | { t: 'filter'; e: Ast; f: Ast }
  | { t: 'call'; f: Ast; args: Ast[] }
  | { t: 'callNamed'; f: Ast; args: [string, Ast][] }
  | { t: 'arith'; op: '+' | '-' | '*' | '/' | '**'; l: Ast; r: Ast }
  | { t: 'neg'; e: Ast }
  | { t: 'cmp'; op: '=' | '!=' | '<' | '<=' | '>' | '>='; l: Ast; r: Ast }
  | { t: 'between'; e: Ast; lo: Ast; hi: Ast }
  | { t: 'in'; e: Ast; tests: Ast[] }
  | { t: 'and'; l: Ast; r: Ast }
  | { t: 'or'; l: Ast; r: Ast }
  | { t: 'if'; c: Ast; a: Ast; b: Ast }
  | { t: 'for'; iters: Iter[]; body: Ast }
  | { t: 'some' | 'every'; iters: Iter[]; cond: Ast }
  | { t: 'instanceOf'; e: Ast; type: FeelType }
  | { t: 'fn'; params: { n: string; type?: FeelType }[]; body: Ast; external: boolean }
  | { t: 'interval'; lo: Ast | null; hi: Ast | null; loIn: boolean; hiIn: boolean }
  | { t: 'unaryCmp'; op: '=' | '!=' | '<' | '<=' | '>' | '>='; e: Ast }
  | { t: 'tests'; items: Ast[]; negated: boolean }
  | { t: 'any' };

export interface Iter {
  n: string;
  e: Ast;
  /** Set for `i in a..b` iteration contexts. */
  to?: Ast;
}
