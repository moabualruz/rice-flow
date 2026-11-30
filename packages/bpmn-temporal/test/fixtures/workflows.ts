// Test workflow bundle: the adapter over the real token engine, with feelin standing in for rice-flow-feel's evaluator
// until U01 lands (the same development stand-in the Camunda engine tests use), and a small per-run step bound so tests
// reach continue-as-new quickly.
import { createBpmnProcessInstance } from '../../dist/workflows.js';
import { expressions } from '../../../camunda/test/engine-driver.mjs';

export { bpmnTimerStart } from '../../dist/workflows.js';

export const bpmnProcessInstance = createBpmnProcessInstance({ feel: expressions, limits: { maxStepsPerRun: 200 }, commandLog: true });
