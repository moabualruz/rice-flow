// Test workflow bundle: the adapter bound to the linear stand-in reducer, with small per-run limits so tests reach
// continue-as-new quickly.
import { createBpmnProcessInstance, type Json } from '../../dist/workflows.js';
import { step } from './linear-reducer';

export { bpmnTimerStart } from '../../dist/workflows.js';

export const bpmnProcessInstance = createBpmnProcessInstance({
  step,
  feel: null,
  limits: { maxStepsPerRun: 200 },
  views: {
    variables: (state) => (state as { variables?: Json } | null)?.variables ?? null,
  },
});
