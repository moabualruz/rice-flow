// Harness unit tests (no Docker, no server): run in the merge gate. The scenarios themselves run with `npm run e2e`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { allScenarios } from '../src/cli.ts';
import { isRunId, NAME_PREFIX, newRunId, RUN_LABEL } from '../src/config.ts';
import { Docker, type Exec } from '../src/docker.ts';
import { compareExchange, GOLDEN_FORMAT, type GoldenExchange, loadFixtures, validateFixture } from '../src/golden.ts';
import { DEFAULT_GOLDEN_DIR, goldenDir, goldenScenarios, KNOWN_DIFFERENCES, replayFixture, verifyConformanceRun } from '../src/golden-scenarios.ts';
import { planRuns, renderMarkdown, runScenario, selectScenarios } from '../src/runner.ts';
import { fixturesDir, type Scenario, type ScenarioContext } from '../src/scenario.ts';
import { newKeys, normalizeServer, resolveServerSource, serverOptions, toApiConfig } from '../src/server.ts';
import { apiV1Routes, isRouteMiss, loadRoutes, probePath } from '../src/temporal.ts';

const scratch = mkdtempSync(join(tmpdir(), 'rice-flow-e2e-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const runId = newRunId(1_700_000_000_000, Buffer.from([1, 2, 3]));

test('run ids are unique per call, prefixed and validated', () => {
  assert.equal(runId, `${NAME_PREFIX}-loyw3v28-010203`);
  assert.ok(isRunId(runId));
  assert.notEqual(newRunId(), newRunId());
  assert.equal(isRunId('airfvr-scaffold'), false);
  assert.throws(() => new Docker('airfvr-scaffold'), /not a harness run id/);
});

test('containers are named and labelled after the run, published on loopback only, with env values kept out of argv', () => {
  const docker = new Docker(runId, { context: 'desktop-linux', run: async () => ({ code: 0, stdout: '', stderr: '' }) });
  const args = docker.runArgs({ role: 'cli', image: 'example/image:1', ports: [7233], env: { A: '1' }, passEnv: ['TEMPORAL_API_KEY'], command: ['x'] });
  assert.deepEqual(args.slice(0, 9), ['run', '-d', '--name', `${runId}-cli`, '--label', `${RUN_LABEL}=${runId}`, '--network', `${runId}-net`, '--add-host']);
  assert.ok(args.includes('127.0.0.1::7233'));
  assert.ok(args.includes('A=1'));
  assert.equal(args[args.indexOf('TEMPORAL_API_KEY') - 1], '-e');
  assert.ok(!args.some((arg) => arg.startsWith('TEMPORAL_API_KEY=')));
  assert.throws(() => docker.containerName('Bad Role'), /bad container role/);
});

test('cleanup removes only containers labelled with this run, on the configured context', async () => {
  const calls: string[][] = [];
  const run: Exec = async (_command, args) => {
    calls.push([...args]);
    return { code: 0, stdout: args.includes('ps') ? 'aaa\nbbb\n' : args.includes('ls') ? 'ccc\n' : '', stderr: '' };
  };
  await new Docker(runId, { context: 'desktop-linux', run }).cleanup();
  assert.deepEqual(calls[0], ['--context', 'desktop-linux', 'ps', '-aq', '--no-trunc', '--filter', `label=${RUN_LABEL}=${runId}`]);
  assert.deepEqual(calls[1], ['--context', 'desktop-linux', 'rm', '-f', '-v', 'aaa', 'bbb']);
  assert.deepEqual(calls[2], ['--context', 'desktop-linux', 'network', 'ls', '-q', '--no-trunc', '--filter', `label=${RUN_LABEL}=${runId}`]);
  assert.deepEqual(calls[3], ['--context', 'desktop-linux', 'network', 'rm', 'ccc']);
});

const exchange: GoldenExchange = {
  name: 'create',
  request: { method: 'POST', path: '/v2/process-instances', body: '{"processDefinitionId":"p"}' },
  response: {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: '{"processDefinitionId":"p","processInstanceKey":"{{pik}}","startDate":"{{at}}"}',
  },
  captures: [
    { name: 'pik', pointer: '/processInstanceKey', pattern: 'key' },
    { name: 'at', pointer: '/startDate', pattern: 'dateTime' },
  ],
};
const headers = new Headers({ 'content-type': 'application/json' });

test('byte comparison substitutes captured run values and otherwise compares every byte', () => {
  const values = new Map<string, string>();
  const body = '{"processDefinitionId":"p","processInstanceKey":"2251799813685249","startDate":"2026-11-30T10:00:00.000Z"}';
  assert.deepEqual(compareExchange(exchange, { status: 200, headers, body }, values), { ok: true, problems: [] });
  assert.equal(values.get('pik'), '2251799813685249');

  const reordered = '{"processInstanceKey":"2251799813685249","processDefinitionId":"p","startDate":"2026-11-30T10:00:00.000Z"}';
  const outcome = compareExchange(exchange, { status: 200, headers, body: reordered }, new Map());
  assert.equal(outcome.ok, false);
  assert.match(outcome.problems.join(), /bodies differ at byte 9/);

  const badKey = body.replace('2251799813685249', 'abc');
  assert.match(compareExchange(exchange, { status: 200, headers, body: badKey }, new Map()).problems.join(), /capture pik: "abc" does not match key/);
  assert.match(compareExchange(exchange, { status: 201, headers, body }, new Map()).problems.join(), /status 201, expected 200/);
  assert.match(compareExchange(exchange, { status: 200, headers: new Headers(), body }, new Map()).problems.join(), /header content-type/);
});

test('fixtures are validated, and a missing fixture directory makes a failing golden scenario, never a pass', async () => {
  assert.throws(() => validateFixture({ format: 'x', scenario: 'A', exchanges: [] }, 'bad.json'), /format must be.*scenario must be.*exchanges must be/);
  const missing = goldenScenarios(join(scratch, 'nope'));
  assert.equal(missing.length, 1);
  assert.equal(missing[0].id, 'golden.fixtures');
  await assert.rejects(missing[0].run({} as ScenarioContext), /no golden fixtures recorded/);
  assert.equal(loadFixtures(join(scratch, 'nope')).missing, true);
});

test('a golden fixture replays byte for byte against a server, and one changed byte fails it', async () => {
  const dir = join(scratch, 'golden');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dir);
  writeFileSync(
    join(dir, 'create.json'),
    JSON.stringify({ format: GOLDEN_FORMAT, scenario: 'create-instance', source: { product: 'Camunda', version: '8.10.0', recordedOn: '2026-11-30' }, exchanges: [exchange] }),
  );
  let body = '{"processDefinitionId":"p","processInstanceKey":"42","startDate":"2026-11-30T10:00:00Z"}';
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer admin-key');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const ctx = { httpUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, keys: { admin: 'admin-key', reader: 'r' }, goldenDir: dir } as ScenarioContext;
    const [scenario] = goldenScenarios(dir);
    assert.equal(scenario.id, 'golden.create-instance');
    assert.equal(scenario.perBackend, true);
    await scenario.run(ctx);
    body = body.replace('"p"', '"q"');
    await assert.rejects(replayFixture(ctx, loadFixtures(dir).fixtures[0]), /bodies differ/);
  } finally {
    server.close();
  }
});

test('the server source is external, in-process or unavailable with a reason, and options carry key digests only', async () => {
  const none = await resolveServerSource({}, async () => ({ createGateway() {} }));
  assert.equal(none.kind, 'unavailable');
  assert.match(none.kind === 'unavailable' ? none.reason : '', /does not export startUnifiedServer/);
  const failing = await resolveServerSource({}, async () => {
    throw new Error('missing');
  });
  assert.equal(failing.kind, 'unavailable');
  const inProcess = await resolveServerSource({}, async () => ({ startUnifiedServer: async () => ({}) }));
  assert.equal(inProcess.kind, 'in-process');
  const partial = await resolveServerSource({ RICE_FLOW_E2E_HTTP_URL: 'http://127.0.0.1:1' });
  assert.equal(partial.kind, 'unavailable');
  const external = await resolveServerSource({
    RICE_FLOW_E2E_HTTP_URL: 'http://127.0.0.1:1/',
    RICE_FLOW_E2E_GRPC_ADDRESS: '127.0.0.1:2',
    RICE_FLOW_E2E_ADMIN_KEY: 'a',
    RICE_FLOW_E2E_READER_KEY: 'r',
  });
  assert.deepEqual(external, { kind: 'external', httpUrl: 'http://127.0.0.1:1', grpcAddress: '127.0.0.1:2', keys: { admin: 'a', reader: 'r' } });

  const keys = newKeys();
  const env = { temporal: { grpcAddress: 'a', httpAddress: 'b', namespace: 'default' }, postgres: { url: 'postgres://x' }, opensearch: { url: 'http://os' } };
  const options = serverOptions(env, 'opensearch', keys);
  assert.deepEqual(options.search, { backend: 'opensearch', url: 'http://os' });
  assert.deepEqual(serverOptions(env, 'postgres', keys).search, { backend: 'postgres' });
  const text = JSON.stringify(options);
  assert.ok(!text.includes(keys.admin) && !text.includes(keys.reader), 'raw keys must not reach the server options');
  assert.deepEqual(
    options.auth.apiKeys.map((entry) => entry.principal.roles),
    [['admin'], ['reader']],
  );
  assert.throws(() => serverOptions({ ...env, opensearch: undefined }, 'opensearch', keys), /without an OpenSearch container/);
});

test('the Temporal route inventory is the pinned proto binding set; probes never name a real namespace', () => {
  const routes = loadRoutes();
  assert.equal(routes.length, 228);
  assert.equal(apiV1Routes(routes).length, 114);
  for (const route of apiV1Routes(routes)) {
    const path = probePath(route.path);
    assert.ok(!path.includes('{') && !path.includes('/namespaces/default'), path);
  }
  assert.equal(isRouteMiss(404, '{"code":5,"message":"no route for GET /api/v1/x"}'), true);
  assert.equal(isRouteMiss(404, '{"code":5,"message":"Namespace e2e-probe-missing-namespace is not found."}'), false);
  assert.equal(isRouteMiss(404, '{"code":5,"message":"Not Found","details":[]}'), true);
  assert.equal(isRouteMiss(405, '{}'), true);
  assert.equal(isRouteMiss(501, '{}'), true);
  assert.equal(isRouteMiss(400, '{"code":3}'), false);
});

const fake = (id: string, extra: Partial<Scenario> = {}): Scenario => ({ id, gate: 'G5', title: id, needs: ['U15'], run: async () => {}, ...extra });

test('planning runs per-backend scenarios on every backend and the rest once; selection takes ids and prefixes', () => {
  const scenarios = [fake('c8.a'), fake('search.b', { perBackend: true })];
  assert.deepEqual(
    planRuns(scenarios, ['postgres', 'opensearch']).map((run) => `${run.scenario.id}@${run.backend}`),
    ['c8.a@postgres', 'search.b@postgres', 'search.b@opensearch'],
  );
  assert.deepEqual(
    selectScenarios(scenarios, ['search']).map((scenario) => scenario.id),
    ['search.b'],
  );
  assert.throws(() => selectScenarios([fake('x'), fake('x')], []), /duplicate scenario id/);
});

test('a scenario that hangs fails on its timeout and the report renders every row', async () => {
  const slow = fake('c8.slow', { timeoutMs: 50, run: () => new Promise(() => {}) });
  const result = await runScenario({ scenario: slow, backend: 'postgres' }, {} as ScenarioContext);
  assert.equal(result.status, 'fail');
  assert.match(result.detail ?? '', /timed out after 50 ms/);
  const markdown = renderMarkdown([result], { runId, startedAt: 'now', server: 'test' });
  assert.match(markdown, /\| c8\.slow \| G5 \| - \| fail \| U15 \| timed out after 50 ms \|/);
});

test('the scenario catalogue covers G5 and G6 with unique ids, both search backends and existing model fixtures', () => {
  const scenarios = allScenarios(join(scratch, 'nope'));
  const ids = scenarios.map((scenario) => scenario.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.at(-1), 'temporal.http-routes');
  for (const id of ['c8.service-task', 'c8.message-correlation', 'c8.signal-broadcast', 'c8.user-task', 'c8.decision-evaluate', 'c8.camunda7-model', 'golden.fixtures'])
    assert.ok(ids.includes(id), id);
  for (const id of ['temporal.sdk-client-worker', 'temporal.cli', 'temporal.ui', 'temporal.http-routes', 'temporal.auth', 'temporal.cross-surface'])
    assert.ok(ids.includes(id), id);
  assert.ok(scenarios.filter((scenario) => scenario.id.startsWith('search.')).every((scenario) => scenario.perBackend));
  assert.ok(scenarios.every((scenario) => scenario.gate === 'G5' || scenario.gate === 'G6'));
  const source = readdirSync(join(fixturesDir, '..', 'src'))
    .map((file) => readFileSync(join(fixturesDir, '..', 'src', file), 'utf8'))
    .join('\n');
  const models = [...source.matchAll(/'([a-z0-9-]+\.(?:bpmn|dmn))'/g)].map((match) => match[1]);
  assert.ok(models.length >= 10);
  for (const model of models) assert.ok(existsSync(join(fixturesDir, 'models', model)), model);
});

test('the harness options map onto the rice-flow-api startUnifiedServer config and its result is normalized', async () => {
  const env = { temporal: { grpcAddress: '127.0.0.1:7233', httpAddress: 'http://127.0.0.1:7243', namespace: 'default' }, postgres: { url: 'postgres://x' } };
  const options = serverOptions(env, 'postgres', newKeys());
  const config = toApiConfig(options) as { temporal: unknown; auth: unknown; listen: unknown };
  assert.deepEqual(config.temporal, { http: { upstream: 'http://127.0.0.1:7243' }, grpc: { upstream: '127.0.0.1:7233' } });
  assert.equal(config.auth, options.auth);
  assert.deepEqual(config.listen, { host: '0.0.0.0', httpPort: 0, grpcPort: 0 });
  const close = async () => {};
  assert.deepEqual(
    JSON.stringify(normalizeServer({ http: { port: 8080 }, grpcPort: 9090, close }, '0.0.0.0')),
    JSON.stringify({ httpUrl: 'http://127.0.0.1:8080', grpcAddress: '127.0.0.1:9090' }),
  );
  assert.equal(normalizeServer({ httpUrl: 'http://h:1/', grpcAddress: 'h:2', close }, '0.0.0.0').httpUrl, 'http://h:1');
  assert.throws(() => normalizeServer({ close }, '0.0.0.0'), /returned neither/);
  let received: unknown;
  const source = await resolveServerSource({}, async () => ({
    startUnifiedServer: async (input: unknown) => {
      received = input;
      return { http: { port: 1 }, grpcPort: 2, close };
    },
  }));
  assert.equal(source.kind, 'in-process');
  if (source.kind === 'in-process') assert.equal((await source.start(options)).grpcAddress, '127.0.0.1:2');
  assert.deepEqual((received as { temporal: unknown }).temporal, config.temporal);
});

test('conformance guard rejects unexpected statuses, unexpected diffs and stale known-difference entries', () => {
  assert.equal(Object.keys(KNOWN_DIFFERENCES).length, 20);
  const scenarios = goldenScenarios(goldenDir(join(fixturesDir, '..', '..', '..')));
  assert.equal(scenarios.length, 1);
  assert.equal(scenarios[0].id, 'golden.fixtures');
  assert.equal(scenarios[0].perBackend, true);

  const fixture = {
    scenario: 'sample',
    camundaVersion: '8.10.12',
    recordedAt: '2026-12-02T00:00:00.000Z',
    exchanges: [
      {
        name: 'step-a',
        request: { method: 'GET', path: '/v2/a' },
        response: { status: 404, contentType: 'application/problem+json', body: '{"status":404}' },
      },
    ],
  };
  const known = { 'sample/step-a': { expectedStatus: 200, reason: 'async lag' } };
  assert.deepEqual(
    verifyConformanceRun('sample', fixture, { exchanges: [{ ...fixture.exchanges[0], response: { status: 200, contentType: 'application/json', body: '{"ok":true}' } }] }, known),
    [],
  );
  assert.match(
    verifyConformanceRun('sample', fixture, { exchanges: [{ ...fixture.exchanges[0], response: { status: 500, contentType: 'application/json', body: '{}' } }] }, known).join('\n'),
    /status 500, expected 200/,
  );
  assert.match(verifyConformanceRun('sample', fixture, { exchanges: [fixture.exchanges[0]] }, known).join('\n'), /now matches; remove it/);
  assert.ok(DEFAULT_GOLDEN_DIR.endsWith('packages/api/test/fixtures/camunda-8.10'));
});

test('each selector must match before planning', () => {
  for (const only of ['c8,missing', 'missing', '', 'c8,']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '../src/cli.ts'), '--list', '--only', only], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--only/);
    assert.equal(result.stdout, '');
  }
});

test('cleanup reports all failures with the run id', async () => {
  const run: Exec = async (_, args) =>
    args.includes('ps') ? { code: 0, stdout: 'aaa', stderr: '' } : { code: 1, stdout: '', stderr: args.includes('network') ? 'network busy' : 'container busy' };
  await assert.rejects(new Docker(runId, { run }).cleanup(), new RegExp(`${runId}.*container busy.*network busy`));
});

test('cleanup reports listing errors after trying the network', async () => {
  let tried = false;
  const run: Exec = async (_, args) => {
    if (args.includes('ps')) throw new Error('listing failed');
    tried = true;
    return { code: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(new Docker(runId, { run }).cleanup(), new RegExp(`${runId}.*listing failed`));
  assert.ok(tried);
});

test('cleanup accepts resources already gone', async () => {
  const run: Exec = async (_, args) =>
    args.includes('ps') || args.includes('ls')
      ? { code: 0, stdout: args.includes('ps') ? 'aaa' : `${runId}-net`, stderr: '' }
      : {
          code: 1,
          stdout: '',
          stderr: args.includes('network') ? `Error response from daemon: network ${runId}-net not found` : 'Error response from daemon: No such container: aaa',
        };
  await new Docker(runId, { run }).cleanup();
});

test('cleanup failure keeps the failed environment and blocked scenario status', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '../src/cli.ts'), '--only', 'temporal.cli', '--report', scratch], {
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: scratch, TMPDIR: scratch, TSX_DISABLE_CACHE: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /harness.environment/);
  assert.match(result.stdout, /temporal.cli/);
  assert.match(result.stderr, /cleanup failed for rice-flow-e2e-/);
});
