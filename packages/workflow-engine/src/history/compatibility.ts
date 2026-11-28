import { canonicalJson, sha256Hex } from '@moabualruz/rice-flow-model';
import type { ExecutionIdentity } from '../interpreter/contracts.js';
import { InterpreterFault } from '../interpreter/contracts.js';

export interface WorkerContract {
  readonly deployment: string;
  readonly buildId: string;
  readonly interpreterVersion: string;
  readonly profileSha256: string;
  readonly catalogSha256: string;
  readonly schemaSha256: string;
  readonly closureSha256: string;
  readonly retainedHistorySha256: string;
}
export interface UpgradeReview {
  readonly identity: ExecutionIdentity;
  readonly original: WorkerContract;
  readonly target: WorkerContract;
  readonly mode: 'pinned-compatible' | 'approved-mapping';
  readonly replayEvidenceRef: string;
  readonly independentReviewRef: string;
  readonly mappingRef: string | null;
  readonly mappingSha256: string | null;
  readonly unresolvedObligationRefs: readonly string[];
  readonly preservedObligationRefs: readonly string[];
  readonly retainedOldBuildRef: string;
}
const hash = (v: unknown) => sha256Hex(canonicalJson(v));
export function checkWorkerUpgrade(review: UpgradeReview): { readonly disposition: 'compatible' | 'held'; readonly reasons: readonly string[]; readonly reviewDigest: string } {
  const reasons: string[] = [];
  if (review.mode !== 'pinned-compatible' && review.mode !== 'approved-mapping') reasons.push('worker.upgrade-mode-invalid');
  for (const c of [review.original, review.target])
    if (!c.deployment || !c.buildId || ![c.profileSha256, c.catalogSha256, c.schemaSha256, c.closureSha256, c.retainedHistorySha256].every((s) => /^[a-f0-9]{64}$/.test(s)))
      reasons.push('worker.contract-invalid');
  if (!review.replayEvidenceRef || !review.independentReviewRef || !review.retainedOldBuildRef) reasons.push('worker.actual-review-replay-required');
  if (review.original.retainedHistorySha256 !== review.target.retainedHistorySha256) reasons.push('worker.history-changed');
  if (review.unresolvedObligationRefs.some((r) => !review.preservedObligationRefs.includes(r))) reasons.push('worker.obligation-loss');
  const semantic = ['interpreterVersion', 'profileSha256', 'catalogSha256', 'schemaSha256', 'closureSha256'] as const;
  if (review.mode === 'pinned-compatible' && semantic.some((key) => review.original[key] !== review.target[key])) reasons.push('worker.pinned-contract-changed');
  if (review.mode === 'approved-mapping' && (!review.mappingRef || !/^[a-f0-9]{64}$/.test(review.mappingSha256 ?? ''))) reasons.push('worker.exact-mapping-required');
  return { disposition: reasons.length ? 'held' : 'compatible', reasons: [...new Set(reasons)], reviewDigest: hash(review) };
}
/** Pure declaration only. Root verifies real server support and applies this on the official Worker.create. */
export function pinnedWorkerDeployment(deploymentName: string, buildId: string) {
  if (!deploymentName || !buildId) throw new InterpreterFault('validation', 'worker.deployment-binding');
  return { version: { deploymentName, buildId }, useWorkerVersioning: true, defaultVersioningBehavior: 'PINNED' as const };
}
