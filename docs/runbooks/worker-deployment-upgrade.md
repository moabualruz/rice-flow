# Runbook: BPMN Worker Deployment Upgrades, Replay, and Migration (U17 / G7)

This runbook covers deploying new `@moabualruz/rice-flow-bpmn-temporal` worker builds, draining pinned process instances, emergency workflow patching, and instance-level BPMN definition migration.

## 1. Pre-rollout replay gate (G7)

Before building or promoting a new worker deployment version:

1. Run the append-only replay gate and unit tests:
   `npm test -w @moabualruz/rice-flow-bpmn-temporal`
   This replays every recorded history in `packages/bpmn-temporal/test/histories` with `Worker.runReplayHistories`. Any non-determinism failure blocks rollout.
2. Run the full repository gate:
   `npm run gate`
3. When a deliberate workflow change adds new execution paths or releases new behavior, append new histories without deleting or overwriting prior release recordings:
   `RF_RECORD_HISTORIES=1 npm run test:temporal -w @moabualruz/rice-flow-bpmn-temporal`
   Optionally set `RF_HISTORY_RELEASE=<release-tag>` to prefix the newly appended files. Existing `.json` files in `packages/bpmn-temporal/test/histories` stay in place so every prior release remains covered by `npm test`.

## 2. Worker Deployment Versioning model

Workers register via `bpmnWorkerDeploymentOptions({ deploymentName, buildId })`, which sets `useWorkerVersioning: true` and `defaultVersioningBehavior: 'PINNED'`.

- **Running instances stay pinned:** An instance started on `build-a` continues executing on `build-a` until it completes or continues-as-new.
- **New instances route to target:** New process instances (including child workflows) start on the deployment's ramping or current version.
- **Upgrade on continue-as-new (`upgradeOnContinueAsNew`):** By default (`options.upgradeOnContinueAsNew ?? true`), when a pinned instance continues as new (because it reached `BpmnWorkflowLimits`, `continueAsNewSuggested`, or `migrate`) while `workflowInfo().targetWorkerDeploymentVersionChanged` is `true`, `bpmnProcessInstance` calls `makeContinueAsNewFunc({ initialVersioningBehavior: 'AUTO_UPGRADE' })`. The successor run moves to the new current build and pins there, allowing long-running instances to drain off old builds without a manual cut-over.

## 3. Rollout procedure

1. **Start new pollers:** Deploy workers running `<new-build-id>` on the same `taskQueue` and `deploymentName` before routing traffic to them.
2. **Optional canary ramp:** Shift a fraction of new executions to `<new-build-id>`:
   ```sh
   temporal worker deployment set-ramping-version \
     --deployment-name <deployment> \
     --build-id <new-build-id> \
     --percentage 10.0
   ```
   To abort a ramp, remove the ramping version:
   ```sh
   temporal worker deployment set-ramping-version \
     --deployment-name <deployment> \
     --build-id <new-build-id> \
     --delete
   ```
3. **Promote current version:** Promote `<new-build-id>` as the current version (clears ramping and directs all new runs and `AUTO_UPGRADE` continue-as-new runs to `<new-build-id>`):
   ```sh
   temporal worker deployment set-current-version \
     --deployment-name <deployment> \
     --build-id <new-build-id>
   ```
4. **Verify drainage of `<old-build-id>`:** Poll version status until drainage reports drained and no open pinned executions remain:
   ```sh
   temporal worker deployment describe-version \
     --deployment-name <deployment> \
     --build-id <old-build-id> \
     --report-task-queue-stats
   ```
   Wait until the version is neither current nor ramping and its drainage status reaches `DRAINED`. Keep `<old-build-id>` workers running while drainage status is `DRAINING`.
5. **Decommission old build:** Stop `<old-build-id>` pollers once drained, then delete the version record:
   ```sh
   temporal worker deployment delete-version \
     --deployment-name <deployment> \
     --build-id <old-build-id>
   ```
   Do not pass `--skip-drainage` while pinned instances are still running on `<old-build-id>`.

## 4. Emergency patching (`rice-flow.bpmn.*` patch ids)

Normal interpreter, compiler, or FEEL upgrades ship as a new pinned Worker Deployment Version, never as `patched()` branches. Use Temporal patching only for an emergency hotfix to an already-live pinned build when waiting for instances to finish or continue-as-new is unacceptable.

1. Register a unique patch id constant in `BPMN_PATCH_IDS` in `packages/bpmn-temporal/src/definitions.ts` under the `rice-flow.bpmn.` prefix (`PATCH_ID_PREFIX`).
2. Gate the hotfix branch in workflow code with `patched(BPMN_PATCH_IDS.<KEY>)`. `packages/bpmn-temporal/test/unit.test.mjs` fails if any workflow file calls `patched()` or `deprecatePatch()` with a literal id outside `BPMN_PATCH_IDS`, or if any id lacks the `rice-flow.bpmn.` prefix.
3. Replay all recorded histories (`npm test -w @moabualruz/rice-flow-bpmn-temporal`) to prove both pre-patch and post-patch histories execute deterministically.
4. Once all pre-patch executions have drained or continued-as-new, move the guard to `deprecatePatch(BPMN_PATCH_IDS.<KEY>)`, and remove the deprecated marker in a subsequent pinned release after those runs drain.

## 5. BPMN definition migration and modification

Upgrading the BPMN model of a running instance (as opposed to worker code) uses workflow updates validated against the engine state:

- **`modify`:** Validated by `modificationProblems(ir, engine, plan)` (`ModificationRefused`). On child instances (`input.parent !== undefined`), terminating the last active element is also refused with `ModificationRefused` (terminate the parent call activity instead).
- **`migrate`:** Loads the target definition via `rf.loadDefinition`, verifies `targetIrSha256` (`IrHashMismatch`), validates with `migrationProblems(ir, engine, plan, target)` (`MigrationRefused`), emits `migrated` projection records, and continues-as-new onto the target definition. Open jobs keep their keys and use the target element ids.
