// `GET /v2/topology` and `GET /v2/status` mapped onto the Temporal cluster. Camunda describes Zeebe brokers and
// partitions; rice-flow runs on one Temporal cluster, so the topology reports one broker (the Temporal frontend the
// gateway talks to) owning one partition, healthy when the frontend answers its health check. Field names and order
// are those Camunda 8.10.12 answered with at the start of this work; values that only Zeebe has are fixed
// (replicationFactor 1, lastCompletedChangeId "-1"). The status endpoint answers 204 when healthy and 503 otherwise
// (PROVISIONAL until the cluster-status recording confirms the bodies).
import type { Connection } from '@temporalio/client';

export interface ClusterDescription {
  readonly clusterId: string;
  readonly serverVersion: string;
  /** host:port of the Temporal frontend. */
  readonly address: string;
  readonly healthy: boolean;
}

/** The cluster facts the two endpoints need. */
export interface ClusterInfoSource {
  describe(): Promise<ClusterDescription>;
}

export function topologyBody(cluster: ClusterDescription, gatewayVersion: string): Record<string, unknown> {
  const at = cluster.address.lastIndexOf(':');
  const host = at === -1 ? cluster.address : cluster.address.slice(0, at);
  const port = at === -1 ? 0 : Number(cluster.address.slice(at + 1));
  return {
    brokers: [
      {
        nodeId: 0,
        brokerId: '0',
        host,
        port,
        partitions: [{ partitionId: 1, role: 'leader', health: cluster.healthy ? 'healthy' : 'unhealthy', state: 'active' }],
        version: cluster.serverVersion,
      },
    ],
    clusterId: cluster.clusterId,
    clusterSize: 1,
    partitionsCount: 1,
    replicationFactor: 1,
    gatewayVersion,
    lastCompletedChangeId: '-1',
  };
}

/** A ClusterInfoSource over a Temporal connection: GetClusterInfo and the gRPC health check. */
export function temporalClusterInfo(connection: Connection, address: string): ClusterInfoSource {
  return {
    async describe() {
      let healthy = false;
      try {
        const health = await connection.healthService.check({ service: 'temporal.api.workflowservice.v1.WorkflowService' });
        healthy = Number(health.status) === 1;
      } catch {
        healthy = false;
      }
      try {
        const info = await connection.workflowService.getClusterInfo({});
        return { clusterId: String(info.clusterId ?? ''), serverVersion: String(info.serverVersion ?? ''), address, healthy };
      } catch {
        return { clusterId: '', serverVersion: '', address, healthy: false };
      }
    },
  };
}
