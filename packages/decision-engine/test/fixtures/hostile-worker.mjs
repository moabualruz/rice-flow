// Test-only evaluation worker that misbehaves on request, to prove the pool's hard boundary.
// decision 'spin' loops forever, 'heap' allocates until V8 refuses, 'stack' recurses without bound,
// 'throw' raises asynchronously, 'exit' exits the thread, 'overrun' answers with a self-measured
// evaluation time over the 100 ms bound, 'unmeasured' answers without one; anything else answers immediately.
import { parentPort } from 'node:worker_threads';

parentPort.on('message', (message) => {
  const reply = (evaluationMs = 0) =>
    parentPort.postMessage({
      type: 'result',
      id: message.id,
      evaluationMs,
      result: {
        decisionId: message.decision,
        outcome: 'permit',
        status: 'decided',
        value: 'fixture',
        trace: [],
        diagnostics: [],
        evaluator: { id: 'fixture', kind: 'fixture', version: '0.0.0', implementationDigest: '0' },
        profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
      },
    });
  switch (message.decision) {
    case 'spin':
      for (;;) {
        /* never yields */
      }
    case 'heap': {
      const hold = [];
      for (;;) hold.push(new Array(1e6).fill(hold.length));
    }
    case 'stack': {
      const down = (n) => down(n + 1) + 1;
      down(0);
      break;
    }
    case 'throw':
      setTimeout(() => {
        throw new Error('fixture failure');
      }, 0);
      break;
    case 'exit':
      process.exit(3);
      break;
    case 'overrun':
      reply(250);
      break;
    case 'measured-overrun': {
      const started = performance.now();
      while (performance.now() - started <= 125) {
        /* actual evaluation wall time, not an invented measurement */
      }
      reply(performance.now() - started);
      break;
    }
    case 'unmeasured':
      parentPort.postMessage({
        type: 'result',
        id: message.id,
        result: {
          decisionId: message.decision,
          outcome: 'permit',
          status: 'decided',
          value: 'fixture',
          trace: [],
          diagnostics: [],
          evaluator: { id: 'fixture', kind: 'fixture', version: '0.0.0', implementationDigest: '0' },
          profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
        },
      });
      break;
    default:
      reply();
  }
});
parentPort.postMessage({ type: 'ready', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, heapLimitMiB: 0 });
