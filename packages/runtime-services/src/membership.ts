import type { RiceFlowStore } from '@moabualruz/rice-flow-store';
import type { DeploymentMetadata } from './deployment.js';

/** Reused versions belong to each deployment that lists them. Only rows written without a deployment need the old lookup. */
export async function deploymentMembers(store: RiceFlowStore, tenantId: string, key: unknown): Promise<readonly DeploymentMetadata[] | undefined> {
  if (typeof key !== 'string') return [];
  const deployment = await store.projections.get('deployment', key);
  if (!deployment) return undefined;
  if (deployment.tenantId !== tenantId || !Array.isArray(deployment.deployments)) return [];
  return deployment.deployments as DeploymentMetadata[];
}
