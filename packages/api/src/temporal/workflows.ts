// Temporal workflow bundle entry for the unified server's BPMN workers.
import { bpmnExpressionEvaluator, createBpmnProcessInstance } from '@moabualruz/rice-flow-bpmn-temporal/workflows';

export { bpmnTimerStart } from '@moabualruz/rice-flow-bpmn-temporal/workflows';

export const bpmnProcessInstance = createBpmnProcessInstance({ feel: bpmnExpressionEvaluator() });
