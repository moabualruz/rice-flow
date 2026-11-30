import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { sealIr, type UnsealedBpmnIr } from '@moabualruz/rice-flow-bpmn';
import { createGateway, type Gateway, type Principal, riceFlowModule, sha256Hex } from '../src/index.ts';

const evaluator = { id: 'test-feel', version: '0.0.0', implementationDigest: '0'.repeat(64) };
const minimal: UnsealedBpmnIr = {
  schema: 'rice-flow.bpmn-ir/1',
  bpmnProcessId: 'p',
  feel: evaluator,
  elements: [
    { kind: 'endEvent', id: 'e', scope: 'p', event: { type: 'none' } },
    { kind: 'startEvent', id: 's', scope: 'p', event: { type: 'none' } },
  ],
  flows: [{ id: 'f', scope: 'p', source: 's', target: 'e', isDefault: false }],
  scopes: [{ id: 'p', kind: 'process', elements: ['e', 's'], startEvents: ['s'] }],
  dataObjects: [],
  dataStores: [],
  messages: [],
  signals: [],
  errors: [],
  escalations: [],
  source: { format: 'bpmn', resourceSha256: 'a'.repeat(64) },
} as unknown as UnsealedBpmnIr;

const reader: Principal = { subject: 'r', roles: ['reader'], namespaces: [], tenants: ['<default>'] };

describe('/rice-flow/v1', () => {
  let gateway: Gateway;
  let base: string;
  before(async () => {
    gateway = createGateway({
      auth: { apiKeys: [{ sha256: sha256Hex('r'), principal: reader }] },
      modules: [
        riceFlowModule({
          definitions: {
            getProcessDefinitionIr: async (key) =>
              key === '2251799813685249' ? { ir: sealIr(minimal), tenantId: '<default>' } : key === '7' ? { ir: {}, tenantId: 'other' } : undefined,
          },
          converter: { convert: async (request) => ({ target: request.target, content: request.content.toUpperCase(), losses: [{ code: 'lossy', message: 'x' }] }) },
        }),
      ],
    });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  });
  after(() => gateway.close());

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer r', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: 'Bearer r' } });

  test('validates an IR and reports its canonical hash', async () => {
    const sealed = sealIr(minimal);
    const ok = (await (await post('/rice-flow/v1/ir/validation', sealed)).json()) as { valid: boolean; sha256: string; sealed: boolean; diagnostics: unknown[] };
    assert.deepEqual(ok.diagnostics, []);
    assert.equal(ok.valid, true);
    assert.equal(ok.sha256, sealed.sha256);
    assert.equal(ok.sealed, true);
    const broken = (await (await post('/rice-flow/v1/ir/validation', { ...sealed, schema: 'nope' })).json()) as { valid: boolean; sealed: boolean };
    assert.equal(broken.valid, false);
    assert.equal(broken.sealed, false);
  });

  test('serves a deployed IR with tenant checks', async () => {
    assert.equal(((await (await get('/rice-flow/v1/process-definitions/2251799813685249/ir')).json()) as { bpmnProcessId: string }).bpmnProcessId, 'p');
    assert.equal((await get('/rice-flow/v1/process-definitions/7/ir')).status, 403);
    assert.equal((await get('/rice-flow/v1/process-definitions/8/ir')).status, 404);
  });

  test('delegates conversion and validates its request', async () => {
    const result = (await (await post('/rice-flow/v1/conversions', { source: 'camunda7', target: 'camunda8', content: 'abc' })).json()) as { content: string; losses: unknown[] };
    assert.equal(result.content, 'ABC');
    assert.equal(result.losses.length, 1);
    assert.equal((await post('/rice-flow/v1/conversions', { source: 'docx', target: 'camunda8', content: 'abc' })).status, 400);
  });

  test('an unconfigured port answers 501 with a problem detail', async () => {
    const response = await get('/rice-flow/v1/conformance');
    assert.equal(response.status, 501);
    assert.equal(response.headers.get('content-type'), 'application/problem+json');
    assert.equal((await post('/rice-flow/v1/migration-plans/validation', {})).status, 501);
  });
});
