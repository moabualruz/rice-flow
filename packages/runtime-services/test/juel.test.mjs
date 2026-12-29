// Deployment-scoped JUEL bean registry and activity wiring tests (issue #87).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { start, step } from '@moabualruz/rice-flow-bpmn-runtime';
import { bpmnExpressionEvaluator, bpmnLanguages, resolveJuelBeans } from '@moabualruz/rice-flow-bpmn-temporal';
import { compileCamunda, compileIngest, ingestCamunda7 } from '@moabualruz/rice-flow-camunda';
import { createJuelEvaluator, toIrJuelProgram } from '@moabualruz/rice-flow-juel';
import { createMemoryStore } from '../../store/src/memory/index.ts';
import { createRuntimeServices } from '../src/services.ts';
import { createRuntimeActivities } from '../src/temporal.ts';
import { fixture, makeHarness } from './support.mjs';

function bean(type, handlers = {}) {
  return {
    type,
    get(property) {
      if (handlers.properties && Object.hasOwn(handlers.properties, property)) return { ok: true, value: handlers.properties[property] };
      return { ok: false, failure: { code: 'juel.property-not-found', message: `no property ${property}` } };
    },
    invoke(method, args) {
      const fn = handlers.methods?.[method];
      if (!fn) return { ok: false, failure: { code: 'juel.method-not-found', message: `no method ${method}` } };
      return fn(args);
    },
  };
}

const juelEval = createJuelEvaluator();
function compileJuelExpr(source) {
  const program = juelEval.compileExpression(source);
  assert.equal(program.kind, 'juel', source);
  return toIrJuelProgram(program);
}

const noopGateway = { deliverMessage: async () => 'accepted', startInstance: async () => {}, signal: async () => {} };
const noopSchedules = { upsert: async () => {}, remove: async () => {}, list: async () => [] };
const noopCompletion = { complete: async () => 'completed' };

test('deployment-scoped JUEL beans isolate across deployments and keep read-only execution as default', async () => {
  const h = makeHarness();
  const res = await h.deployments.deploy({
    resources: [fixture('order-v1.bpmn')],
    beans: {
      pricing: bean('bean:pricing', {
        properties: { rate: { kind: 'long', value: '15' } },
        methods: { quote: ([x]) => ({ ok: true, value: { kind: 'long', value: String(Number(x.value) * 15) } }) },
      }),
    },
  });
  const defKey = res.deployments[0].processDefinition.processDefinitionKey;
  assert.deepEqual(
    h.juel.evaluator({ tenantId: '<default>', processDefinitionKey: defKey }).evaluate(compileJuelExpr(`\${pricing.quote(3)}`), { variables: {}, now: '2026-01-01T00:00:00Z' }),
    { ok: true, value: 45 },
  );

  const store = createMemoryStore();
  const services = createRuntimeServices({
    store,
    gateway: noopGateway,
    completion: noopCompletion,
    schedules: noopSchedules,
    bpmn: {
      compile: async () => ({
        processes: [
          {
            bpmnProcessId: 'p',
            ir: {
              sha256: 'sha-1',
              elements: [],
              scopes: [],
              flows: [],
              messages: [],
              signals: [],
              errors: [],
              escalations: [],
              dataObjects: [],
              dataStores: [],
              schema: 'rice-flow.bpmn-ir/1',
              bpmnProcessId: 'p',
              feel: { id: 'f', version: '1' },
              source: { format: 'bpmn', resourceSha256: '0'.repeat(64) },
            },
            name: 'P',
            versionTag: null,
            elementNames: {},
            hasStartForm: false,
          },
        ],
        diagnostics: [],
      }),
    },
    juelBeans: { globalBean: bean('bean:global', { properties: { tag: 'global' } }) },
  });
  const deployed = await services.deployments.deploy({
    resources: [{ name: 'p.bpmn', content: '<definitions/>' }],
    beans: {
      sampleBean: bean('bean:sample', { properties: { value: 'from-deploy' } }),
    },
  });
  const deployedKey = deployed.deployments[0].processDefinition.processDefinitionKey;
  const evalDeployed = services.juel.evaluator({ tenantId: '<default>', processDefinitionKey: deployedKey });
  const evalOther = services.juel.evaluator({ tenantId: 'other-tenant', processDefinitionKey: '999999' });

  assert.deepEqual(evalDeployed.evaluate(compileJuelExpr(`\${sampleBean.value}`), { variables: {}, now: '2026-01-01T00:00:00Z' }), { ok: true, value: 'from-deploy' });
  assert.deepEqual(evalDeployed.evaluate(compileJuelExpr(`\${globalBean.tag}`), { variables: {}, now: '2026-01-01T00:00:00Z' }), { ok: true, value: 'global' });
  assert.deepEqual(evalDeployed.evaluate(compileJuelExpr(`\${execution.getVariable('x')}`), { variables: { x: 42 }, now: '2026-01-01T00:00:00Z' }), { ok: true, value: 42 });
  assert.deepEqual(evalDeployed.evaluate(compileJuelExpr(`\${sampleBean}`), { variables: { sampleBean: 'shadowed' }, now: '2026-01-01T00:00:00Z' }), {
    ok: true,
    value: 'shadowed',
  });

  const missing = evalOther.evaluate(compileJuelExpr(`\${sampleBean.value}`), { variables: {}, now: '2026-01-01T00:00:00Z' });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /juel\.unknown-identifier/);

  const temporalResolver = resolveJuelBeans(services.juel.asTemporalRegistry(), { definitionKey: deployedKey, tenantId: '<default>' });
  assert.ok(temporalResolver?.resolve('sampleBean'));
  assert.ok(defKey);
});

test('rf.juelBean activity runs async I/O beans deterministically while workflow evaluator fails closed on async beans', async () => {
  const store = createMemoryStore();
  let ioCalls = 0;
  const services = createRuntimeServices({
    store,
    gateway: noopGateway,
    completion: noopCompletion,
    schedules: noopSchedules,
    bpmn: {
      compile: async () => ({
        processes: [
          {
            bpmnProcessId: 'p',
            ir: {
              sha256: 'sha-io',
              elements: [],
              scopes: [],
              flows: [],
              messages: [],
              signals: [],
              errors: [],
              escalations: [],
              dataObjects: [],
              dataStores: [],
              schema: 'rice-flow.bpmn-ir/1',
              bpmnProcessId: 'p',
              feel: { id: 'f', version: '1' },
              source: { format: 'bpmn', resourceSha256: '0'.repeat(64) },
            },
            name: 'P',
            versionTag: null,
            elementNames: {},
            hasStartForm: false,
          },
        ],
        diagnostics: [],
      }),
    },
  });
  const deployed = await services.deployments.deploy({
    resources: [{ name: 'p.bpmn', content: '<definitions/>' }],
    beans: {
      remoteMailer: {
        type: 'bean:remoteMailer',
        activityOnly: true,
        async get(prop) {
          await Promise.resolve();
          ioCalls++;
          return prop === 'status' ? { ok: true, value: 'ready' } : { ok: false, failure: { code: 'juel.property-not-found', message: 'missing' } };
        },
        async invoke(method, [to]) {
          await Promise.resolve();
          ioCalls++;
          if (method === 'send') return { ok: true, value: `sent:${String(to)}` };
          return { ok: false, failure: { code: 'juel.method-not-found', message: `unknown ${method}` } };
        },
      },
    },
  });
  const defKey = deployed.deployments[0].processDefinition.processDefinitionKey;
  const activities = createRuntimeActivities(services);

  // Inside the synchronous workflow evaluator, an async I/O bean fails closed instead of running non-deterministic I/O.
  const syncEval = services.juel.evaluator({ tenantId: '<default>', processDefinitionKey: defKey });
  const blocked = syncEval.evaluate(compileJuelExpr(`\${remoteMailer.send('ops@example.com')}`), { variables: {}, now: '2026-01-01T00:00:00Z' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /rf\.juelBean/);
  assert.equal(ioCalls, 0);

  // Inside the rf.juelBean activity, async I/O resolves the deployment-scoped bean via definitionKey.
  const invoked = await activities['rf.juelBean']({
    processInstanceKey: '100',
    tenantId: '<default>',
    definitionKey: defKey,
    bean: 'remoteMailer',
    operation: 'invoke',
    method: 'send',
    args: ['ops@example.com'],
  });
  assert.deepEqual(invoked, { ok: true, value: 'sent:ops@example.com' });
  assert.deepEqual(
    await activities['rf.juelBean']({
      processInstanceKey: '100',
      tenantId: '<default>',
      definitionKey: defKey,
      bean: 'remoteMailer',
      operation: 'get',
      property: 'status',
    }),
    { ok: true, value: 'ready' },
  );
  assert.equal(ioCalls, 2);

  const missing = await activities['rf.juelBean']({
    processInstanceKey: '100',
    tenantId: '<default>',
    definitionKey: defKey,
    bean: 'unknownBean',
    operation: 'get',
    property: 'x',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'juel.unknown-identifier');
});

test('Camunda 7 bean models (sampleBean and jobAnnouncementService) complete when wired through deployment JuelBeanService', async () => {
  const langs = bpmnLanguages();
  const sampleXml = readFileSync(new URL('../../camunda/test/fixtures/camunda7/camunda-community-hub__camunda-7-to-8-migration__process.bpmn', import.meta.url), 'utf8');
  const jobAnnXml = readFileSync(new URL('../../camunda/test/fixtures/camunda7/camunda__camunda-bpm-examples__camunda-testing-job-announcement.bpmn', import.meta.url), 'utf8');
  const sampleIngest = await ingestCamunda7(sampleXml, { feel: langs.feel });
  const sampleIr = (await compileIngest(sampleXml, sampleIngest, langs.feel, compileCamunda)).irs[0];
  const jobAnnIngest = await ingestCamunda7(jobAnnXml, { feel: langs.feel });
  const jobAnnIr = (await compileIngest(jobAnnXml, jobAnnIngest, langs.feel, compileCamunda)).irs[0];

  const store = createMemoryStore();
  const services = createRuntimeServices({
    store,
    gateway: noopGateway,
    completion: noopCompletion,
    schedules: noopSchedules,
    bpmn: {
      compile: async (r) => ({
        processes: [
          {
            bpmnProcessId: r.name === 'sample.bpmn' ? sampleIr.bpmnProcessId : jobAnnIr.bpmnProcessId,
            ir: r.name === 'sample.bpmn' ? sampleIr : jobAnnIr,
            name: null,
            versionTag: null,
            elementNames: {},
            hasStartForm: false,
          },
        ],
        diagnostics: [],
      }),
    },
  });

  const d1 = await services.deployments.deploy({
    resources: [{ name: 'sample.bpmn', content: sampleXml }],
    beans: {
      sampleBean: bean('bean:sampleBean', {
        methods: { someMethod: ([y]) => ({ ok: true, value: `answered:${String(y)}` }) },
      }),
    },
  });
  const d2 = await services.deployments.deploy({
    resources: [{ name: 'job-ann.bpmn', content: jobAnnXml }],
    beans: {
      jobAnnouncementService: bean('bean:jobAnnouncementService', {
        methods: {
          findRequester: () => ({ ok: true, value: 'alice' }),
          findEditor: () => ({ ok: true, value: 'bob' }),
          notifyAboutPostings: () => ({ ok: true, value: null }),
        },
      }),
    },
  });

  const runToEnd = (ir, defKey, variables) => {
    const env = {
      now: '2026-01-01T00:00:00Z',
      feel: bpmnExpressionEvaluator({ feel: langs.feel }, { resolver: services.juel.resolver({ tenantId: '<default>', processDefinitionKey: defKey }) }),
    };
    let block = 0n;
    const keys = () => {
      block += 1n;
      const s = 2251799813685248n + block * 100000n;
      return { start: String(s), end: String(s + 99999n) };
    };
    let res = start(ir, { type: 'start', variables, key: keys(), inputId: 's' }, env);
    let stepNum = 0;
    const queue = [];
    const absorb = (commands) => {
      for (const c of commands) {
        if (c.type === 'scheduleJob') queue.push({ type: 'jobCompleted', jobKey: c.job.jobKey, payload: {} });
        if (c.type === 'createUserTask') queue.push({ type: 'userTaskCompleted', userTaskKey: c.task.userTaskKey, variables: { approved: true } });
        if (c.type === 'startChild') queue.push({ type: 'childCompleted', childKey: c.child.childKey, payload: { variables: {} } });
        if (c.type === 'complete') return { status: 'completed', variables: c.variables };
        if (c.type === 'raiseIncident') return { status: 'incident', incident: c.incident };
      }
      return undefined;
    };
    let done = absorb(res.commands);
    while (!done && stepNum++ < 50) {
      const next = queue.shift();
      assert.ok(next, 'process must advance');
      res = step(ir, res.state, { ...next, inputId: `e-${stepNum}` }, env);
      done = absorb(res.commands);
    }
    return done;
  };

  const sampleResult = runToEnd(sampleIr, d1.deployments[0].processDefinition.processDefinitionKey, { y: 'hello', x: 10 });
  assert.equal(sampleResult.status, 'completed', JSON.stringify(sampleResult));
  assert.equal(sampleResult.variables.theAnswer, 'answered:hello');

  const jobAnnResult = runToEnd(jobAnnIr, d2.deployments[0].processDefinition.processDefinitionKey, { jobAnnouncementId: 7, approved: true });
  assert.equal(jobAnnResult.status, 'completed', JSON.stringify(jobAnnResult));
});

test('process bean scope keeps tenant and process names separate', () => {
  const { juel } = makeHarness();
  const a = { tenantId: 'north:eu', processDefinitionId: 'order' };
  const b = { tenantId: 'north', processDefinitionId: 'eu:order' };
  const first = bean('first');
  const second = bean('second');
  juel.register({ pricing: first }, a);
  juel.register({ pricing: second }, b);
  assert.equal(juel.beans(a).pricing, first);
  assert.equal(juel.beans(b).pricing, second);
});
