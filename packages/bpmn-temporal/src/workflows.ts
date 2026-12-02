// Deterministic workflow bundle entry. A worker's workflows module binds the FEEL evaluator of its build once:
//
//   export const bpmnProcessInstance = createBpmnProcessInstance({ feel: bpmnExpressionEvaluator() });
//   export { bpmnTimerStart } from '@moabualruz/rice-flow-bpmn-temporal/workflows';
//
// The exported name must be `bpmnProcessInstance` (PROCESS_INSTANCE_WORKFLOW): child instances and the timer start
// launcher start it by that name.
export * from './definitions.js';
export * from './languages.js';
export { type BpmnWorkflowLimits, type BpmnWorkflowOptions, createBpmnProcessInstance } from './workflow/process-instance.js';
export { bpmnTimerStart, type TimerStartInput } from './workflow/timer-start.js';
