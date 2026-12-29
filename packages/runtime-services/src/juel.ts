// Deployment-scoped JUEL bean registry and activity wiring (issue #87): pure/local beans resolve through a
// `JuelResolver` with the built-in read-only `execution` context as the default when no bean matches; beans that do
// I/O or async work run deterministically through the `rf.juelBean` activity (`evaluateBeanCall`), never inside a
// workflow task.
import type { DeploymentJuelScope, JuelBeanActivityInput, JuelBeanActivityResult } from '@moabualruz/rice-flow-bpmn-temporal';
import {
  beanResolver,
  createJuelLanguageEvaluator,
  fromJson,
  type Json,
  type JuelHostObject,
  type JuelHostResult,
  type JuelLanguageEvaluator,
  type JuelLanguageEvaluatorOptions,
  type JuelResolver,
  type JuelValue,
  toJson,
  withFallbackResolver,
} from '@moabualruz/rice-flow-juel';
import type { RiceFlowStore } from '@moabualruz/rice-flow-store';

export type { JuelBeanActivityInput, JuelBeanActivityResult, JuelHostObject, JuelHostResult, JuelLanguageEvaluator, JuelResolver, JuelValue };

/** A bean whose property reads or method calls may be synchronous (`JuelHostObject`) or async (`rf.juelBean`). */
export interface AsyncJuelBean {
  readonly type: string;
  /** When true, the synchronous workflow evaluator refuses without calling `get` or `invoke`. */
  readonly activityOnly?: boolean;
  get(property: string): Promise<JuelHostResult> | JuelHostResult;
  invoke(method: string, args: readonly JuelValue[]): Promise<JuelHostResult> | JuelHostResult;
  toJson?(): Json;
}

export type JuelBeanMap = Readonly<Record<string, AsyncJuelBean>>;

export interface JuelBeanScope {
  readonly tenantId?: string;
  readonly deploymentKey?: string | null;
  readonly processDefinitionKey?: string;
  readonly processDefinitionId?: string;
}

export interface JuelBeanServiceOptions {
  readonly store?: RiceFlowStore;
  readonly beans?: JuelBeanMap;
}

export interface JuelBeanService {
  register(beans: JuelBeanMap, scope?: JuelBeanScope): void;
  beans(scope?: JuelBeanScope): JuelBeanMap;
  /** Resolve a `JuelResolver` for `scope` (with an optional fallback resolver). */
  resolver(scope?: JuelBeanScope, fallback?: JuelResolver): JuelResolver;
  /** Adapter for `bpmn-temporal`'s `JuelBeanRegistry` worker option. */
  asTemporalRegistry(): (scope: DeploymentJuelScope) => JuelResolver;
  /** Language evaluator for `scope` (for `byLanguage({ ..., juel })`); keeps `execution` as the default fallback. */
  evaluator(scope?: JuelBeanScope, options?: Omit<JuelLanguageEvaluatorOptions, 'resolver' | 'fallbackExecution'>): JuelLanguageEvaluator;
  /** Execute a bean call deterministically inside an activity (`rf.juelBean`). */
  evaluateBeanCall(input: JuelBeanActivityInput): Promise<JuelBeanActivityResult>;
}

const isPromiseLike = (value: unknown): value is Promise<unknown> => value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function';

function syncGuard(name: string, bean: AsyncJuelBean): JuelHostObject {
  const rejectAsync = (op: string): JuelHostResult => ({
    ok: false,
    failure: { code: 'juel.host', message: `bean '${name}.${op}' performs async I/O and must run in the rf.juelBean activity` },
  });
  return {
    type: bean.type,
    get(property) {
      if (bean.activityOnly) return rejectAsync(property);
      const result = bean.get(property);
      return isPromiseLike(result) ? rejectAsync(property) : result;
    },
    invoke(method, args) {
      if (bean.activityOnly) return rejectAsync(`${method}()`);
      const result = bean.invoke(method, args);
      return isPromiseLike(result) ? rejectAsync(`${method}()`) : result;
    },
    ...(bean.toJson ? { toJson: () => bean.toJson?.() as Json } : {}),
  };
}

/** Compose a bean map with an optional fallback resolver. */
export function createJuelResolver(beans: JuelBeanMap, fallback?: JuelResolver): JuelResolver {
  const guarded: Record<string, JuelHostObject> = {};
  for (const [name, bean] of Object.entries(beans)) guarded[name] = syncGuard(name, bean);
  const primary = beanResolver(guarded);
  return fallback ? withFallbackResolver(primary, fallback) : primary;
}

function processKey(tenantId: string | undefined, processId: string): string {
  return JSON.stringify(['process', tenantId ?? '', processId]);
}

function scopeKeys(scope: JuelBeanScope | undefined): string[] {
  const keys = ['global'];
  if (!scope) return keys;
  if (scope.tenantId) keys.push(`tenant:${scope.tenantId}`);
  if (scope.processDefinitionId) keys.push(processKey(scope.tenantId, scope.processDefinitionId));
  if (scope.deploymentKey) keys.push(`deployment:${scope.deploymentKey}`);
  if (scope.processDefinitionKey) keys.push(`definition:${scope.processDefinitionKey}`);
  return keys;
}

function registrationKey(scope: JuelBeanScope | undefined): string {
  if (!scope) return 'global';
  if (scope.processDefinitionKey) return `definition:${scope.processDefinitionKey}`;
  if (scope.deploymentKey) return `deployment:${scope.deploymentKey}`;
  if (scope.processDefinitionId) return processKey(scope.tenantId, scope.processDefinitionId);
  if (scope.tenantId) return `tenant:${scope.tenantId}`;
  return 'global';
}

export function createJuelBeanService(options: JuelBeanServiceOptions = {}): JuelBeanService {
  const layers = new Map<string, Record<string, AsyncJuelBean>>();

  const register = (beans: JuelBeanMap, scope?: JuelBeanScope) => {
    const key = registrationKey(scope);
    const current = layers.get(key) ?? {};
    layers.set(key, { ...current, ...beans });
  };

  if (options.beans) register(options.beans);

  const beans = (scope?: JuelBeanScope): JuelBeanMap => {
    const merged: Record<string, AsyncJuelBean> = {};
    for (const key of scopeKeys(scope)) {
      const layer = layers.get(key);
      if (layer) Object.assign(merged, layer);
    }
    return merged;
  };

  const resolver = (scope?: JuelBeanScope, fallback?: JuelResolver): JuelResolver => createJuelResolver(beans(scope), fallback);

  const asTemporalRegistry = () => (scope: DeploymentJuelScope) =>
    resolver({
      tenantId: scope.tenantId,
      processDefinitionKey: scope.definitionKey,
      ...(scope.bpmnProcessId ? { processDefinitionId: scope.bpmnProcessId } : {}),
    });

  const evaluator = (scope?: JuelBeanScope, evalOptions: Omit<JuelLanguageEvaluatorOptions, 'resolver' | 'fallbackExecution'> = {}): JuelLanguageEvaluator => ({
    evaluate(program, context) {
      return createJuelLanguageEvaluator({ ...evalOptions, resolver: resolver(scope), fallbackExecution: true }).evaluate(program, context);
    },
  });

  async function resolveDefinitionScope(input: JuelBeanActivityInput): Promise<JuelBeanScope> {
    if (!options.store || !input.definitionKey) return { tenantId: input.tenantId, processDefinitionKey: input.definitionKey };
    const row = (await options.store.projections.get('processDefinition', input.definitionKey)) as Record<string, unknown> | undefined;
    return {
      tenantId: input.tenantId,
      processDefinitionKey: input.definitionKey,
      ...(typeof row?.deploymentKey === 'string' ? { deploymentKey: row.deploymentKey } : {}),
      ...(typeof row?.processDefinitionId === 'string' ? { processDefinitionId: row.processDefinitionId } : {}),
    };
  }

  async function evaluateBeanCall(input: JuelBeanActivityInput): Promise<JuelBeanActivityResult> {
    const scope = await resolveDefinitionScope(input);
    const registry = beans(scope);
    if (!Object.hasOwn(registry, input.bean)) {
      return { ok: false, code: 'juel.unknown-identifier', message: `unknown bean '${input.bean}'` };
    }
    const target = registry[input.bean];
    try {
      const result =
        input.operation === 'get'
          ? await target.get(input.property ?? '')
          : await target.invoke(
              input.method ?? '',
              (input.args ?? []).map((a) => fromJson(a as never)),
            );
      if (!result.ok) return { ok: false, code: result.failure.code, message: result.failure.message };
      return { ok: true, value: toJson(result.value) as Json };
    } catch (error) {
      return { ok: false, code: 'juel.host', message: (error as Error).message };
    }
  }

  return { register, beans, resolver, asTemporalRegistry, evaluator, evaluateBeanCall };
}
