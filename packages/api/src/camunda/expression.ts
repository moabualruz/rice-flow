// `POST /v2/expression/evaluation` on the owned FEEL engine (rice-flow-feel). The expression may start with `=` as in
// Camunda models. Variables come from the request, and from the variable scope of `scopeKey` (a process or element
// instance) read from the projection store; request variables win on a name clash.
//
// Request and response fields follow the Apache-2.0 Camunda SDK types (ExpressionEvaluationRequest and Result, see
// NOTICE). PROVISIONAL until the golden recording (expression-evaluation) exists: the wire order of the response, the text
// of evaluation errors and whether a missing `=` means a string literal. rice-flow has no secret stores, so
// referencedSecrets is always empty.
import { context, createFeelEvaluator, DEFAULT_LIMITS, type FeelValue, fromJson, isDiagnostics, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import type { ProjectionStore } from '@moabualruz/rice-flow-store';
import { invalidArgument } from './problem.js';

export interface ExpressionRequest {
  readonly expression: string;
  readonly variables?: Readonly<Record<string, unknown>>;
  readonly scopeKey?: string;
  readonly tenantId: string;
}

export interface ExpressionResult {
  readonly expression: string;
  readonly result: unknown;
  readonly warnings: readonly { readonly message: string }[];
  readonly referencedSecrets: readonly { readonly storeId: string; readonly secretName: string }[];
}

const feel = createFeelEvaluator();

/** Variables of a process or element instance scope, as plain JSON (store values are JSON text). */
async function scopeVariables(store: ProjectionStore, scopeKey: string, tenants: readonly string[] | undefined): Promise<Record<string, unknown>> {
  const page = await store.search('variable', { filter: { scopeKey }, page: { limit: 10_000 } }, tenants ? { tenantIds: tenants } : {});
  const out: Record<string, unknown> = {};
  for (const item of page.items) {
    const row = (await store.get('variable', String(item.variableKey))) as Record<string, unknown> | undefined;
    const text = String(row?.fullValue ?? row?.value ?? item.value);
    try {
      out[String(item.name)] = JSON.parse(text);
    } catch {
      out[String(item.name)] = text;
    }
  }
  return out;
}

export async function evaluateExpression(
  store: ProjectionStore,
  request: ExpressionRequest,
  options: { readonly now: () => Date; readonly tenants: readonly string[] | undefined },
): Promise<ExpressionResult> {
  const source = request.expression.startsWith('=') ? request.expression.slice(1) : request.expression;
  if (source.trim() === '') throw invalidArgument('No expression provided.');
  const scoped = request.scopeKey ? await scopeVariables(store, request.scopeKey, options.tenants) : {};
  const variables = { ...scoped, ...(request.variables ?? {}) };
  const program = feel.compileExpression(source, Object.keys(variables));
  if (isDiagnostics(program)) {
    throw invalidArgument(`Failed to parse expression '${request.expression}': ${program.diagnostics.map((d) => d.message).join('; ')}`);
  }
  const now = parseDateTime(options.now().toISOString());
  if (!now) throw new Error('host clock is not an ISO instant');
  const env = {
    variables: context(Object.entries(variables).map(([name, value]) => [name, fromJson(value as never) as FeelValue] as const)),
    now,
    limits: DEFAULT_LIMITS,
  };
  const evaluated = feel.evaluate(program, env as never);
  if (evaluated.failure) throw invalidArgument(`Failed to evaluate expression '${request.expression}': ${evaluated.failure.message}`);
  return { expression: request.expression, result: toJson(evaluated.value), warnings: evaluated.warnings.map((w) => ({ message: w.message })), referencedSecrets: [] };
}
