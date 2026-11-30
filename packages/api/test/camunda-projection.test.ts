// Byte-level projection check that needs no engine: every GET and search response of the recorded engine scenarios whose
// entity the projection store owns is loaded into a fresh in-memory store as rows, then the same request through the
// gateway must answer the recorded bytes exactly (field order, nulls, "-1" keys, page object and cursors), with no
// normalization at all.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createGateway, type GoldenFixture, RESOURCE_BY_SEGMENT, type ResourceSpec } from '../src/index.ts';

const DIR = new URL('./fixtures/camunda-8.10/', import.meta.url);
const TABLE_OWNED = new Set(['job', 'messageSubscription']);

interface Case {
  readonly name: string;
  readonly resource: ResourceSpec;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly items: readonly Record<string, unknown>[];
  readonly expected: string;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const file of readdirSync(DIR).filter((name) => name.endsWith('.json'))) {
    const fixture = JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as GoldenFixture;
    for (const exchange of fixture.exchanges) {
      if (exchange.response.status !== 200) continue;
      const match = /^\/v2\/([a-z-]+)(\/search|\/[0-9-]+)$/.exec(exchange.request.path);
      const resource = match ? RESOURCE_BY_SEGMENT.get(match[1] as string) : undefined;
      if (!resource || TABLE_OWNED.has(resource.entity)) continue;
      const parsed = JSON.parse(exchange.response.body) as { items?: Record<string, unknown>[] };
      const items = match?.[2] === '/search' ? (parsed.items ?? []) : [parsed as Record<string, unknown>];
      if (items.length === 0) continue;
      out.push({
        name: `${fixture.scenario}: ${exchange.name}`,
        resource,
        method: exchange.request.method,
        path: exchange.request.path,
        body: exchange.request.body,
        items,
        expected: exchange.response.body,
      });
    }
  }
  return out;
}

describe('Camunda 8.10 projections, byte for byte', () => {
  const all = cases();
  test('the fixtures hold projection cases', () => {
    assert.ok(all.length >= 8, `found ${all.length}`);
  });
  for (const item of all) {
    test(item.name, async () => {
      const store = createMemoryStore();
      await store.projections.apply(
        item.items.map((row, index) => ({
          op: 'upsert' as const,
          entity: item.resource.entity as never,
          row: Object.fromEntries(Object.entries(row).filter(([key, value]) => !(item.resource.minusOneKeys?.includes(key) && value === '-1'))) as never,
          processInstanceKey: null,
          sequence: index + 1,
        })),
      );
      const gateway = createGateway({
        auth: { anonymous: { subject: 'anonymous', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
        modules: [camundaModule({ store: store.projections })],
      });
      const port = (await gateway.listen()).port;
      try {
        const response = await fetch(`http://127.0.0.1:${port}${item.path}`, {
          method: item.method,
          ...(item.body !== undefined ? { body: JSON.stringify(item.body), headers: { 'content-type': 'application/json' } } : {}),
        });
        assert.equal(await response.text(), item.expected);
        assert.equal(response.status, 200);
      } finally {
        await gateway.close();
        await store.close();
      }
    });
  }
});
