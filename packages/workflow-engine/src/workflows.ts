import { continueAsNew, log, proxyActivities, sleep } from '@temporalio/workflow';
import type {
  AcceptedOperationActivities,
  AcceptedOperationInput,
  AcceptedOperationResult,
  BootstrapActivities,
  BootstrapActivityInput,
  BootstrapActivityResult,
  PayoutContinuationActivities,
  PayoutContinuationInput,
} from './index.js';

const activities = proxyActivities<BootstrapActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 1 },
});

/** Official SDK timer/activity compile probe, not the planned model interpreter. */
export async function scaffoldProbeWorkflow(input: BootstrapActivityInput): Promise<BootstrapActivityResult> {
  await sleep('1 millisecond');
  return activities.runBootstrapProbe(input);
}

const accepted = proxyActivities<AcceptedOperationActivities>({
  startToCloseTimeout: '30 seconds',
  heartbeatTimeout: '10 seconds',
  retry: { initialInterval: '2 seconds', maximumInterval: '30 seconds' },
});

/** SQL chooses dispatch once, then reconciliation. Timers repair an ambiguous receipt without resending. */
export async function acceptedOperationWorkflow(input: AcceptedOperationInput): Promise<AcceptedOperationResult> {
  for (let attempts = 0; attempts < 100; attempts++) {
    const result = await accepted.completeAcceptedIdentityOperation(input);
    if (result.settled) return result;
    await sleep('30 seconds');
  }
  return continueAsNew<typeof acceptedOperationWorkflow>(input);
}

const payouts = proxyActivities<PayoutContinuationActivities>({
  startToCloseTimeout: '30 seconds',
  heartbeatTimeout: '10 seconds',
  retry: { initialInterval: '2 seconds', maximumInterval: '30 seconds' },
});

/** Native SQL and provider owners retain idempotency. Temporal alone owns the next wait and restart. */
export async function payoutContinuationWorkflow(input: PayoutContinuationInput): Promise<void> {
  let next = input;
  for (let page = 0; page < 100; page++) {
    const result = await payouts.progressNativePayout(next);
    // Persist both successful cursors before the next wait. Statuses never become command or provider inputs.
    next = { tenantId: result.tenantId, environment: result.environment, sourceAfter: result.sourceAfter, providerAfter: result.providerAfter };
    let delay: '5 seconds' | '30 seconds' = '5 seconds';
    for (const [phase, status] of [
      ['source', result.sourceStatus],
      ['provider', result.providerStatus],
    ] as const) {
      switch (status) {
        case 'completed':
          break;
        case 'defect':
          log.error('payout.native-phase.defect', { phase, status });
          delay = '30 seconds';
          break;
        case 'typed-failure':
        case 'retryable-failure':
        case 'interrupted':
        case 'outcome-unknown':
        case 'reconciliation-required':
          // Unknown outcomes re-enter the native original/observation lookup, never a new money command.
          log.warn(`payout.native-phase.${status}`, { phase, status });
          delay = '30 seconds';
          break;
      }
    }
    await sleep(delay);
  }
  return continueAsNew<typeof payoutContinuationWorkflow>(next);
}
