// The Temporal SDK scenario's workflow: one activity round trip, bundled by the worker from this file.
import { proxyActivities } from '@temporalio/workflow';

const { e2eUpper } = proxyActivities<{ e2eUpper(value: string): Promise<string> }>({ startToCloseTimeout: '10 seconds' });

export async function e2eEcho(input: string): Promise<string> {
  return `echo:${await e2eUpper(input)}`;
}
