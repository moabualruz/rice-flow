// Test workflow bundle: the adapter over the real token engine with the pinned rice-flow-feel evaluator, and a small
// per-run step bound so tests reach continue-as-new quickly.
import { bpmnExpressionEvaluator, createBpmnProcessInstance } from '../../dist/workflows.js';

export { bpmnTimerStart } from '../../dist/workflows.js';

export const bpmnProcessInstance = createBpmnProcessInstance({
  feel: bpmnExpressionEvaluator(),
  juel: {
    byProcess: {
      'juel-beans-temporal': {
        sampleBean: {
          type: 'bean:sampleBean',
          get: (property) => (property === 'value' ? { ok: true, value: 'from-bean' } : { ok: false, failure: { code: 'juel.property-not-found', message: property } }),
          invoke: (method, args) =>
            method === 'someMethod' && args[0]?.kind === 'long'
              ? { ok: true, value: { kind: 'long', value: String(Number(args[0].value) * 2) } }
              : { ok: false, failure: { code: 'juel.method-not-found', message: method } },
        },
      },
    },
  },
  limits: { maxStepsPerRun: 200 },
  commandLog: true,
});
