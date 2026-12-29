// `POST /v2/expression/evaluation` on the owned FEEL engine (rice-flow-feel). The expression may start with `=` as in
// Camunda models. Variables come from the request, and from the variable scope of `scopeKey` (a process or element
// instance) read from the projection store; request variables win on a name clash.
//
// Request and response fields follow the Apache-2.0 Camunda SDK types (ExpressionEvaluationRequest and Result, see
// NOTICE); wire order, validation texts and the static-value rule follow the expression-evaluation recording. Parser and
// warning messages are the owned FEEL engine's, so they can differ in wording from Camunda's FEEL-Scala. rice-flow has
// no secret stores, so referencedSecrets is always empty.
import { context, createFeelEvaluator, DEFAULT_LIMITS, type FeelValue, fromJson, isDiagnostics, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import type { ProjectionStore } from '@moabualruz/rice-flow-store';
import { collectMatches } from './collect-matches.js';
import { commandRejection, invalidArgument, rejection } from './problem.js';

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
  const variables = await collectMatches(store, 'variable', { scopeKey }, tenants);
  const out: Record<string, unknown> = {};
  for (const item of variables) {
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

/** True when the key is a process or element instance visible to the caller. */
async function scopeExists(store: ProjectionStore, key: string, tenants: readonly string[] | undefined): Promise<boolean> {
  for (const entity of ['processInstance', 'elementInstance'] as const) {
    const row = (await store.get(entity, key)) as Record<string, unknown> | undefined;
    if (row && (tenants === undefined || tenants.includes(String(row.tenantId)))) return true;
  }
  return false;
}

export async function evaluateExpression(
  store: ProjectionStore,
  request: ExpressionRequest,
  options: { readonly now: () => Date; readonly tenants: readonly string[] | undefined },
): Promise<ExpressionResult> {
  if (request.expression.trim() === '') throw invalidArgument('No expression provided');
  // Without a leading `=` the text is a static value, returned as is (recorded).
  if (!request.expression.startsWith('=')) return { expression: request.expression, result: request.expression, warnings: [], referencedSecrets: [] };
  const source = request.expression.slice(1);
  if (request.scopeKey !== undefined && !(await scopeExists(store, request.scopeKey, options.tenants))) {
    // Camunda routes a scoped evaluation to the partition of the key; a key no instance owns cannot be delivered (recorded).
    throw rejection('UNAVAILABLE', 'Expected to handle request, but request could not be delivered');
  }
  const scoped = request.scopeKey ? await scopeVariables(store, request.scopeKey, options.tenants) : {};
  const variables = { ...scoped, ...(request.variables ?? {}) };
  const program = feel.compileExpression(source, Object.keys(variables));
  if (isDiagnostics(program)) {
    // The prefix is Camunda's (recorded); the parser message after it is the owned engine's, not FEEL-Scala's.
    throw commandRejection(
      'EVALUATE',
      'INVALID_ARGUMENT',
      `Failed to parse expression: failed to parse expression '${source}': ${program.diagnostics.map((d) => d.message).join('; ')}`,
    );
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
