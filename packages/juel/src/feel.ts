// The exact FEEL translation of a JUEL program. EL and FEEL disagree on almost every operand outside literals: EL coerces
// strings to numbers and booleans, fails on an unknown identifier where FEEL yields null, and keeps Long, Double and
// BigDecimal apart. So a program translates only when it reads no identifier and calls no function: it is a constant, and
// its FEEL form is the literal of its value. Everything else stays JUEL and runs on the JUEL evaluator.

import { decimalToPlainString, parseDecimal } from './numbers.js';
import type { Json } from './types.js';

function feelString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function feelNumber(value: number): string {
  const text = String(value);
  if (!/e/i.test(text)) return text;
  const decimal = parseDecimal(text);
  return decimal ? decimalToPlainString(decimal) : text;
}

/** The FEEL literal that evaluates to exactly this JSON value. */
export function feelLiteral(value: Json): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return feelNumber(value);
  if (typeof value === 'string') return feelString(value);
  if (Array.isArray(value)) return `[${value.map(feelLiteral).join(', ')}]`;
  return `{${Object.entries(value as { readonly [key: string]: Json })
    .map(([key, item]) => `${feelString(key)}: ${feelLiteral(item)}`)
    .join(', ')}}`;
}
