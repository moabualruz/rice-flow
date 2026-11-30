// The Temporal gRPC surface: a transparent proxy for every WorkflowService and OperatorService RPC of the pinned
// temporalio/api revision (all unary), plus grpc.health.v1.Health/Check, so Temporal SDK clients and workers, the
// `temporal` CLI and Temporal UI work unchanged. Messages pass as opaque bytes; only the request's top-level namespace
// field is read (by its generated field number, never from the client-settable `temporal-namespace` header) to authorize
// the call. Status codes, messages, response headers and trailers (including `grpc-status-details-bin`, which the SDKs
// decode into typed errors) are returned exactly as upstream sent them; deadlines and cancellation propagate upstream.
import {
  type CallOptions,
  type ChannelCredentials,
  Client,
  credentials as grpcCredentials,
  Metadata,
  Server,
  ServerCredentials,
  type ServerUnaryCall,
  type ServiceDefinition,
  type ServiceError,
  type StatusObject,
  type sendUnaryData,
  status,
} from '@grpc/grpc-js';
import type { Authenticator } from '../auth.js';
import { GatewayError } from '../errors.js';
import type { Principal } from '../principal.js';
import { authorizeTemporal, readStringField, TEMPORAL_POLICY, type TemporalRpcPolicy } from './access.js';

export const HEALTH_CHECK_PATH = '/grpc.health.v1.Health/Check';

export interface TemporalGrpcProxyConfig {
  readonly authenticator: Authenticator;
  /** The Temporal frontend gRPC address, `host:port`. */
  readonly upstream: string;
  readonly upstreamCredentials?: ChannelCredentials;
  /** Metadata added to every upstream call (an upstream credential, for example). The client's authorization is never forwarded. */
  readonly upstreamMetadata?: Readonly<Record<string, string>>;
  /** TLS for the listener; plaintext when absent. */
  readonly tls?: { readonly cert: Buffer; readonly key: Buffer; readonly ca?: Buffer; readonly requireClientCert?: boolean };
  /** Maximum message size on both legs. Defaults to 128 MiB. */
  readonly maxMessageBytes?: number;
  /** Called for every proxied call; used by the live smoke to list the methods a client used. */
  readonly onCall?: (event: { readonly path: string; readonly code: number }) => void;
}

export interface TemporalGrpcProxy {
  listen(options?: { readonly host?: string; readonly port?: number }): Promise<number>;
  close(): Promise<void>;
}

const identity = (value: Buffer) => value;
const DROPPED_REQUEST_METADATA = new Set(['authorization', 'user-agent', 'content-type', 'te', 'host', 'grpc-timeout', 'grpc-encoding', 'grpc-accept-encoding']);
const DROPPED_RESPONSE_METADATA = new Set(['content-type', 'grpc-encoding', 'grpc-accept-encoding', 'date', 'server']);

function filtered(source: Metadata, dropped: ReadonlySet<string>): Metadata {
  const out = new Metadata();
  for (const [key, values] of Object.entries(source.toJSON())) {
    if (dropped.has(key) || key.startsWith(':')) continue;
    for (const value of values) out.add(key, value as string & Buffer);
  }
  return out;
}

function toServiceError(error: unknown): Partial<ServiceError> {
  if (error instanceof GatewayError) return { code: error.grpcCode as number, details: error.detail, metadata: new Metadata() };
  return { code: status.INTERNAL, details: 'internal gateway error', metadata: new Metadata() };
}

export function createTemporalGrpcProxy(config: TemporalGrpcProxyConfig): TemporalGrpcProxy {
  const maxBytes = config.maxMessageBytes ?? 128 * 1024 * 1024;
  const channelOptions = { 'grpc.max_receive_message_length': maxBytes, 'grpc.max_send_message_length': maxBytes };
  const client = new Client(config.upstream, config.upstreamCredentials ?? grpcCredentials.createInsecure(), channelOptions);
  const server = new Server(channelOptions);
  const extra = config.upstreamMetadata ?? {};

  const authorize = async (call: ServerUnaryCall<Buffer, Buffer>, policy: TemporalRpcPolicy | undefined): Promise<Principal> => {
    const header = call.metadata.get('authorization')[0];
    const principal = await config.authenticator.authenticate(typeof header === 'string' ? header : undefined);
    if (!policy) return principal;
    let namespace: string | undefined;
    if (policy.namespaceField !== null) {
      try {
        namespace = readStringField(call.request, policy.namespaceField);
      } catch {
        throw new GatewayError({ grpcCode: status.INVALID_ARGUMENT, title: 'Bad Request', detail: 'malformed request message' });
      }
    }
    authorizeTemporal(policy, principal, namespace);
    return principal;
  };

  const handlerFor = (path: string, policy: TemporalRpcPolicy | undefined) => (call: ServerUnaryCall<Buffer, Buffer>, callback: sendUnaryData<Buffer>) => {
    const report = (code: number) => config.onCall?.({ path, code });
    authorize(call, policy).then(
      () => {
        const outgoing = filtered(call.metadata, DROPPED_REQUEST_METADATA);
        for (const [key, value] of Object.entries(extra)) outgoing.set(key, value);
        const options: CallOptions = { deadline: call.getDeadline() };
        let response: Buffer | undefined;
        let failure: ServiceError | undefined;
        const upstream = client.makeUnaryRequest<Buffer, Buffer>(path, identity, identity, call.request, outgoing, options, (error, value) => {
          if (error) failure = error;
          else response = value;
        });
        upstream.on('metadata', (metadata: Metadata) => call.sendMetadata(filtered(metadata, DROPPED_RESPONSE_METADATA)));
        upstream.on('status', (result: StatusObject) => {
          report(result.code);
          const trailers = filtered(result.metadata, DROPPED_RESPONSE_METADATA);
          if (result.code === status.OK && response !== undefined) callback(null, response, trailers);
          else callback({ code: result.code, details: result.details, metadata: trailers, name: 'Error', message: result.details ?? failure?.message ?? '' });
        });
        call.on('cancelled', () => upstream.cancel());
      },
      (error: unknown) => {
        const serviceError = toServiceError(error);
        report(serviceError.code ?? status.INTERNAL);
        callback(serviceError);
      },
    );
  };

  const services = new Map<string, ServiceDefinition>();
  const register = (path: string, policy: TemporalRpcPolicy | undefined) => {
    const service = path.slice(1, path.lastIndexOf('/'));
    const method = path.slice(path.lastIndexOf('/') + 1);
    const definition = (services.get(service) ?? {}) as Record<string, unknown>;
    definition[method] = {
      path,
      requestStream: false,
      responseStream: false,
      requestSerialize: identity,
      requestDeserialize: identity,
      responseSerialize: identity,
      responseDeserialize: identity,
    };
    services.set(service, definition as ServiceDefinition);
    return { service, method, handler: handlerFor(path, policy) };
  };
  const registrations = [...[...TEMPORAL_POLICY.values()].map((policy) => register(policy.grpcPath, policy)), register(HEALTH_CHECK_PATH, undefined)];
  for (const [service, definition] of services) {
    const implementation: Record<string, unknown> = {};
    for (const entry of registrations) if (entry.service === service) implementation[entry.method] = entry.handler;
    server.addService(definition, implementation as never);
  }

  return {
    listen(options = {}) {
      const tls = config.tls;
      const creds = tls
        ? ServerCredentials.createSsl(tls.ca ?? null, [{ cert_chain: tls.cert, private_key: tls.key }], tls.requireClientCert ?? false)
        : ServerCredentials.createInsecure();
      return new Promise((resolve, reject) => {
        server.bindAsync(`${options.host ?? '127.0.0.1'}:${options.port ?? 0}`, creds, (error, port) => (error ? reject(error) : resolve(port)));
      });
    },
    close() {
      client.close();
      return new Promise((resolve) => {
        server.tryShutdown(() => resolve());
        setTimeout(() => {
          server.forceShutdown();
          resolve();
        }, 2000).unref();
      });
    },
  };
}
