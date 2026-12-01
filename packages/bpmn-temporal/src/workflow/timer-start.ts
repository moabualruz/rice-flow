// The action of a timer start event Schedule. A Schedule names the workflows it starts after itself, so it starts this
// short launcher, which allocates the process instance key and starts `pi-<processInstanceKey>` (ADR 0001 section 4).
import { ParentClosePolicy, proxyActivities, startChild } from '@temporalio/workflow';
import type { BpmnInstanceActivities } from '../activities.js';
import type { Json } from '../contracts.js';
import { PROCESS_INSTANCE_WORKFLOW, type ProcessInstanceInput, processInstanceWorkflowId } from '../definitions.js';

export interface TimerStartInput {
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly bpmnProcessId: string;
  readonly startEvent: string;
  readonly tenantId?: string;
  readonly variables?: Json;
  /** Set the `Rf*` search attributes on the started instance (default true). */
  readonly searchAttributes?: boolean;
}

export async function bpmnTimerStart(input: TimerStartInput): Promise<string> {
  const activities = proxyActivities<BpmnInstanceActivities>({ startToCloseTimeout: '1 minute' });
  const { processInstanceKey, keyBlock } = await activities['rf.allocateInstance']({ tenantId: input.tenantId, definitionKey: input.definitionKey });
  const instance: ProcessInstanceInput = {
    processInstanceKey,
    definitionKey: input.definitionKey,
    irSha256: input.irSha256,
    variables: input.variables ?? {},
    startEvent: input.startEvent,
    keyBlock,
    tenantId: input.tenantId,
  };
  await startChild(PROCESS_INSTANCE_WORKFLOW, {
    workflowId: processInstanceWorkflowId(processInstanceKey),
    args: [instance],
    parentClosePolicy: ParentClosePolicy.ABANDON,
    ...(input.searchAttributes === false
      ? {}
      : {
          searchAttributes: {
            RfProcessDefinitionKey: [input.definitionKey],
            RfBpmnProcessId: [input.bpmnProcessId],
            ...(input.tenantId ? { RfTenantId: [input.tenantId] } : {}),
          },
        }),
  });
  return processInstanceKey;
}
