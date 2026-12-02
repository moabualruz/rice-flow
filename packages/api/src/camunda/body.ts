// Request body binding with Camunda 8.10's observable behavior: strict properties and scalar types (no coercion between strings, numbers and booleans), case-insensitive enums and the
// exact detail texts of its binding errors (golden fixtures, title `Bad Request`):
//
//   malformed JSON                 Failed to read request
//   unknown property or bad type   Request property [<dotted path>] cannot be parsed
//   enum value outside the set     Unexpected value '<v>' for enum field '<name>'. Use any of the following values: [<A, B>]
//
// A schema describes one request shape; `bind` returns the bound value with nulls removed or throws the first error in
// document order.
import { bindingError } from './problem.js';

export type Schema =
  | { readonly t: 'string' }
  | { readonly t: 'int' }
  | { readonly t: 'bool' }
  | { readonly t: 'enum'; readonly values: readonly string[] }
  | { readonly t: 'object'; readonly fields: Readonly<Record<string, Schema>> }
  /** A JSON object with free content (variables, custom headers). */
  | { readonly t: 'map' }
  | { readonly t: 'array'; readonly items: Schema }
  /** Any JSON value. */
  | { readonly t: 'any' }
  /** A scalar or an advanced filter operator object over the scalar schema. */
  | { readonly t: 'filter'; readonly scalar: Schema };

export const str: Schema = { t: 'string' };
export const int: Schema = { t: 'int' };
export const bool: Schema = { t: 'bool' };
export const map: Schema = { t: 'map' };
export const any: Schema = { t: 'any' };
export const enumOf = (values: readonly string[]): Schema => ({ t: 'enum', values });
export const obj = (fields: Readonly<Record<string, Schema>>): Schema => ({ t: 'object', fields });
export const arr = (items: Schema): Schema => ({ t: 'array', items });
export const filterOf = (scalar: Schema): Schema => ({ t: 'filter', scalar });

const FILTER_OPERATORS = ['$eq', '$neq', '$exists', '$in', '$notIn', '$like', '$gt', '$gte', '$lt', '$lte'];

const cannotParse = (path: string) => bindingError(`Request property [${path}] cannot be parsed`);

export function parseJson(raw: Buffer): unknown {
  if (raw.length === 0) return undefined;
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw bindingError('Failed to read request');
  }
}

function scalar(schema: Schema, value: unknown, path: string, name: string): unknown {
  switch (schema.t) {
    case 'string':
      if (typeof value === 'string') return value;
      throw cannotParse(path);
    case 'int':
      if (typeof value === 'number' && Number.isInteger(value)) return value;
      throw cannotParse(path);
    case 'bool':
      if (typeof value === 'boolean') return value;
      throw cannotParse(path);
    case 'enum': {
      if (typeof value === 'object') throw cannotParse(path);
      const text = String(value);
      const match = schema.values.find((candidate) => candidate.toUpperCase() === text.toUpperCase());
      if (match === undefined) throw bindingError(`Unexpected value '${text}' for enum field '${name}'. Use any of the following values: [${schema.values.join(', ')}]`);
      return match;
    }
    default:
      throw new Error(`not a scalar schema: ${schema.t}`);
  }
}

function bindValue(schema: Schema, value: unknown, path: string, name: string): unknown {
  if (value === null || value === undefined) return undefined;
  switch (schema.t) {
    case 'any':
      return value;
    case 'map':
      if (typeof value !== 'object' || Array.isArray(value)) throw cannotParse(path);
      return value;
    case 'array': {
      if (!Array.isArray(value)) throw cannotParse(path);
      return value.map((item, index) => bindValue(schema.items, item, `${path}[${index}]`, name)).filter((item) => item !== undefined);
    }
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) throw cannotParse(path);
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const fieldSchema = schema.fields[key];
        const fieldPath = path ? `${path}.${key}` : key;
        if (!fieldSchema) throw cannotParse(fieldPath);
        const bound = bindValue(fieldSchema, item, fieldPath, key);
        if (bound !== undefined) out[key] = bound;
      }
      return out;
    }
    case 'filter': {
      if (typeof value !== 'object' || Array.isArray(value)) return scalar(schema.scalar, value, path, name);
      const out: Record<string, unknown> = {};
      for (const [operator, operand] of Object.entries(value as Record<string, unknown>)) {
        const operatorPath = `${path}.${operator}`;
        if (!FILTER_OPERATORS.includes(operator)) throw cannotParse(operatorPath);
        if (operand === null || operand === undefined) continue;
        if (operator === '$exists') out[operator] = scalar(bool, operand, operatorPath, operator);
        else if (operator === '$in' || operator === '$notIn') {
          if (!Array.isArray(operand)) throw cannotParse(operatorPath);
          out[operator] = operand.map((item, index) => scalar(schema.scalar, item, `${operatorPath}[${index}]`, name));
        } else if (operator === '$like') out[operator] = scalar(str, operand, operatorPath, operator);
        else out[operator] = scalar(schema.scalar, operand, operatorPath, name);
      }
      return out;
    }
    default:
      return scalar(schema, value, path, name);
  }
}

/** Binds a parsed JSON body to a schema; undefined (no body) binds to an empty object. */
export function bind<T = Record<string, unknown>>(schema: Schema, value: unknown): T {
  if (value === undefined) return {} as T;
  return bindValue(schema, value, '', '') as T;
}
