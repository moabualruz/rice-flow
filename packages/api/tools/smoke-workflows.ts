// Workflows for the live Temporal smoke (tools/live-temporal.ts), bundled by the Temporal worker.
import { condition, defineQuery, defineSignal, defineUpdate, proxyActivities, setHandler } from '@temporalio/workflow';

const { greet } = proxyActivities<{ greet(name: string): Promise<string> }>({ startToCloseTimeout: '10 seconds' });

export const finishSignal = defineSignal<[string]>('finish');
export const stateQuery = defineQuery<string>('state');
export const bumpUpdate = defineUpdate<number, [number]>('bump');

export async function smokeWorkflow(name: string): Promise<string> {
  let state = await greet(name);
  let counter = 0;
  let done = false;
  setHandler(stateQuery, () => state);
  setHandler(bumpUpdate, (by) => {
    counter += by;
    return counter;
  });
  setHandler(finishSignal, (suffix) => {
    state = `${state}${suffix}`;
    done = true;
  });
  await condition(() => done);
  return `${state}:${counter}`;
}
