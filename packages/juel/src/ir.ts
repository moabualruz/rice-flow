// The BPMN IR side of the package: the stored program form (`IrJuelProgram`, without the fields the AST determines), the
// facts derived from an AST, and a compiler with the shape of the BPMN compiler's `languages.juel` seam.

import type { IrJuelProgram, JuelExpectedType, JuelNode, JuelProgram } from './types.js';

export interface JuelAstFacts {
  /** Top level identifiers the AST reads, sorted. */
  readonly identifiers: readonly string[];
  /** Function keys (`prefix:name`, or `name` when unprefixed) the AST calls, sorted. */
  readonly functions: readonly string[];
  /** True when the AST holds no evaluation part. */
  readonly literal: boolean;
}

/** Derives what a full program records from its AST alone. */
export function analyzeJuelAst(ast: JuelNode): JuelAstFacts {
  const identifiers = new Set<string>();
  const functions = new Set<string>();
  let literal = true;
  const pending: JuelNode[] = [ast];
  while (pending.length > 0) {
    const node = pending.pop() as JuelNode;
    switch (node.k) {
      case 'composite':
        pending.push(...node.parts);
        break;
      case 'eval':
        literal = false;
        pending.push(node.expr);
        break;
      case 'ident':
        identifiers.add(node.name);
        break;
      case 'member':
        pending.push(node.base, node.property);
        break;
      case 'call':
        pending.push(node.base, node.method, ...node.args);
        break;
      case 'function':
        functions.add(node.prefix === '' ? node.name : `${node.prefix}:${node.name}`);
        pending.push(...node.args);
        break;
      case 'unary':
        pending.push(node.arg);
        break;
      case 'binary':
        pending.push(node.left, node.right);
        break;
      case 'choice':
        pending.push(node.test, node.then, node.else);
        break;
      case 'list':
        pending.push(...node.items);
        break;
      case 'map':
        for (const [, item] of node.entries) pending.push(item);
        break;
      default:
        break;
    }
  }
  return { identifiers: [...identifiers].sort(), functions: [...functions].sort(), literal };
}

/** The expected type of either program form (`object` when the IR form omits it). */
export const expectedTypeOf = (program: JuelProgram | IrJuelProgram): JuelExpectedType => program.expectedType ?? 'object';

/** The full program for either form: the IR form gets its identifiers, functions and literal flag from the AST. */
export function toJuelProgram(program: JuelProgram | IrJuelProgram): JuelProgram {
  if ('identifiers' in program && 'functions' in program && 'literal' in program) return program as JuelProgram;
  return { kind: 'juel', source: program.source, ast: program.ast, expectedType: expectedTypeOf(program), ...analyzeJuelAst(program.ast), evaluator: program.evaluator };
}

/** The form the BPMN IR stores: kind, source, AST, the expected type unless it is `object`, and the evaluator identity. */
export function toIrJuelProgram(program: JuelProgram | IrJuelProgram): IrJuelProgram {
  const expectedType = expectedTypeOf(program);
  return {
    kind: 'juel',
    source: program.source,
    ast: program.ast,
    ...(expectedType === 'object' ? {} : { expectedType }),
    evaluator: program.evaluator,
  };
}
