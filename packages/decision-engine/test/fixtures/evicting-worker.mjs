// Keep the real worker protocol/evaluator, but force a smaller cache than its caller expects.
// This exercises the release-missing retry against an actual worker instead of a mock reply.
import { workerData } from 'node:worker_threads';

workerData.maxCachedReleases = 1;
await import('../../dist/boundary/worker.js');
