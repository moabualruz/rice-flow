// Node side of the Temporal adapter: activity contracts, start options, worker versioning and timer start Schedules.
// The workflow bundle entry is `./workflows`.
import type { WorkflowStartOptions } from '@temporalio/client';
import { DEFAULT_TENANT } from './activities.js';
import { PROCESS_INSTANCE_WORKFLOW, type ProcessInstanceInput, processInstanceWorkflowId } from './definitions.js';

export * from './activities.js';
export * from './definitions.js';
export * from './languages.js';
export * from './schedules.js';
export type { BpmnWorkflowLimits, BpmnWorkflowOptions } from './workflow/process-instance.js';
export type { TimerStartInput } from './workflow/timer-start.js';

/** Start options for a new process instance: workflow id `pi-<key>` and the `Rf*` search attributes. */
export function processInstanceStartOptions(
  input: ProcessInstanceInput,
  options: { readonly taskQueue: string; readonly bpmnProcessId: string; readonly searchAttributes?: boolean },
): WorkflowStartOptions<(input: ProcessInstanceInput) => Promise<unknown>> & { workflowType: string } {
  return {
    workflowType: PROCESS_INSTANCE_WORKFLOW,
    workflowId: processInstanceWorkflowId(input.keyBlock.start),
    workflowIdReusePolicy: 'REJECT_DUPLICATE',
    taskQueue: options.taskQueue,
    args: [input],
    ...(options.searchAttributes === false || input.searchAttributes === false
      ? {}
      : {
          searchAttributes: {
            RfProcessDefinitionKey: [input.definitionKey],
            RfBpmnProcessId: [options.bpmnProcessId],
            RfTenantId: [input.tenantId ?? DEFAULT_TENANT],
            ...(input.parent ? { RfParentProcessInstanceKey: [input.parent.processInstanceKey] } : {}),
          },
        }),
  };
}

/**
 * Worker Deployment Versioning for BPMN workers (ADR 0001 section 9): every workflow is pinned to the build that
 * started it, so a new reducer or FEEL release serves new instances while running ones finish on their build.
 */
export function bpmnWorkerDeploymentOptions(version: { readonly deploymentName: string; readonly buildId: string }) {
  return { useWorkerVersioning: true, version, defaultVersioningBehavior: 'PINNED' } as const;
}
