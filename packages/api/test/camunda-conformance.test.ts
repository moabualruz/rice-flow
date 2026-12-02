// Byte-level conformance of `/v2` against golden fixtures recorded on Camunda 8.10.12 (tools/camunda-golden.ts).
// Every scenario whose capabilities this build provides must match its fixture exactly after normalization; a scenario
// needing a capability that is not wired yet (the engine, DMN) is reported as blocked, by name, never counted as passed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { SCENARIOS } from '../src/camunda/conformance/scenarios.ts';
import { type Capability, camundaModule, compare, createGateway, fetchTransport, type GoldenFixture, runScenario } from '../src/index.ts';

const AVAILABLE: ReadonlySet<Capability> = new Set(['http', 'store', 'feel']);
/**
 * Steps whose bytes differ from Camunda for a reason outside the API layer, each with its owner. The list is guarded:
 * a listed step that starts matching fails the test, so it shrinks as owners fix the cause, and nothing else may differ.
 */
const KNOWN_DIFFERENCES: Readonly<Record<string, string>> = {
  'expression-evaluation/unknown variable': 'FEEL warning text comes from the owned FEEL engine (U01), not FEEL-Scala',
  'expression-evaluation/function error': 'FEEL warning text comes from the owned FEEL engine (U01), not FEEL-Scala',
  'expression-evaluation/syntax error': 'FEEL parser message comes from the owned FEEL engine (U01), not FEEL-Scala',
};

const fixtureOf = (id: string): GoldenFixture => JSON.parse(readFileSync(new URL(`./fixtures/camunda-8.10/${id}.json`, import.meta.url), 'utf8')) as GoldenFixture;

describe('Camunda 8.10 byte-level conformance', () => {
  const runnable = SCENARIOS.filter((scenario) => scenario.requires.every((capability) => AVAILABLE.has(capability)));
  const blocked = SCENARIOS.filter((scenario) => !runnable.includes(scenario));

  test('every scenario has a golden fixture recorded on Camunda 8.10', () => {
    for (const scenario of SCENARIOS) {
      const fixture = fixtureOf(scenario.id);
      assert.equal(fixture.scenario, scenario.id);
      assert.match(fixture.camundaVersion, /^8\.10\./);
      assert.equal(fixture.exchanges.length, scenario.steps.length, `${scenario.id} step count`);
    }
  });

  for (const scenario of runnable) {
    test(`${scenario.id} matches its fixture byte for byte`, async () => {
      const store = createMemoryStore();
      const gateway = createGateway({
        auth: { anonymous: { subject: 'anonymous', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
        modules: [camundaModule({ store: store.projections })],
      });
      const port = (await gateway.listen()).port;
      try {
        const run = await runScenario(scenario, fetchTransport(`http://127.0.0.1:${port}`));
        const differences = compare(fixtureOf(scenario.id), run);
        const known = Object.keys(KNOWN_DIFFERENCES).filter((key) => key.startsWith(`${scenario.id}/`));
        const unexpected = differences.filter((d) => !known.includes(`${scenario.id}/${d.step}`));
        assert.deepEqual(unexpected, []);
        for (const key of known)
          assert.ok(
            differences.some((d) => `${scenario.id}/${d.step}` === key),
            `${key} now matches; remove it from KNOWN_DIFFERENCES`,
          );
      } finally {
        await gateway.close();
        await store.close();
      }
    });
  }

  test('every optional command property the gateway binds is one Camunda bound in the recording', () => {
    for (const exchange of fixtureOf('request-fields-engine').exchanges) {
      assert.doesNotMatch(exchange.response.body, /cannot be parsed/, exchange.name);
    }
  });

  test('blocked scenarios are listed, not passed', (t) => {
    t.diagnostic(`blocked until the engine and DMN are wired: ${blocked.map((scenario) => scenario.id).join(', ') || 'none'}`);
    assert.equal(runnable.length + blocked.length, SCENARIOS.length);
  });
});

describe('scenario substitution', () => {
  test('a whole-string reference keeps the captured JSON type; an embedded one is text', async () => {
    const { substituteJson } = await import('../src/index.ts');
    const variables = new Map([
      ['hash', '123'],
      ['key', '2251799813685249'],
    ]);
    const typed = new Map<string, unknown>([
      ['hash', 123],
      ['key', '2251799813685249'],
    ]);
    assert.deepEqual(substituteJson({ filter: { errorHashCode: '{{hash}}', processInstanceKey: '{{key}}', label: 'h-{{hash}}' } }, variables, typed), {
      filter: { errorHashCode: 123, processInstanceKey: '2251799813685249', label: 'h-123' },
    });
  });
});
