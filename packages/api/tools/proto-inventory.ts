// Reads the RPC inventory from a temporalio/api proto tree: every WorkflowService and OperatorService RPC, its request
// message, the field number of the request's top-level `namespace` field, and its `google.api.http` bindings. The parser
// covers the regular shape these service files use (one rpc per block, `option (google.api.http) = { ... }` with
// `additional_bindings`); anything else it cannot read fails loudly rather than being skipped.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface HttpBinding {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly body: string | null;
}

export interface RpcInventoryEntry {
  readonly service: 'WorkflowService' | 'OperatorService';
  readonly rpc: string;
  readonly grpcPath: string;
  readonly request: string;
  readonly response: string;
  readonly namespaceField: number | null;
  /** Every binding, including the bare `/namespaces/...` and `/cluster/...` twins. */
  readonly http: readonly HttpBinding[];
}

export const SERVICES = [
  { service: 'WorkflowService', pkg: 'temporal.api.workflowservice.v1', dir: 'temporal/api/workflowservice/v1' },
  { service: 'OperatorService', pkg: 'temporal.api.operatorservice.v1', dir: 'temporal/api/operatorservice/v1' },
] as const;

/** Removes `//` and block comments outside string literals. */
export function stripComments(source: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] as string;
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) throw new Error('unterminated block comment');
      i = end + 1;
    } else out += ch;
  }
  return out;
}

/** The index just past the brace that closes the one at `open`. */
function closingBrace(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"') {
      i = source.indexOf('"', i + 1);
      if (i === -1) throw new Error('unterminated string');
    } else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error('unbalanced braces');
}

function parseBindingBlock(block: string): HttpBinding[] {
  const bindings: HttpBinding[] = [];
  let own = block;
  const nested: string[] = [];
  for (;;) {
    const at = own.search(/additional_bindings\s*\{/);
    if (at === -1) break;
    const open = own.indexOf('{', at);
    const close = closingBrace(own, open);
    nested.push(own.slice(open + 1, close - 1));
    own = own.slice(0, at) + own.slice(close);
  }
  const verbs = [...own.matchAll(/\b(get|post|put|patch|delete)\s*:\s*"([^"]*)"/g)];
  if (verbs.length !== 1) throw new Error(`expected one HTTP verb in binding, found ${verbs.length}: ${own.trim()}`);
  const verb = verbs[0] as RegExpMatchArray;
  const body = /\bbody\s*:\s*"([^"]*)"/.exec(own);
  bindings.push({ method: (verb[1] as string).toUpperCase() as HttpBinding['method'], path: verb[2] as string, body: body ? (body[1] as string) : null });
  for (const inner of nested) bindings.push(...parseBindingBlock(inner));
  return bindings;
}

export function parseService(source: string, serviceName: string): { rpc: string; request: string; response: string; http: HttpBinding[] }[] {
  const text = stripComments(source);
  const head = new RegExp(`\\bservice\\s+${serviceName}\\s*\\{`).exec(text);
  if (!head) throw new Error(`service ${serviceName} not found`);
  const open = text.indexOf('{', head.index);
  const body = text.slice(open + 1, closingBrace(text, open) - 1);
  const rpcs: { rpc: string; request: string; response: string; http: HttpBinding[] }[] = [];
  const pattern = /\brpc\s+(\w+)\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?([\w.]+)\s*\)\s*([{;])/g;
  for (let match = pattern.exec(body); match; match = pattern.exec(body)) {
    if (match[2] || match[4]) throw new Error(`streaming rpc ${match[1]} is not supported by the unary proxy`);
    let http: HttpBinding[] = [];
    if (match[6] === '{') {
      const blockOpen = match.index + match[0].length - 1;
      const blockClose = closingBrace(body, blockOpen);
      const block = body.slice(blockOpen + 1, blockClose - 1);
      const option = /option\s*\(\s*google\.api\.http\s*\)\s*=\s*\{/.exec(block);
      if (option) {
        const optionOpen = block.indexOf('{', option.index);
        http = parseBindingBlock(block.slice(optionOpen + 1, closingBrace(block, optionOpen) - 1));
      }
      pattern.lastIndex = blockClose;
    }
    rpcs.push({ rpc: match[1] as string, request: match[3] as string, response: match[5] as string, http });
  }
  return rpcs;
}

/** Field number of each message's top-level `string namespace = N;` (null when the message has none). */
export function parseNamespaceFields(source: string): Map<string, number | null> {
  const text = stripComments(source);
  const result = new Map<string, number | null>();
  const pattern = /(^|\n)message\s+(\w+)\s*\{/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const open = text.indexOf('{', match.index + (match[1] as string).length);
    const close = closingBrace(text, open);
    // Blank out nested blocks so only top-level fields remain.
    let inner = text.slice(open + 1, close - 1);
    for (;;) {
      const nestedOpen = inner.indexOf('{');
      if (nestedOpen === -1) break;
      inner = inner.slice(0, nestedOpen) + inner.slice(closingBrace(inner, nestedOpen));
    }
    const field = /(?:^|[;\s])string\s+namespace\s*=\s*(\d+)\s*[;[]/.exec(inner);
    result.set(match[2] as string, field ? Number(field[1]) : null);
    pattern.lastIndex = close;
  }
  return result;
}

export function readInventory(protoRoot: string): RpcInventoryEntry[] {
  const entries: RpcInventoryEntry[] = [];
  for (const { service, pkg, dir } of SERVICES) {
    const rpcs = parseService(readFileSync(join(protoRoot, dir, 'service.proto'), 'utf8'), service);
    const fields = parseNamespaceFields(readFileSync(join(protoRoot, dir, 'request_response.proto'), 'utf8'));
    for (const { rpc, request, response, http } of rpcs) {
      if (!fields.has(request)) throw new Error(`request message ${request} of ${service}.${rpc} not found`);
      entries.push({ service, rpc, grpcPath: `/${pkg}.${service}/${rpc}`, request, response, namespaceField: fields.get(request) ?? null, http });
    }
  }
  return entries;
}

export const API_V1_PREFIX = '/api/v1/';

export function apiV1Bindings(entry: RpcInventoryEntry): HttpBinding[] {
  return entry.http.filter((binding) => binding.path.startsWith(API_V1_PREFIX));
}
