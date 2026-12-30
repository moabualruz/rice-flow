// A workflow task delivers a whole group of updates before the loop gets control again.
export * from '@temporalio/workflow';

export const handlers = new Map();
export const jobOptions = new Map();
export let definitions;
export let batches;
export function prepare(models, updates) {
  handlers.clear();
  jobOptions.clear();
  definitions = models;
  batches = updates;
}
export function setHandler(def, run, options) {
  handlers.set(def.name, { run, ...options });
}
export const patched = () => true;
export const workflowInfo = () => ({ workflowId: 'pi-100', taskQueue: 'q' });
export const allHandlersFinished = () => true;
export class CancellationScope {
  static nonCancellable = (fn) => fn();
  static current = () => new CancellationScope();
  cancelRequested = new Promise(() => {});
  run(fn) {
    return fn();
  }
}
export const proxyActivities = (options) => {
  const pending = (type) => () => {
    jobOptions.set(type, options);
    return new Promise(() => {});
  };
  return {
    'rf.loadDefinition': async ({ definitionKey }) => definitions[definitionKey],
    'rf.job': pending('rf.job'),
    pay: pending('pay'),
  };
};
export const proxyLocalActivities = () => ({ 'rf.project': async () => ({ drained: [] }) });
export const makeContinueAsNewFunc = () => async (next) => {
  throw next;
};
export async function condition(ready) {
  if (ready() || ready()) return;
  const batch = batches.shift();
  if (!batch) throw new Error('no more updates');
  batch();
  await new Promise((resolve) => setImmediate(resolve));
  if (!ready()) throw new Error('updates did not wake the workflow');
}
