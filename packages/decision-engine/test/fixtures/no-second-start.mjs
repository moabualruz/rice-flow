// A worker that starts, and exits at its first request; a replacement started with RF_TEST_NO_START never reports ready.
import { parentPort } from 'node:worker_threads';

if (process.env.RF_TEST_NO_START) setInterval(() => undefined, 1000);
else {
  parentPort.on('message', () => process.exit(1));
  parentPort.postMessage({ type: 'ready', timeZone: 'UTC', heapLimitMiB: 64 });
}
