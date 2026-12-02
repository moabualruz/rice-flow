// The expression languages a BPMN worker runs, wired once for the workflow bundle, the runtime services worker (U12) and
// the end-to-end harness (U19): FEEL (rice-flow-feel), XPath 1.0 (rice-flow-xpath) and JUEL (rice-flow-juel), behind the
// engine's `byLanguage` dispatcher. Owner ruling: every expression language a model uses runs. Portable.
//
// The compile side (`bpmnCompilerLanguages`) and the run side (`bpmnExpressionEvaluator`) come from one place, so a
// deployment never compiles a program for an evaluator the worker does not run.
import { byLanguage, DEFAULT_LIMITS, type ExpressionEvaluator, type FeelCodec, fromFeelEvaluator, type Json, type JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { createFeelEvaluator, type FeelContext, type FeelDateTime, type FeelEvaluator, fromJson, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import {
  beanResolver,
  createJuelLanguageEvaluator,
  type JuelHostObject,
  type JuelResolver,
  juelCompiler,
  juelLanguageEvaluator,
  withFallbackResolver,
} from '@moabualruz/rice-flow-juel';
import { xpathCompiler, xpathLanguageEvaluator } from '@moabualruz/rice-flow-xpath';

export type { JuelHostObject, JuelResolver };

/** JSON variables and ISO 8601 workflow time to FEEL values, and FEEL results back to JSON. */
export const feelCodec: FeelCodec = {
  toJson: (value) => toJson(value) as Json,
  context: (variables: JsonObject) => fromJson(variables) as FeelContext,
  dateTime: (iso: string) => {
    const value = parseDateTime(iso);
    if (!value) throw new RangeError(`not an ISO 8601 date and time: ${iso}`);
    return value as FeelDateTime;
  },
};

export interface BpmnLanguages {
  /** The FEEL evaluator; it compiles at deploy time and evaluates in the workflow. */
  readonly feel: FeelEvaluator;
}

export interface DeploymentJuelScope {
  readonly definitionKey: string;
  readonly bpmnProcessId?: string;
  readonly tenantId: string;
}

export type JuelBeanMap = Readonly<Record<string, JuelHostObject>>;

/**
 * Worker-configured JUEL bean registry: one global resolver or bean map, deployment/process scoped layers, or a
 * factory per deployment scope. Beans run deterministically in the workflow; I/O belongs in external job activities.
 */
export type JuelBeanRegistry =
  | JuelResolver
  | JuelBeanMap
  | {
      readonly byDeployment?: Readonly<Record<string, JuelBeanMap | JuelResolver>>;
      readonly byProcess?: Readonly<Record<string, JuelBeanMap | JuelResolver>>;
      readonly defaults?: JuelBeanMap | JuelResolver;
    }
  | ((scope: DeploymentJuelScope) => JuelResolver | JuelBeanMap | undefined);

function asResolver(source: JuelResolver | JuelBeanMap | undefined): JuelResolver | undefined {
  if (!source) return undefined;
  return typeof (source as JuelResolver).resolve === 'function' ? (source as JuelResolver) : beanResolver(source as JuelBeanMap);
}

/** Resolves the deployment-scoped JUEL resolver from a worker bean registry. */
export function resolveJuelBeans(registry: JuelBeanRegistry | undefined, scope: DeploymentJuelScope): JuelResolver | undefined {
  if (!registry) return undefined;
  if (typeof registry === 'function') return asResolver(registry(scope));
  if (typeof (registry as JuelResolver).resolve === 'function') return registry as JuelResolver;
  const record = registry as {
    readonly byDeployment?: Readonly<Record<string, JuelBeanMap | JuelResolver>>;
    readonly byProcess?: Readonly<Record<string, JuelBeanMap | JuelResolver>>;
    readonly defaults?: JuelBeanMap | JuelResolver;
  };
  if (record.byDeployment !== undefined || record.byProcess !== undefined || record.defaults !== undefined) {
    const layers = [
      asResolver(record.byDeployment?.[scope.definitionKey]),
      asResolver(scope.bpmnProcessId ? record.byProcess?.[scope.bpmnProcessId] : undefined),
      asResolver(record.defaults),
    ].filter((r): r is JuelResolver => r !== undefined);
    return layers.length === 0 ? undefined : layers.reduce((acc, next) => withFallbackResolver(acc, next));
  }
  return asResolver(registry as JuelBeanMap);
}

/** The languages of this build. One call per worker or deployment service; evaluators are stateless. */
export function bpmnLanguages(): BpmnLanguages {
  return { feel: createFeelEvaluator() };
}

/** The compiler options (`compileBpmn`) of the languages of this build: FEEL plus the XPath and JUEL compilers. */
export function bpmnCompilerLanguages(languages: BpmnLanguages = bpmnLanguages()) {
  return { feel: languages.feel, languages: { xpath: xpathCompiler, juel: juelCompiler } } as const;
}

/** The engine's `env.feel`: every program kind of the IR, evaluated by the languages of this build. */
export function bpmnExpressionEvaluator(languages: BpmnLanguages = bpmnLanguages(), options?: { readonly resolver?: JuelResolver }): ExpressionEvaluator {
  const juel = options?.resolver ? createJuelLanguageEvaluator({ resolver: options.resolver, fallbackExecution: true }) : juelLanguageEvaluator;
  return byLanguage({ feel: fromFeelEvaluator(languages.feel, feelCodec, DEFAULT_LIMITS), xpath: xpathLanguageEvaluator, juel });
}

/** Overrides only JUEL evaluation with a deployment-scoped resolver (preserving `execution` when no bean matches). */
export function withJuelResolver(base: ExpressionEvaluator, resolver: JuelResolver): ExpressionEvaluator {
  const juel = createJuelLanguageEvaluator({ resolver, fallbackExecution: true });
  return {
    evaluate: (program, context) => (program.kind === 'juel' ? juel.evaluate(program, context) : base.evaluate(program, context)),
  };
}
