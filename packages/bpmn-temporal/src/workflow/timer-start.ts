// The action of a timer start event Schedule. A Schedule names the workflows it starts after itself, so it starts this
// short launcher, which allocates the process instance key and starts `pi-<processInstanceKey>` (ADR 0001 section 4).

import type { EngineOptions, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import { ParentClosePolicy, proxyActivities, startChild } from '@temporalio/workflow';
import { type BpmnInstanceActivities, DEFAULT_TENANT } from '../activities.js';
import { PROCESS_INSTANCE_WORKFLOW, type ProcessInstanceInput, processInstanceWorkflowId } from '../definitions.js';

export interface TimerStartInput {
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly processDefinitionVersion: number;
  readonly bpmnProcessId: string;
  readonly startEvent: string;
  readonly tenantId?: string;
  readonly variables?: JsonObject;
  readonly options?: EngineOptions;
  /** Set the `Rf*` search attributes on the started instance (default true). */
  readonly searchAttributes?: boolean;
}

export async function bpmnTimerStart(input: TimerStartInput): Promise<string> {
  const activities = proxyActivities<BpmnInstanceActivities>({ startToCloseTimeout: '1 minute' });
  const { keyBlock, clock } = await activities['rf.allocateInstance']({ tenantId: input.tenantId ?? DEFAULT_TENANT, definitionKey: input.definitionKey });
  const processInstanceKey = keyBlock.start;
  const instance: ProcessInstanceInput = {
    definitionKey: input.definitionKey,
    irSha256: input.irSha256,
    processDefinitionVersion: input.processDefinitionVersion,
    variables: input.variables ?? {},
    ...(input.startEvent ? { startEvent: input.startEvent } : {}),
    keyBlock,
    ...(clock ? { clock } : {}),
    tenantId: input.tenantId,
    ...(input.options ? { options: input.options } : {}),
    ...(input.searchAttributes === false ? { searchAttributes: false } : {}),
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
            RfTenantId: [input.tenantId ?? DEFAULT_TENANT],
          },
        }),
  });
  return processInstanceKey;
}
