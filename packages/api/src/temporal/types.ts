// Types of the generated Temporal RPC inventory (src/generated/temporal-rpcs.ts).

export interface TemporalHttpBinding {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** An `/api/v1` path template from the proto `google.api.http` bindings. */
  readonly path: string;
  readonly body: string | null;
}

export interface TemporalRpc {
  readonly service: 'WorkflowService' | 'OperatorService';
  readonly rpc: string;
  /** The gRPC method path, `/temporal.api.<service>.v1.<Service>/<Rpc>`. */
  readonly grpcPath: string;
  /** Field number of the request's top-level `namespace` string, or null when the request has none. */
  readonly namespaceField: number | null;
  /** The `/api/v1` bindings; empty for RPCs Temporal serves on gRPC only (worker polls and responses, among others). */
  readonly http: readonly TemporalHttpBinding[];
}
