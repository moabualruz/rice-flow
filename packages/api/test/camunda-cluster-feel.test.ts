// Topology and status over a fake cluster source, and FEEL expression evaluation on the owned FEEL engine with request
// and scope variables. Response shapes the docs do not render are provisional until the recordings exist.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { type ClusterDescription, camundaModule, createGateway, GATEWAY_VERSION, type Gateway, type Principal, sha256Hex, topologyBody } from '../src/index.ts';

const alpha: Principal = { subject: 'alpha', roles: ['reader'], namespaces: [], tenants: ['<default>'] };
const variable = (name: string, value: unknown, key: string) => ({
  value: JSON.stringify(value),
  isTruncated: false,
  name,
  tenantId: '<default>',
  variableKey: key,
  scopeKey: '2251799813685300',
  processInstanceKey: '2251799813685300',
  rootProcessInstanceKey: '2251799813685300',
});

describe('/v2 topology, status and expression evaluation', () => {
  let gateway: Gateway;
  let base: string;
  let cluster: ClusterDescription = { clusterId: 'c-1', serverVersion: '1.32.2', address: '127.0.0.1:7233', healthy: true };
  const store = createMemoryStore();
  before(async () => {
    await store.seedRows([
      {
        entity: 'processInstance',
        row: {
          processInstanceKey: '2251799813685300',
          tenantId: '<default>',
          state: 'ACTIVE',
          processDefinitionId: 'p',
          processDefinitionKey: '2251799813685299',
          processDefinitionVersion: 1,
          startDate: '2026-12-01T00:00:00.000Z',
          hasIncident: false,
          tags: [],
        },
      },
      { entity: 'variable', row: variable('n', 20, '2251799813685301') },
      { entity: 'variable', row: variable('s', 'hi', '2251799813685302') },
    ]);
    gateway = createGateway({
      auth: { apiKeys: [{ sha256: sha256Hex('alpha'), principal: alpha }] },
      modules: [camundaModule({ store: store.projections, cluster: { describe: async () => cluster }, now: () => new Date('2026-12-01T10:00:00Z') })],
    });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  });
  after(async () => {
    await gateway.close();
    await store.close();
  });
  const call = (method: string, path: string, body?: unknown, key = 'alpha') =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const evaluate = async (body: unknown) => {
    const response = await call('POST', '/v2/expression/evaluation', body);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  test('topology has the Camunda field order with the Temporal cluster facts', async () => {
    const response = await call('GET', '/v2/topology');
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(
      text,
      `{"brokers":[{"nodeId":0,"brokerId":"0","host":"127.0.0.1","port":7233,"partitions":[{"partitionId":1,"role":"leader","health":"healthy","state":"active"}],"version":"1.32.2"}],"clusterId":"c-1","clusterSize":1,"partitionsCount":1,"replicationFactor":1,"gatewayVersion":"${GATEWAY_VERSION}","lastCompletedChangeId":"-1"}`,
    );
    assert.deepEqual(Object.keys(topologyBody(cluster, 'x')), [
      'brokers',
      'clusterId',
      'clusterSize',
      'partitionsCount',
      'replicationFactor',
      'gatewayVersion',
      'lastCompletedChangeId',
    ]);
  });

  test('status is 204 when the frontend is healthy and 503 when it is not', async () => {
    assert.equal((await call('GET', '/v2/status')).status, 204);
    cluster = { ...cluster, healthy: false };
    assert.equal((await call('GET', '/v2/status')).status, 503);
    const topology = (await (await call('GET', '/v2/topology')).json()) as { brokers: { partitions: { health: string }[] }[] };
    assert.equal(topology.brokers[0]?.partitions[0]?.health, 'unhealthy');
    cluster = { ...cluster, healthy: true };
  });

  test('both need authentication', async () => {
    assert.equal((await fetch(`${base}/v2/status`)).status, 401);
  });

  test('scope variables include later pages', async (t) => {
    const search = store.projections.search.bind(store.projections);
    t.mock.method(store.projections, 'search', ((entity, query, options) => search(entity, { ...query, page: { ...query.page, limit: 1 } }, options)) satisfies typeof search);
    assert.equal((await evaluate({ expression: '=string(n) + s', scopeKey: '2251799813685300' })).body.result, '20hi');
  });

  test('expressions evaluate with exact decimals, temporal values and request variables', async () => {
    assert.equal((await evaluate({ expression: '=1+1' })).body.result, 2);
    assert.equal((await evaluate({ expression: '=0.1 + 0.2' })).body.result, 0.3);
    assert.deepEqual((await evaluate({ expression: '={a: 1, b: [true, null]}' })).body.result, { a: 1, b: [true, null] });
    assert.equal((await evaluate({ expression: '=date("2020-01-31") + duration("P1D")' })).body.result, '2020-02-01');
    assert.equal((await evaluate({ expression: '=x * 2', variables: { x: 21 } })).body.result, 42);
    assert.equal((await evaluate({ expression: '=today()' })).body.result, '2026-12-01');
  });

  test('scope variables come from the store and request variables win', async () => {
    assert.equal((await evaluate({ expression: '=n + 1', scopeKey: '2251799813685300' })).body.result, 21);
    assert.equal((await evaluate({ expression: '=s + "!"', scopeKey: '2251799813685300' })).body.result, 'hi!');
    assert.equal((await evaluate({ expression: '=n', scopeKey: '2251799813685300', variables: { n: 5 } })).body.result, 5);
  });

  test('a FEEL semantic error is null with a warning; syntax and binding errors are 400', async () => {
    const unknown = await evaluate({ expression: '=missing + 1' });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.result, null);
    assert.ok((unknown.body.warnings as { message: string }[]).length > 0);
    assert.equal(typeof (unknown.body.warnings as { message: string }[])[0]?.message, 'string');
    assert.deepEqual(unknown.body.referencedSecrets, []);
    assert.deepEqual(Object.keys(unknown.body), ['expression', 'result', 'warnings', 'referencedSecrets']);
    assert.equal((await evaluate({ expression: '=1 +' })).status, 400);
    assert.equal((await evaluate({})).status, 400);
    assert.equal((await evaluate({ expression: '=1', scopeKey: 'abc' })).status, 400);
    assert.equal((await evaluate({ expression: '=1', scopeKey: '1' })).status, 503);
    assert.equal((await evaluate({ expression: '1+1' })).body.result, '1+1');
    assert.equal((await evaluate({ expression: '=1', rfNope: 1 })).status, 400);
  });
});
