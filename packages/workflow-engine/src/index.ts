export interface BootstrapActivityInput {
  readonly probeId: string;
  readonly expectedRevision: number;
}

export interface BootstrapActivityResult {
  readonly probeId: string;
  readonly revision: number;
  readonly scope: 'scaffold-probe';
}

export interface BootstrapActivities {
  runBootstrapProbe(input: BootstrapActivityInput): Promise<BootstrapActivityResult>;
}

/** No actor, command envelope, provider payload or contact data enters Temporal history. */
export interface AcceptedOperationInput {
  readonly operationRef: string;
}
export interface AcceptedOperationResult {
  readonly settled: boolean;
}
export interface AcceptedOperationActivities {
  completeAcceptedIdentityOperation(input: AcceptedOperationInput): Promise<AcceptedOperationResult>;
}

/** Only scope, bounded cursors and fixed phase classifications enter history, never native causes or payloads. */
export interface PayoutContinuationInput {
  readonly tenantId: string;
  readonly environment: 'demo' | 'test';
  readonly sourceAfter?: string;
  readonly providerAfter?: string;
}
/** These describe native scan execution, not whether committed money succeeded or failed. */
export type PayoutPhaseStatus = 'completed' | 'typed-failure' | 'retryable-failure' | 'defect' | 'interrupted' | 'outcome-unknown' | 'reconciliation-required';
export interface PayoutContinuationResult extends PayoutContinuationInput {
  readonly sourceStatus: PayoutPhaseStatus;
  readonly providerStatus: PayoutPhaseStatus;
}
export interface PayoutContinuationActivities {
  progressNativePayout(input: PayoutContinuationInput): Promise<PayoutContinuationResult>;
}

export const workflowEngineProfile = Object.freeze({
  engine: 'official-temporal-typescript-sdk',
  interpreter: 'NOT IMPLEMENTED',
  activation: 'held',
});
