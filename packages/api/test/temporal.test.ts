import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { Client, credentials, Server as GrpcServer, Metadata, ServerCredentials, type ServiceError, status } from '@grpc/grpc-js';
import { TEMPORAL_SERVER_ACCESS } from '../src/generated/temporal-server-access.ts';
import {
  ADMIN_ELEVATIONS,
  createGateway,
  createTemporalGrpcProxy,
  type Gateway,
  HEALTH_CHECK_PATH,
  type Principal,
  readStringField,
  sha256Hex,
  TEMPORAL_POLICY,
  TEMPORAL_RPCS,
  type TemporalGrpcProxy,
  temporalHttpModule,
} from '../src/index.ts';
import { checkTemporalArtifacts } from '../tools/generate-temporal.ts';

const writer: Principal = { subject: 'w', roles: ['writer'], namespaces: ['default'], tenants: [] };
const admin: Principal = { subject: 'a', roles: ['admin'], namespaces: ['*'], tenants: [] };
const nobody: Principal = { subject: 'n', roles: [], namespaces: ['default'], tenants: [] };
const auth = {
  apiKeys: [
    { sha256: sha256Hex('writer'), principal: writer },
    { sha256: sha256Hex('admin'), principal: admin },
    { sha256: sha256Hex('nobody'), principal: nobody },
  ],
};

/** Encodes a protobuf message holding one string field. */
function stringField(field: number, value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from([(field << 3) | 2, bytes.length]), bytes]);
}

describe('pinned inventory and access table', () => {
  test('generated tables match the vendored protos and the pinned OpenAPI', () => {
    assert.deepEqual(checkTemporalArtifacts(), []);
  });

  test('the inventory holds every WorkflowService and OperatorService RPC at v1.64.3', () => {
    assert.equal(TEMPORAL_RPCS.filter((rpc) => rpc.service === 'WorkflowService').length, 123);
    assert.equal(TEMPORAL_RPCS.filter((rpc) => rpc.service === 'OperatorService').length, 15);
    assert.equal(TEMPORAL_POLICY.size, 138);
  });

  test('every RPC is classified and namespace-scoped RPCs carry a namespace field', () => {
    for (const rpc of TEMPORAL_RPCS) {
      const base = TEMPORAL_SERVER_ACCESS[rpc.rpc];
      assert.ok(base, rpc.rpc);
      if (base.scope === 'namespace') assert.notEqual(rpc.namespaceField, null, rpc.rpc);
    }
  });

  test('elevations raise destructive and cluster operations to admin and never lower a level', () => {
    for (const policy of TEMPORAL_POLICY.values()) {
      const base = TEMPORAL_SERVER_ACCESS[policy.rpc]?.access;
      if (base === 'admin') assert.equal(policy.role, 'admin', policy.rpc);
      if (base === 'write') assert.ok(policy.role === 'writer' || policy.role === 'admin', policy.rpc);
    }
    for (const rpc of ADMIN_ELEVATIONS) assert.equal([...TEMPORAL_POLICY.values()].find((p) => p.rpc === rpc)?.role, 'admin', rpc);
    const byName = (name: string) => [...TEMPORAL_POLICY.values()].find((p) => p.rpc === name);
    assert.equal(byName('GetSystemInfo')?.role, null);
    assert.equal(byName('StartWorkflowExecution')?.role, 'writer');
    assert.equal(byName('DescribeNamespace')?.role, 'reader');
  });

  test('worker RPCs have no HTTP binding', () => {
    for (const name of ['PollWorkflowTaskQueue', 'PollActivityTaskQueue', 'RespondWorkflowTaskCompleted', 'RespondQueryTaskCompleted']) {
      assert.deepEqual(TEMPORAL_RPCS.find((rpc) => rpc.rpc === name)?.http, [], name);
    }
  });

  test('the wire reader finds a top-level string field and skips others', () => {
    const message = Buffer.concat([Buffer.from([0x08, 0x96, 0x01]), stringField(2, 'x'), stringField(9, 'ns-a'), Buffer.from([0x11, 1, 2, 3, 4, 5, 6, 7, 8])]);
    assert.equal(readStringField(message, 9), 'ns-a');
    assert.equal(readStringField(message, 4), undefined);
    assert.throws(() => readStringField(Buffer.from([0x4a, 0x05, 0x61]), 9), /truncated/);
  });
});

describe('the /api/v1 proxy', () => {
  let upstream: Server;
  let gateway: Gateway;
  let base: string;
  let seen: { method?: string; url?: string; headers?: IncomingMessage['headers']; body?: string } = {};
  before(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        res.setHeader('content-type', 'application/json');
        res.setHeader('x-upstream', 'yes');
        if (req.url?.includes('missing')) {
          res.statusCode = 404;
          res.end(JSON.stringify({ code: 5, message: 'workflow not found', details: [] }));
        } else res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    gateway = createGateway({ auth, modules: [temporalHttpModule({ upstream: `http://127.0.0.1:${port}`, upstreamHeaders: { 'x-upstream-token': 'u' } })] });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  });
  after(async () => {
    await gateway.close();
    upstream.close();
  });

  const call = (method: string, path: string, key?: string, body?: string) =>
    fetch(`${base}${path}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body });

  test('every /api/v1 binding of the pinned protos is routed', () => {
    const routes = gateway.router.routes().filter((route) => route.surface === 'temporal-http');
    assert.equal(
      routes.length,
      TEMPORAL_RPCS.reduce((n, rpc) => n + rpc.http.length, 0),
    );
  });

  test('forwards the raw path, query and body, strips the client credential and adds the upstream header', async () => {
    const response = await call('POST', '/api/v1/namespaces/default/workflows/a%2Fb?x=1&y=%20', 'writer', '{"workflowType":{"name":"w"}}');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-upstream'), 'yes');
    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, '/api/v1/namespaces/default/workflows/a%2Fb?x=1&y=%20');
    assert.equal(seen.body, '{"workflowType":{"name":"w"}}');
    assert.equal(seen.headers?.authorization, undefined);
    assert.equal(seen.headers?.['x-upstream-token'], 'u');
  });

  test('upstream errors pass through unchanged', async () => {
    const response = await call('GET', '/api/v1/namespaces/default/workflows/missing', 'writer');
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { code: 5, message: 'workflow not found', details: [] });
  });

  test('namespace access is enforced from the path', async () => {
    const response = await call('GET', '/api/v1/namespaces/other/workflows/w1', 'writer');
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as { code: number }).code, 7);
  });

  test('admin operations need the admin role', async () => {
    assert.equal((await call('POST', '/api/v1/namespaces/default/workflows/w1/terminate', 'writer', '{}')).status, 403);
    assert.equal((await call('POST', '/api/v1/namespaces/default/workflows/w1/terminate', 'admin', '{}')).status, 200);
  });

  test('cluster reads are open to any authenticated principal', async () => {
    assert.equal((await call('GET', '/api/v1/system-info', 'nobody')).status, 200);
    assert.equal((await call('GET', '/api/v1/system-info')).status, 401);
  });

  test('the namespace of RegisterNamespace is read from the body', async () => {
    const limited: Principal = { subject: 'l', roles: ['admin'], namespaces: ['mine'], tenants: [] };
    const gw = createGateway({ auth: { apiKeys: [{ sha256: sha256Hex('limited'), principal: limited }] }, modules: [temporalHttpModule({ upstream: 'http://127.0.0.1:9' })] });
    const port = (await gw.listen()).port;
    const denied = await fetch(`http://127.0.0.1:${port}/api/v1/namespaces`, { method: 'POST', headers: { authorization: 'Bearer limited' }, body: '{"namespace":"theirs"}' });
    assert.equal(denied.status, 403);
    const unreachable = await fetch(`http://127.0.0.1:${port}/api/v1/namespaces`, { method: 'POST', headers: { authorization: 'Bearer limited' }, body: '{"namespace":"mine"}' });
    assert.equal(unreachable.status, 503);
    assert.equal(((await unreachable.json()) as { code: number }).code, 14);
    await gw.close();
  });

  test('paths outside the binding table are refused, including the bare upstream twins', async () => {
    assert.equal((await call('GET', '/api/v1/namespaces/default/nothing', 'admin')).status, 404);
    assert.equal((await call('GET', '/namespaces/default/workflows/w1', 'admin')).status, 404);
  });

  test('the composed OpenAPI document carries the Temporal operations', () => {
    const document = gateway.openapi() as { paths: Record<string, Record<string, { operationId: string }>>; components: { schemas: Record<string, unknown> } };
    assert.equal(document.paths['/api/v1/namespaces/{namespace}/workflows/{workflowId}']?.post?.operationId, 'Temporal_StartWorkflowExecution');
    assert.ok(document.components.schemas.TemporalStartWorkflowExecutionRequest);
  });
});

describe('the gRPC proxy', () => {
  let upstream: GrpcServer;
  let proxy: TemporalGrpcProxy;
  let client: Client;
  let lastMetadata: Metadata | undefined;
  let lastRequest: Buffer | undefined;
  const identity = (value: Buffer) => value;

  before(async () => {
    upstream = new GrpcServer();
    const services = new Map<string, Record<string, unknown>>();
    const implementations = new Map<string, Record<string, unknown>>();
    for (const path of [...[...TEMPORAL_POLICY.values()].map((p) => p.grpcPath), HEALTH_CHECK_PATH]) {
      const service = path.slice(1, path.lastIndexOf('/'));
      const method = path.slice(path.lastIndexOf('/') + 1);
      const definition = services.get(service) ?? {};
      definition[method] = {
        path,
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity,
      };
      services.set(service, definition);
      const implementation = implementations.get(service) ?? {};
      implementation[method] = (call: { metadata: Metadata; request: Buffer; sendMetadata: (m: Metadata) => void }, callback: (e: unknown, v?: Buffer, t?: Metadata) => void) => {
        lastMetadata = call.metadata;
        lastRequest = call.request;
        const header = new Metadata();
        header.set('x-upstream-header', 'h');
        call.sendMetadata(header);
        if (method === 'DescribeWorkflowExecution') {
          const trailers = new Metadata();
          trailers.set('grpc-status-details-bin', Buffer.from([1, 2, 3]));
          callback({ code: status.NOT_FOUND, details: 'workflow not found', metadata: trailers });
        } else {
          const trailers = new Metadata();
          trailers.set('x-upstream-trailer', 't');
          callback(null, Buffer.concat([Buffer.from('echo:'), call.request]), trailers);
        }
      };
      implementations.set(service, implementation);
    }
    for (const [service, definition] of services) upstream.addService(definition as never, implementations.get(service) as never);
    const upstreamPort = await new Promise<number>((resolve, reject) =>
      upstream.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => (error ? reject(error) : resolve(port))),
    );
    const { createAuthenticator } = await import('../src/index.ts');
    proxy = createTemporalGrpcProxy({ authenticator: createAuthenticator(auth), upstream: `127.0.0.1:${upstreamPort}`, upstreamMetadata: { 'x-upstream-token': 'u' } });
    const port = await proxy.listen();
    client = new Client(`127.0.0.1:${port}`, credentials.createInsecure());
  });
  after(async () => {
    client.close();
    await proxy.close();
    upstream.forceShutdown();
  });

  const invoke = (rpc: string, request: Buffer, key?: string, metadataExtra: Record<string, string> = {}) =>
    new Promise<{ error?: ServiceError; value?: Buffer; header?: Metadata; trailer?: Metadata }>((resolve) => {
      const metadata = new Metadata();
      if (key) metadata.set('authorization', `Bearer ${key}`);
      for (const [k, v] of Object.entries(metadataExtra)) metadata.set(k, v);
      const path = rpc.startsWith('/') ? rpc : ([...TEMPORAL_POLICY.values()].find((p) => p.rpc === rpc)?.grpcPath as string);
      let header: Metadata | undefined;
      let error: ServiceError | undefined;
      let value: Buffer | undefined;
      const call = client.makeUnaryRequest(path, identity, identity, request, metadata, { deadline: Date.now() + 5000 }, (e, v) => {
        error = e ?? undefined;
        value = v;
      });
      call.on('metadata', (m) => {
        header = m;
      });
      call.on('status', (s) => resolve({ error, value, header, trailer: s.metadata }));
    });

  test('passes bytes, headers and trailers through and strips the client credential', async () => {
    const request = stringField(1, 'default');
    const result = await invoke('StartWorkflowExecution', request, 'writer', { 'client-name': 'temporal-cli' });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.value, Buffer.concat([Buffer.from('echo:'), request]));
    assert.equal(result.header?.get('x-upstream-header')[0], 'h');
    assert.equal(result.trailer?.get('x-upstream-trailer')[0], 't');
    assert.deepEqual(lastRequest, request);
    assert.equal(lastMetadata?.get('authorization').length, 0);
    assert.equal(lastMetadata?.get('x-upstream-token')[0], 'u');
    assert.equal(lastMetadata?.get('client-name')[0], 'temporal-cli');
  });

  test('upstream errors keep their code, message and status details', async () => {
    const result = await invoke('DescribeWorkflowExecution', stringField(1, 'default'), 'writer');
    assert.equal(result.error?.code, status.NOT_FOUND);
    assert.equal(result.error?.details, 'workflow not found');
    assert.deepEqual(result.trailer?.get('grpc-status-details-bin')[0], Buffer.from([1, 2, 3]));
  });

  test('a missing credential is UNAUTHENTICATED', async () => {
    assert.equal((await invoke('StartWorkflowExecution', stringField(1, 'default'))).error?.code, status.UNAUTHENTICATED);
  });

  test('the namespace comes from the request body field, not the temporal-namespace header', async () => {
    const spoof = await invoke('StartWorkflowExecution', stringField(1, 'other'), 'writer', { 'temporal-namespace': 'default' });
    assert.equal(spoof.error?.code, status.PERMISSION_DENIED);
    const field9 = await invoke('RespondWorkflowTaskCompleted', stringField(9, 'default'), 'writer');
    assert.equal(field9.error, undefined);
    const field9Other = await invoke('RespondWorkflowTaskCompleted', Buffer.concat([stringField(1, 'default'), stringField(9, 'other')]), 'writer');
    assert.equal(field9Other.error?.code, status.PERMISSION_DENIED);
  });

  test('admin RPCs need the admin role; cluster reads only authentication', async () => {
    assert.equal((await invoke('TerminateWorkflowExecution', stringField(1, 'default'), 'writer')).error?.code, status.PERMISSION_DENIED);
    assert.equal((await invoke('TerminateWorkflowExecution', stringField(1, 'default'), 'admin')).error, undefined);
    assert.equal((await invoke('GetSystemInfo', Buffer.alloc(0), 'nobody')).error, undefined);
    assert.equal((await invoke(HEALTH_CHECK_PATH, Buffer.alloc(0), 'nobody')).error, undefined);
    assert.equal((await invoke('ListClusters', Buffer.alloc(0), 'writer')).error?.code, status.PERMISSION_DENIED);
  });

  test('methods outside the pinned services are UNIMPLEMENTED', async () => {
    const result = await invoke('/temporal.server.api.adminservice.v1.AdminService/DescribeCluster', Buffer.alloc(0), 'admin');
    assert.equal(result.error?.code, status.UNIMPLEMENTED);
  });

  test('a malformed request message is INVALID_ARGUMENT', async () => {
    assert.equal((await invoke('StartWorkflowExecution', Buffer.from([0x0a, 0x09, 0x61]), 'writer')).error?.code, status.INVALID_ARGUMENT);
  });
});

describe('the proto bump diff', () => {
  test('reports added, removed and changed RPCs', async () => {
    const { diffInventories } = await import('../tools/temporal-proto-diff.ts');
    const { readInventory } = await import('../tools/proto-inventory.ts');
    const { VENDOR } = await import('../tools/generate-temporal.ts');
    const base = readInventory(VENDOR);
    assert.deepEqual(diffInventories(base, base), { added: [], removed: [], changed: [] });
    const [first, second, ...rest] = base;
    const candidate = [{ ...first, http: [] }, ...rest, { ...second, grpcPath: '/temporal.api.workflowservice.v1.WorkflowService/Brand' }] as typeof base;
    const diff = diffInventories(base, candidate);
    assert.deepEqual(diff.added, ['/temporal.api.workflowservice.v1.WorkflowService/Brand']);
    assert.deepEqual(diff.removed, [second?.grpcPath]);
    assert.equal(diff.changed.length, 1);
    assert.match(diff.changed[0] ?? '', /bindings/);
  });
});
