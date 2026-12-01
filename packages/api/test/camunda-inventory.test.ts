// The clean-room route inventory test (plan U15 acceptance): every documented in-scope endpoint is served or explicitly
// deferred with a reason, and every served `/v2` route is a documented endpoint.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { deferralOf, IN_SCOPE_GROUPS } from '../src/camunda/coverage.ts';
import { camundaModule, createGateway } from '../src/index.ts';

interface Documented {
  readonly group: string;
  readonly operation: string;
  readonly method: string;
  readonly path: string;
}

const inventory = JSON.parse(readFileSync(new URL('../src/camunda/inventory.json', import.meta.url), 'utf8')) as Documented[];
const shape = (method: string, path: string) => `${method} ${path.replace(/\{[^}]+\}/g, '{}')}`;

describe('Camunda 8.10 route inventory', () => {
  const store = createMemoryStore();
  const gateway = createGateway({
    auth: { anonymous: { subject: 'a', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
    modules: [camundaModule({ store: store.projections })],
  });
  const served = new Set(
    gateway.router
      .routes()
      .filter((route) => route.surface === 'camunda')
      .map((route) => shape(route.method, route.path)),
  );
  const documented = new Set(inventory.map((entry) => shape(entry.method, entry.path)));

  test('the inventory lists the 244 documented endpoints', () => {
    assert.equal(inventory.length, 244);
    assert.equal(documented.size, 244);
  });

  test('every in-scope endpoint is served or deferred with a reason', (t) => {
    const missing: string[] = [];
    let deferred = 0;
    let servedCount = 0;
    for (const entry of inventory.filter((e) => IN_SCOPE_GROUPS.includes(e.group))) {
      if (served.has(shape(entry.method, entry.path))) servedCount += 1;
      else if (deferralOf(entry.method, entry.path)) deferred += 1;
      else missing.push(`${entry.method} ${entry.path}`);
    }
    t.diagnostic(`in scope: ${servedCount} served, ${deferred} deferred`);
    assert.deepEqual(missing, []);
  });

  test('a deferral never shadows a served endpoint', () => {
    for (const entry of inventory) if (served.has(shape(entry.method, entry.path))) assert.equal(deferralOf(entry.method, entry.path), undefined, `${entry.method} ${entry.path}`);
  });

  test('every served route is documented', () => {
    for (const route of served) assert.ok(documented.has(route), route);
  });
});
