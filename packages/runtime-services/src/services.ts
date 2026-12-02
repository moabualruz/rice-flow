// One call wires every runtime service over a store and the ports.
import type { ExpressionEvaluator } from '@moabualruz/rice-flow-bpmn-runtime';
import type { RiceFlowStore } from '@moabualruz/rice-flow-store';
import { createInstanceActivities } from './activities.js';
import { createConditionalEvaluationService } from './conditionals.js';
import { createDecisionActivity } from './decision.js';
import { type BpmnResourceCompiler, createDeploymentService, type DmnResourceReader } from './deployment.js';
import { createDerivedSearchService } from './derived.js';
import { createHistoryService } from './history.js';
import { createJobBroker } from './jobs.js';
import { createJuelBeanService, type JuelBeanMap, type JuelBeanService } from './juel.js';
import { createMessageRouter } from './messages.js';
import type { AsyncCompletion, DecisionEvaluator, ProcessInstanceGateway, TimerSchedules } from './ports.js';
import { createProjectionActivity } from './projection.js';
import { createResourceService } from './resources.js';
import { createStatisticsService } from './statistics.js';

export interface RuntimeServicesOptions {
  readonly store: RiceFlowStore;
  readonly gateway: ProcessInstanceGateway;
  readonly completion: AsyncCompletion;
  readonly schedules: TimerSchedules;
  readonly bpmn: BpmnResourceCompiler;
  readonly dmn?: DmnResourceReader;
  readonly evaluator?: DecisionEvaluator;
  readonly expressionEvaluator?: ExpressionEvaluator;
  readonly juelBeans?: JuelBeanMap | JuelBeanService;
  readonly onError?: (error: unknown) => void;
}

const isJuelService = (value: JuelBeanMap | JuelBeanService | undefined): value is JuelBeanService =>
  value !== undefined && typeof (value as JuelBeanService).evaluateBeanCall === 'function' && typeof (value as JuelBeanService).evaluator === 'function';

export function createRuntimeServices(options: RuntimeServicesOptions) {
  const juel = isJuelService(options.juelBeans) ? options.juelBeans : createJuelBeanService({ store: options.store, ...(options.juelBeans ? { beans: options.juelBeans } : {}) });
  const deployments = createDeploymentService({
    store: options.store,
    bpmn: options.bpmn,
    ...(options.dmn ? { dmn: options.dmn } : {}),
    schedules: options.schedules,
    beans: juel,
  });
  const router = createMessageRouter({ store: options.store, gateway: options.gateway, starts: deployments, ...(options.onError ? { onError: options.onError } : {}) });
  const jobs = createJobBroker({ store: options.store, completion: options.completion, ...(options.onError ? { onError: options.onError } : {}) });
  const resources = createResourceService({ store: options.store, deployments });
  const project = createProjectionActivity({ store: options.store, router, resources, ...(options.onError ? { onError: options.onError } : {}) });
  const decide = createDecisionActivity({ store: options.store, ...(options.evaluator ? { evaluator: options.evaluator } : {}) });
  const instances = createInstanceActivities({ store: options.store, router });
  const statistics = createStatisticsService({ store: options.store });
  const history = createHistoryService({ store: options.store });
  const derived = createDerivedSearchService({ store: options.store });
  const conditionals = createConditionalEvaluationService({
    store: options.store,
    gateway: options.gateway,
    ...(options.expressionEvaluator ? { evaluator: options.expressionEvaluator } : {}),
    juel,
  });
  return { deployments, router, jobs, project, decide, instances, resources, statistics, history, derived, juel, conditionals };
}
