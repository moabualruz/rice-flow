// U17 acceptance on the Temporal CLI dev server: child-instance modify refusal, migration of active jobs and boundary
// subscriptions, pinned Worker Deployment Versioning rollout, and upgrade on continue-as-new (plan G7, issue #91).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Worker } from '@temporalio/worker';
import {
  bpmnWorkerDeploymentOptions,
  broadcastSignal,
  completeUserTask,
  migrate,
  modify,
  processInstanceStartOptions,
  processInstanceWorkflowId,
  stateQuery,
} from '../../dist/index.js';
import { compileProcess } from '../support/compile.mjs';
import { recordHistories, rejectsWith, startHarness, until, workflowsPath } from './harness.mjs';

const devServerOnly = { skip: process.env.RF_TIME_SKIPPING === '1' ? 'Worker Deployment Versioning requires the dev server' : false };

let h;
before(async () => {
  h = await startHarness({ timeSkipping: process.env.RF_TIME_SKIPPING === '1' });
});
after(async () => {
  if (h) await recordHistories(h.client);
  await h?.stop();
});

const job = (type, retries = 3) => ({ kind: 'job', mode: 'job', type, retries, headers: {} });
const flow = (ids) =>
  ids
    .slice(1)
    .map((id, i) => `<sequenceFlow id="f${i}" sourceRef="${ids[i]}" targetRef="${id}" />`)
    .join('\n');

test('modify refuses terminating the last active element of a child instance while allowing partial or replacing edits', async () => {
  const child = await compileProcess(
    `<process id="u17-child" isExecutable="true">
      <startEvent id="cs" />
      <parallelGateway id="fork" />
      <userTask id="left" />
      <userTask id="right" />
      <parallelGateway id="join" />
      <userTask id="extra" />
      <endEvent id="ce" />
      <sequenceFlow id="c0" sourceRef="cs" targetRef="fork" />
      <sequenceFlow id="c1" sourceRef="fork" targetRef="left" />
      <sequenceFlow id="c2" sourceRef="fork" targetRef="right" />
      <sequenceFlow id="c3" sourceRef="left" targetRef="join" />
      <sequenceFlow id="c4" sourceRef="right" targetRef="join" />
      <sequenceFlow id="c5" sourceRef="join" targetRef="ce" />
      <sequenceFlow id="c6" sourceRef="extra" targetRef="ce" />
    </process>`,
  );
  h.runtime.deploy(child);
  const parent = await compileProcess(
    `<process id="u17-parent" isExecutable="true"><startEvent id="ps" /><callActivity id="call" calledElement="u17-child" /><endEvent id="pe" />${flow(['ps', 'call', 'pe'])}</process>`,
  );
  const { handle, definitionKey } = await h.start(parent, {});
  const childKey = await until(() => h.runtime.childrenOf(definitionKey).at(-1));
  const leftKey = await until(() => h.runtime.keyOf(childKey, 'userTask', 'left'));
  const rightKey = await until(() => h.runtime.keyOf(childKey, 'userTask', 'right'));
  const childHandle = h.client.workflow.getHandle(processInstanceWorkflowId(childKey));

  // Terminating both branches leaves the child empty: refused.
  await rejectsWith(
    childHandle.executeUpdate(modify, { args: [{ inputId: 'cm-both', plan: { terminate: [{ elementId: 'left' }, { elementId: 'right' }] } }] }),
    /ModificationRefused|last active element of a child/,
    'terminating all elements of a child instance is refused',
  );

  // Terminating one branch while the other remains active succeeds.
  await childHandle.executeUpdate(modify, { args: [{ inputId: 'cm-left', plan: { terminate: [{ elementId: 'left' }] } }] });
  assert.ok(h.runtime.trace(childKey).includes('left:terminated'));

  // Now `right` is the last active element: terminating it alone is refused.
  const rightInstance = h.runtime.records(childKey).find((r) => r.valueType === 'elementInstance' && r.elementId === 'right' && r.intent === 'activated')?.key;
  await rejectsWith(
    childHandle.executeUpdate(modify, { args: [{ inputId: 'cm-last', plan: { terminate: [{ elementInstanceKey: rightInstance }] } }] }),
    /ModificationRefused|last active element of a child/,
    'terminating the last active element of a child instance is refused',
  );

  // Replacing the last element by activating another keeps the child alive.
  await childHandle.executeUpdate(modify, {
    args: [{ inputId: 'cm-replace', plan: { activate: [{ elementId: 'extra' }], terminate: [{ elementId: 'right' }] } }],
  });
  const extraKey = await until(() => h.runtime.keyOf(childKey, 'userTask', 'extra'));
  await childHandle.executeUpdate(completeUserTask, { args: [{ inputId: 'ct-extra', userTaskKey: extraKey, variables: { ok: true } }] });
  assert.notEqual(leftKey, rightKey);
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.equal(result.variables.ok, true);
});

test('migration renames active jobs and boundary message subscriptions and emits migrated records', async () => {
  const source = bindJob(
    await compileProcess(
      `<process id="u17-mig" isExecutable="true">
        <startEvent id="start" />
        <serviceTask id="old-work" />
        <boundaryEvent id="old-cancel" attachedToRef="old-work" cancelActivity="true"><messageEventDefinition id="md" messageRef="m_abort" /></boundaryEvent>
        <endEvent id="end" />
        <endEvent id="aborted" />
        ${flow(['start', 'old-work', 'end'])}
        <sequenceFlow id="fa" sourceRef="old-cancel" targetRef="aborted" />
      </process>`,
      '<message id="m_abort" name="abort" />',
    ),
    { 'old-work': job('work-job') },
  );
  const target = bindJob(
    await compileProcess(
      `<process id="u17-mig" isExecutable="true">
        <startEvent id="start" />
        <serviceTask id="new-work" />
        <boundaryEvent id="new-cancel" attachedToRef="new-work" cancelActivity="true"><messageEventDefinition id="md" messageRef="m_abort" /></boundaryEvent>
        <userTask id="verify" />
        <endEvent id="end" />
        <endEvent id="aborted" />
        ${flow(['start', 'new-work', 'verify', 'end'])}
        <sequenceFlow id="fa" sourceRef="new-cancel" targetRef="aborted" />
      </process>`,
      '<message id="m_abort" name="abort" />',
    ),
    { 'new-work': job('work-job') },
  );
  const { handle, processInstanceKey } = await h.start(source, {});
  const deployed = h.runtime.deploy(target);
  const [openJob] = await until(() => h.runtime.openJobs(processInstanceKey, 'old-work').length && h.runtime.openJobs(processInstanceKey, 'old-work'));
  await until(() => h.runtime.records(processInstanceKey).some((r) => r.valueType === 'messageSubscription' && r.elementId === 'old-cancel'));

  await rejectsWith(
    handle.executeUpdate(migrate, {
      args: [
        {
          inputId: 'm-hash',
          plan: { targetIrSha256: 'wrong', mappings: [{ sourceElementId: 'old-work', targetElementId: 'new-work' }] },
          targetDefinitionKey: deployed.definitionKey,
          targetIrSha256: deployed.irSha256,
          targetProcessDefinitionVersion: 2,
        },
      ],
    }),
    /IR hash mismatch|IrHashMismatch/,
  );

  // Leaving old-cancel unmapped while new-cancel subscribes to the same static message name is refused.
  await rejectsWith(
    handle.executeUpdate(migrate, {
      args: [
        {
          inputId: 'm-bad',
          plan: { targetIrSha256: target.sha256, mappings: [{ sourceElementId: 'old-work', targetElementId: 'new-work' }] },
          targetDefinitionKey: deployed.definitionKey,
          targetIrSha256: deployed.irSha256,
          targetProcessDefinitionVersion: 2,
        },
      ],
    }),
    /migration refused|MigrationRefused/,
  );

  await handle.executeUpdate(migrate, {
    args: [
      {
        inputId: 'm-ok',
        plan: {
          targetIrSha256: target.sha256,
          mappings: [
            { sourceElementId: 'old-work', targetElementId: 'new-work' },
            { sourceElementId: 'old-cancel', targetElementId: 'new-cancel' },
          ],
        },
        targetDefinitionKey: deployed.definitionKey,
        targetIrSha256: deployed.irSha256,
        targetProcessDefinitionVersion: 2,
      },
    ],
  });
  await until(async () => (await handle.query(stateQuery)).runs >= 2);
  const migratedRecords = h.runtime.records(processInstanceKey).filter((r) => r.intent === 'migrated');
  assert.ok(migratedRecords.some((r) => r.valueType === 'job' && r.elementId === 'new-work'));
  assert.ok(migratedRecords.some((r) => r.valueType === 'messageSubscription' && r.elementId === 'new-cancel'));

  await until(() => h.runtime.jobs.get(openJob.job.jobKey)?.issued >= 2);
  await h.runtime.completeJob(openJob.job.jobKey, { outcome: 'completed', variables: { workDone: true } });
  const verifyKey = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'verify'));
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'v-1', userTaskKey: verifyKey, variables: {} }] });
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.equal(result.variables.workDone, true);
});

async function startVersionedWorker(taskQueue, deploymentName, buildId, workflowsPath) {
  const worker = await Worker.create({
    connection: h.env.nativeConnection,
    taskQueue,
    workflowsPath,
    activities: h.runtime.activities(),
    identity: `${deploymentName}-${buildId}`,
    workerDeploymentOptions: bpmnWorkerDeploymentOptions({ deploymentName, buildId }),
  });
  const running = worker.run();
  return {
    worker,
    async stop() {
      worker.shutdown();
      await running;
    },
  };
}

test('pinned Worker Deployment Versioning rollout: build A finishes existing instances while build B serves new ones', devServerOnly, async () => {
  const taskQueue = 'rice-flow-u17-rollout';
  const deploymentName = 'rice-flow-u17-rollout-dep';
  const workerA = await startVersionedWorker(taskQueue, deploymentName, 'build-a', workflowsPath);
  const workerB = await startVersionedWorker(taskQueue, deploymentName, 'build-b', workflowsPath);
  try {
    await h.client.workflowService.setWorkerDeploymentCurrentVersion({
      namespace: 'default',
      deploymentName,
      buildId: 'build-a',
      ignoreMissingTaskQueues: true,
    });
    const ir = await compileProcess(
      `<process id="u17-rollout" isExecutable="true"><startEvent id="s" /><userTask id="step1" /><endEvent id="e" />${flow(['s', 'step1', 'e'])}</process>`,
    );
    const deployed = h.runtime.deploy(ir);

    const startOnQueue = async () => {
      const keyBlock = h.runtime.allocate(10_000);
      const { workflowType, ...options } = processInstanceStartOptions(
        { ...deployed, processDefinitionVersion: 1, variables: {}, keyBlock },
        { taskQueue, bpmnProcessId: 'u17-rollout' },
      );
      const handle = await h.client.workflow.start(workflowType, options);
      return { handle, processInstanceKey: keyBlock.start };
    };

    const instA = await startOnQueue();
    const taskA = await until(() => h.runtime.keyOf(instA.processInstanceKey, 'userTask', 'step1'));
    const descA0 = await instA.handle.describe();
    assert.equal(descA0.raw.workflowExecutionInfo?.versioningInfo?.deploymentVersion?.buildId, 'build-a');

    await h.client.workflowService.setWorkerDeploymentCurrentVersion({
      namespace: 'default',
      deploymentName,
      buildId: 'build-b',
      ignoreMissingTaskQueues: true,
    });

    const instB = await startOnQueue();
    const taskB = await until(() => h.runtime.keyOf(instB.processInstanceKey, 'userTask', 'step1'));
    const descB = await instB.handle.describe();
    assert.equal(descB.raw.workflowExecutionInfo?.versioningInfo?.deploymentVersion?.buildId, 'build-b');

    // Finish instA after build-b became current: it remains pinned to build-a and completes cleanly.
    await instA.handle.executeUpdate(completeUserTask, { args: [{ inputId: 'a-1', userTaskKey: taskA, variables: { on: 'a' } }] });
    assert.equal((await instA.handle.result()).outcome, 'completed');
    const descA1 = await instA.handle.describe();
    assert.equal(descA1.raw.workflowExecutionInfo?.versioningInfo?.deploymentVersion?.buildId, 'build-a');

    await instB.handle.executeUpdate(completeUserTask, { args: [{ inputId: 'b-1', userTaskKey: taskB, variables: { on: 'b' } }] });
    assert.equal((await instB.handle.result()).outcome, 'completed');
  } finally {
    await workerA.stop();
    await workerB.stop();
  }
});

test('long-running pinned instance upgrades to the new current build on continue-as-new so old builds drain', devServerOnly, async () => {
  const taskQueue = 'rice-flow-u17-upgrade-can';
  const deploymentName = 'rice-flow-u17-upgrade-dep';
  const workerA = await startVersionedWorker(taskQueue, deploymentName, 'build-a', workflowsPath);
  const workerB = await startVersionedWorker(taskQueue, deploymentName, 'build-b', workflowsPath);
  try {
    await h.client.workflowService.setWorkerDeploymentCurrentVersion({
      namespace: 'default',
      deploymentName,
      buildId: 'build-a',
      ignoreMissingTaskQueues: true,
    });
    const ir = await compileProcess(
      `<process id="u17-long" isExecutable="true"><startEvent id="s" /><userTask id="wait" /><endEvent id="e" />${flow(['s', 'wait', 'e'])}</process>`,
    );
    const deployed = h.runtime.deploy(ir);
    const keyBlock = h.runtime.allocate(10_000);
    const { workflowType, ...options } = processInstanceStartOptions(
      { ...deployed, processDefinitionVersion: 1, variables: {}, keyBlock },
      { taskQueue, bpmnProcessId: 'u17-long' },
    );
    const handle = await h.client.workflow.start(workflowType, options);
    const processInstanceKey = keyBlock.start;
    const waitKey = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'wait'));
    assert.equal((await handle.describe()).raw.workflowExecutionInfo?.versioningInfo?.deploymentVersion?.buildId, 'build-a');

    await h.client.workflowService.setWorkerDeploymentCurrentVersion({
      namespace: 'default',
      deploymentName,
      buildId: 'build-b',
      ignoreMissingTaskQueues: true,
    });
    await until(async () => {
      const d = await h.client.workflowService.describeWorkerDeployment({ namespace: 'default', deploymentName });
      return d.workerDeploymentInfo?.routingConfig?.currentDeploymentVersion?.buildId === 'build-b';
    });

    // Advance steps to hit maxStepsPerRun (200) while targetWorkerDeploymentVersionChanged is true.
    for (let i = 0; i < 205; i += 50) {
      await Promise.all(Array.from({ length: Math.min(50, 205 - i) }, (_, j) => handle.signal(broadcastSignal, { inputId: `u17-sig-${i + j}`, name: 'noise', variables: {} })));
    }

    await until(async () => (await handle.query(stateQuery)).runs >= 2);
    const upgradedDesc = await handle.describe();
    assert.equal(upgradedDesc.raw.workflowExecutionInfo?.versioningInfo?.deploymentVersion?.buildId, 'build-b');

    await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'done-1', userTaskKey: waitKey, variables: { finished: true } }] });
    const result = await handle.result();
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(result.variables, { finished: true });

    const versionInfo = await h.client.workflowService.describeWorkerDeploymentVersion({
      namespace: 'default',
      deploymentVersion: { deploymentName, buildId: 'build-a' },
    });
    assert.ok(versionInfo.workerDeploymentVersionInfo, 'describeWorkerDeploymentVersion reports build-a status');
  } finally {
    await workerA.stop();
    await workerB.stop();
  }
});

function bindJob(ir, bindings) {
  return { ...ir, elements: ir.elements.map((e) => (bindings[e.id] ? { ...e, binding: bindings[e.id] } : e)) };
}
