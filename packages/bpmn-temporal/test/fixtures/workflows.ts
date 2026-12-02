// Test workflow bundle: the adapter over the real token engine with the pinned rice-flow-feel evaluator, and a small
// per-run step bound so tests reach continue-as-new quickly.
import { bpmnExpressionEvaluator, createBpmnProcessInstance } from '../../dist/workflows.js';

export { bpmnTimerStart } from '../../dist/workflows.js';

export const bpmnProcessInstance = createBpmnProcessInstance({ feel: bpmnExpressionEvaluator(), limits: { maxStepsPerRun: 200 }, commandLog: true });
