import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { GrpcCode } from '../src/errors.ts';
import {
  camundaModule,
  composeOpenApi,
  createAuthenticator,
  createGateway,
  createNamespaceMapper,
  createRiceFlowPorts,
  GATEWAY_VERSION,
  type Gateway,
  type GatewayModule,
  hasRole,
  type Principal,
  Router,
  riceFlowModule,
  sha256Hex,
  temporalHttpModule,
  VERSION_HEADER,
} from '../src/index.ts';

const reader: Principal = { subject: 'reader-1', roles: ['reader'], namespaces: ['default'], tenants: ['<default>'] };
const admin: Principal = { subject: 'admin-1', roles: ['admin'], namespaces: ['*'], tenants: ['*'] };
const READER_KEY = 'reader-key-value';
const ADMIN_KEY = 'admin-key-value';
const auth = {
  apiKeys: [
    { sha256: sha256Hex(READER_KEY), principal: reader },
    { sha256: sha256Hex(ADMIN_KEY), principal: admin },
  ],
};

const probeModule: GatewayModule = {
  name: 'probe',
  routes: () => [
    {
      surface: 'camunda',
      method: 'GET',
      path: '/v2/things/{thingKey}',
      operationId: 'getThing',
      auth: 'required',
      handler: (c) => ({ status: 200, body: { key: c.params.thingKey } }),
    },
    { surface: 'camunda', method: 'GET', path: '/v2/things/search', operationId: 'searchThings', auth: 'required', handler: () => ({ status: 200, body: { search: true } }) },
    {
      surface: 'temporal-http',
      method: 'POST',
      path: '/api/v1/namespaces/{namespace}/terminate',
      operationId: 'terminate',
      auth: 'required',
      role: 'admin',
      handler: () => ({ status: 200, body: {} }),
    },
  ],
};

describe('gateway core', () => {
  let gateway: Gateway;
  let base: string;
  before(async () => {
    gateway = createGateway({ auth, modules: [probeModule, riceFlowModule()] });
    const address = await gateway.listen();
    base = `http://127.0.0.1:${address.port}`;
  });
  after(() => gateway.close());

  const get = (path: string, key?: string, method = 'GET') => fetch(`${base}${path}`, { method, headers: key ? { authorization: `Bearer ${key}` } : {} });

  test('the version constant equals the package version and is sent on every response', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    assert.equal(GATEWAY_VERSION, pkg.version);
    const response = await get('/nowhere');
    assert.equal(response.headers.get(VERSION_HEADER), GATEWAY_VERSION);
  });

  test('a missing credential is refused in each surface shape', async () => {
    const camunda = await get('/v2/things/1');
    assert.equal(camunda.status, 401);
    assert.equal(camunda.headers.get('content-type'), 'application/problem+json');
    assert.deepEqual(await camunda.json(), { type: 'about:blank', title: 'Unauthorized', status: 401, detail: 'missing or invalid credentials', instance: '/v2/things/1' });
    const temporal = await get('/api/v1/namespaces/default/terminate', undefined, 'POST');
    assert.equal(temporal.status, 401);
    assert.deepEqual(await temporal.json(), { code: 16, message: 'missing or invalid credentials', details: [] });
  });

  test('an unknown API key is refused; a known one is admitted', async () => {
    assert.equal((await get('/v2/things/1', 'nope')).status, 401);
    const ok = await get('/v2/things/7%2F8', READER_KEY);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { key: '7/8' });
  });

  test('a literal segment outranks a parameter regardless of registration order', async () => {
    assert.deepEqual(await (await get('/v2/things/search', READER_KEY)).json(), { search: true });
  });

  test('the route role is enforced', async () => {
    const denied = await get('/api/v1/namespaces/default/terminate', READER_KEY, 'POST');
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as { code: number }).code, 7);
    assert.equal((await get('/api/v1/namespaces/default/terminate', ADMIN_KEY, 'POST')).status, 200);
  });

  test('unknown paths are 404 and wrong methods are 405 in the surface shape', async () => {
    const missing = await get('/api/v1/nowhere', READER_KEY);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: number }).code, 5);
    const wrongMethod = await get('/v2/things/1', READER_KEY, 'DELETE');
    assert.equal(wrongMethod.status, 405);
  });

  test('the OpenAPI document is public and lists route operations', async () => {
    const response = await get('/openapi.json');
    assert.equal(response.status, 200);
    const document = (await response.json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(document.openapi, '3.1.0');
    assert.ok(document.paths['/rice-flow/v1/gateway']);
  });

  test('the rice-flow gateway description requires authentication', async () => {
    assert.equal((await get('/rice-flow/v1/gateway')).status, 401);
    const body = (await (await get('/rice-flow/v1/gateway', READER_KEY)).json()) as { version: string };
    assert.equal(body.version, GATEWAY_VERSION);
  });
});

describe('oidc tokens', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const authenticator = createAuthenticator({
    oidc: { issuer: 'https://issuer.example', audience: 'rice-flow', jwks: { keys: [jwk] }, roleMap: { 'flow-operators': 'writer' } },
  });
  const sign = (claims: Record<string, unknown>, issuer = 'https://issuer.example') =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setAudience('rice-flow').setExpirationTime('5m').sign(privateKey);

  test('claims map to a principal', async () => {
    const token = await sign({ sub: 'u1', roles: ['flow-operators', 'unknown'], namespaces: 'default other', tenants: ['t1'] });
    const principal = await authenticator.authenticate(`Bearer ${token}`);
    assert.deepEqual(principal, { subject: 'u1', roles: ['writer'], namespaces: ['default', 'other'], tenants: ['t1'] });
    assert.ok(hasRole(principal, 'reader'));
    assert.ok(!hasRole(principal, 'admin'));
  });

  test('a token from another issuer is refused', async () => {
    const token = await sign({ sub: 'u1' }, 'https://evil.example');
    await assert.rejects(authenticator.authenticate(`Bearer ${token}`), { name: 'GatewayError', status: 401 });
  });

  test('a non-bearer scheme is refused', async () => {
    await assert.rejects(authenticator.authenticate('Basic abc'), { status: 401 });
  });
});

describe('namespace mapping', () => {
  const mapper = createNamespaceMapper({ defaultNamespace: 'default', tenants: { acme: 'ns-acme' }, prefix: 't-' });
  test('maps tenants to namespaces and back', () => {
    assert.equal(mapper.namespaceForTenant(undefined), 'default');
    assert.equal(mapper.namespaceForTenant('acme'), 'ns-acme');
    assert.equal(mapper.namespaceForTenant('beta'), 't-beta');
    assert.equal(mapper.tenantForNamespace('ns-acme'), 'acme');
    assert.equal(mapper.tenantForNamespace('t-beta'), 'beta');
    assert.equal(mapper.tenantForNamespace('default'), '<default>');
    assert.equal(mapper.tenantForNamespace('unrelated'), undefined);
  });
  test('generated namespaces cannot take the default or an explicit namespace', () => {
    const defaults = createNamespaceMapper();
    assert.throws(() => defaults.namespaceForTenant('default'), { status: 400, message: /namespace default.*<default>/ });
    assert.equal(defaults.namespaceForTenant(undefined), 'default');
    assert.equal(defaults.tenantForNamespace('default'), '<default>');
    const custom = createNamespaceMapper({ tenants: { acme: 't-beta' }, prefix: 't-' });
    assert.throws(() => custom.authorizeTenant(admin, 'beta'), { status: 400, message: /namespace t-beta.*acme/ });
    assert.equal(custom.namespaceForTenant('acme'), 't-beta');
    assert.equal(custom.tenantForNamespace('t-beta'), 'acme');
  });
  test('tenant access is checked', () => {
    assert.equal(mapper.authorizeTenant(reader, undefined), 'default');
    assert.throws(() => mapper.authorizeTenant(reader, 'acme'), { status: 403 });
    assert.equal(mapper.authorizeTenant(admin, 'acme'), 'ns-acme');
    assert.throws(() => mapper.namespaceForTenant('bad tenant'), { status: 400 });
  });
});

describe('registration guards', () => {
  const handler = () => ({ status: 200 });
  test('duplicate shapes, duplicate operation ids and wrong surfaces are refused', () => {
    const router = new Router().add({ surface: 'camunda', method: 'GET', path: '/v2/a/{x}', operationId: 'a', auth: 'required', handler });
    assert.throws(() => router.add({ surface: 'camunda', method: 'GET', path: '/v2/a/{y}', operationId: 'b', auth: 'required', handler }), /duplicate route/);
    assert.throws(() => router.add({ surface: 'camunda', method: 'POST', path: '/v2/a/{y}', operationId: 'a', auth: 'required', handler }), /duplicate operationId/);
    assert.throws(() => router.add({ surface: 'rice-flow', method: 'GET', path: '/v2/b', operationId: 'c', auth: 'required', handler }), /outside/);
  });
  test('openapi composition refuses collisions', () => {
    assert.throws(
      () => composeOpenApi({ title: 't', version: '1', routes: [], fragments: [{ components: { schemas: { A: {} } } }, { components: { schemas: { A: {} } } }] }),
      /defined twice/,
    );
  });
});

describe('composed OpenAPI 3.1 document', () => {
  test('composes /v2, /api/v1 and /rice-flow/v1 into one valid OpenAPI 3.1.0 document with resolved refs', async () => {
    const store = createMemoryStore();
    const gw = createGateway({
      auth,
      modules: [camundaModule({ store: store.projections }), temporalHttpModule({ upstream: 'http://127.0.0.1:7243' }), riceFlowModule(createRiceFlowPorts({ store }))],
    });
    const base = `http://127.0.0.1:${(await gw.listen()).port}`;
    try {
      const response = await fetch(`${base}/openapi.json`);
      assert.equal(response.status, 200);
      const doc = (await response.json()) as {
        openapi: string;
        info: { title: string; version: string };
        tags: { name: string }[];
        paths: Record<string, Record<string, { operationId?: string }>>;
        components: { schemas: Record<string, unknown> };
      };
      assert.equal(doc.openapi, '3.1.0');
      assert.equal(doc.info.version, GATEWAY_VERSION);

      const pathKeys = Object.keys(doc.paths);
      assert.ok(
        pathKeys.some((p) => p.startsWith('/v2/')),
        'expected /v2 paths',
      );
      assert.ok(
        pathKeys.some((p) => p.startsWith('/api/v1/')),
        'expected /api/v1 paths',
      );
      assert.equal(pathKeys.filter((p) => p.startsWith('/rice-flow/v1/')).length, 6);

      const opIds = new Set<string>();
      for (const methods of Object.values(doc.paths)) {
        for (const op of Object.values(methods)) {
          assert.ok(op.operationId);
          assert.equal(opIds.has(op.operationId), false, `duplicate operationId ${op.operationId}`);
          opIds.add(op.operationId);
        }
      }

      const raw = JSON.stringify(doc);
      for (const match of raw.matchAll(/#\/components\/schemas\/([A-Za-z0-9_.-]+)/g)) {
        const schemaName = match[1];
        assert.ok(schemaName && schemaName in doc.components.schemas, `unresolved schema $ref: ${schemaName}`);
      }
    } finally {
      await gw.close();
      await store.close();
    }
  });
});

describe('what is not the fault of the caller', () => {
  test('a login server that does not deliver its keys is an outage, not an invalid token', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
    let answer: () => [number, string] = () => [503, 'down'];
    const keys = createServer((_req, res) => {
      const [status, body] = answer();
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(body);
    });
    await new Promise<void>((resolve) => keys.listen(0, '127.0.0.1', resolve));
    const jwksUrl = `http://127.0.0.1:${(keys.address() as AddressInfo).port}/keys`;
    const sign = (expires: string) =>
      new SignJWT({ roles: ['reader'] })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setSubject('u')
        .setIssuer('https://issuer.example')
        .setAudience('rice-flow')
        .setExpirationTime(expires)
        .sign(privateKey);
    const authenticator = () => createAuthenticator({ oidc: { issuer: 'https://issuer.example', audience: 'rice-flow', jwksUrl } });
    try {
      await assert.rejects(authenticator().authenticate(`Bearer ${await sign('1h')}`), { grpcCode: GrpcCode.UNAVAILABLE });
      answer = () => [200, '{"sorry":true}'];
      await assert.rejects(authenticator().authenticate(`Bearer ${await sign('1h')}`), { grpcCode: GrpcCode.UNAVAILABLE });
      answer = () => [200, JSON.stringify({ keys: [jwk] })];
      assert.equal((await authenticator().authenticate(`Bearer ${await sign('1h')}`)).subject, 'u');
      await assert.rejects(authenticator().authenticate(`Bearer ${await sign('-1h')}`), { grpcCode: GrpcCode.UNAUTHENTICATED });
      answer = () => [200, JSON.stringify({ keys: [] })];
      await assert.rejects(authenticator().authenticate(`Bearer ${await sign('1h')}`), { grpcCode: GrpcCode.UNAUTHENTICATED });
    } finally {
      keys.close();
    }
    await assert.rejects(authenticator().authenticate(`Bearer ${await sign('1h')}`), { grpcCode: GrpcCode.UNAVAILABLE }, 'nobody listens');
  });

  test('an unexpected error reaches the operator, a refusal does not', async () => {
    const seen: unknown[] = [];
    const boom = new Error('boom');
    const gateway = createGateway({
      auth: { anonymous: { subject: 'dev', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
      onError: (error) => seen.push(error),
      modules: [
        {
          name: 'broken',
          routes: () => [
            {
              surface: 'rice-flow',
              method: 'GET',
              path: '/rice-flow/v1/broken',
              operationId: 'broken',
              auth: 'none',
              handler: () => {
                throw boom;
              },
            },
          ],
        },
      ],
    });
    const { port } = await gateway.listen();
    try {
      const broken = await fetch(`http://127.0.0.1:${port}/rice-flow/v1/broken`);
      assert.equal(broken.status, 500);
      assert.doesNotMatch(await broken.text(), /boom/, 'the caller learns no detail');
      assert.equal((await fetch(`http://127.0.0.1:${port}/rice-flow/v1/unknown`)).status, 404);
      assert.deepEqual(seen, [boom]);
    } finally {
      await gateway.close();
    }
  });
});
