// Camunda 8 expression text: a value with a leading `=` is FEEL, anything else is a static literal. FEEL is precompiled
// through the injected C1 compiler so the IR stores programs, never raw text; a compile failure is an error diagnostic.

import type { IrExpression } from '@moabualruz/rice-flow-bpmn';
import type { FeelProgram } from '@moabualruz/rice-flow-feel';
import type { Diagnostics } from './diagnostics.js';
import { type FeelCompiler, isFeelDiagnostics, isFeelProgram } from './feel.js';

/** Static root attributes live in the base XML, outside the expression fragments. */
export function rootExpressionSite(type: string): 'name' | 'errorCode' | 'escalationCode' | undefined {
  switch (type) {
    case 'bpmn:Message':
    case 'bpmn:Signal':
      return 'name';
    case 'bpmn:Error':
      return 'errorCode';
    case 'bpmn:Escalation':
      return 'escalationCode';
    default:
      return undefined;
  }
}

export class ExpressionReader {
  constructor(
    readonly feel: FeelCompiler,
    readonly diagnostics: Diagnostics,
    readonly prefix: string,
  ) {}

  /** FEEL source to a program, or undefined with an error diagnostic. */
  compile(raw: string, element: string, field: string): FeelProgram | undefined {
    // Camunda FEEL accepts line breaks inside string literals; DMN 1.5 FEEL (grammar rule 35) does not. Escaping them keeps
    // the value and makes the text standard FEEL.
    const source = escapeStringLineBreaks(raw);
    if (source !== raw) this.diagnostics.info(`${this.prefix}.feel-string-line-break`, `${field}: line breaks inside a FEEL string literal were escaped`, element);
    const result = this.feel.compileExpression(source, []);
    if (isFeelDiagnostics(result)) {
      const detail = result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
      this.diagnostics.error(`${this.prefix}.feel-invalid`, `${field}: FEEL does not compile (${detail}): ${source}`, element);
      return undefined;
    }
    return result;
  }

  /** A value that is FEEL when it starts with `=` and a static literal otherwise. */
  value(raw: string | undefined, element: string, field: string): IrExpression | undefined {
    if (raw === undefined) return undefined;
    if (raw.startsWith('=')) return this.compile(raw.slice(1).trim(), element, field);
    return raw;
  }

  /** A value that is always FEEL; the leading `=` is optional, as in conditions and collection expressions. */
  feelOnly(raw: string | undefined, element: string, field: string): FeelProgram | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    const text = raw.trim();
    return this.compile(text.startsWith('=') ? text.slice(1).trim() : text, element, field);
  }
}

/** The Camunda 8 text of an IR expression: `=` plus FEEL source, or the literal. XPath and JUEL have no Camunda 8 form. */
export function writeCamunda8(expression: IrExpression): string {
  if (typeof expression === 'string') return expression.startsWith('=') ? `=${JSON.stringify(expression)}` : expression;
  if (isFeelProgram(expression)) return `=${expression.source}`;
  throw new Error(`a ${expression.kind} expression has no Camunda 8 form: ${expression.source}`);
}

/** Replaces raw CR and LF inside FEEL string literals with backslash r and backslash n escapes; text outside strings is unchanged. */
export function escapeStringLineBreaks(source: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inString && c === '\\') {
      out += c + (source[i + 1] ?? '');
      i++;
    } else if (c === '"') {
      inString = !inString;
      out += c;
    } else if (inString && c === '\n') out += '\\n';
    else if (inString && c === '\r') out += '\\r';
    else out += c;
  }
  return out;
}
