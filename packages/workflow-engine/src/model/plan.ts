import type { WorkflowEdge, WorkflowModel, WorkflowNode } from '@moabualruz/rice-flow-model';
import { canonicalJson, MODEL_BOUNDS, MODEL_PROFILE, MODEL_ROUTES, sha256Hex, validateWorkflowModel } from '@moabualruz/rice-flow-model';
import { requireArchive } from '../history/archive.js';
import type { ExecutionBundle, OperationRegistration, Ref, ReleaseRef, RetryBudget, WorkflowRelease } from '../interpreter/contracts.js';
import { InterpreterFault } from '../interpreter/contracts.js';

export const digest = (value: unknown): string => sha256Hex(canonicalJson(value));
export function workflowSemanticHash(model: WorkflowModel): string {
  const { semanticHash: reported, ...semantic } = model;
  void reported;
  return digest(semantic);
}
export const sameRef = (a: Ref, b: Ref): boolean => a.id === b.id && a.version === b.version;
export const sameRelease = (a: ReleaseRef, b: ReleaseRef): boolean => digest(a) === digest(b);
export const refKey = (r: Ref): string => `${r.id}@${r.version}`;
export const releaseKey = (r: ReleaseRef): string => `${r.modelId}@${r.release}:${r.semanticHash}`;
export interface Plan {
  readonly release: WorkflowRelease;
  readonly nodes: ReadonlyMap<string, WorkflowNode>;
  readonly routes: ReadonlyMap<string, readonly WorkflowEdge[]>;
  readonly compensations: ReadonlyMap<string, readonly Extract<WorkflowNode, { kind: 'compensation-scope' }>[]>;
}
export interface CompiledExecution {
  readonly bundle: ExecutionBundle;
  readonly plans: ReadonlyMap<string, Plan>;
  readonly operations: ReadonlyMap<string, OperationRegistration>;
}
export function fail(code: string): never {
  throw new InterpreterFault('validation', `workflow.${code}`);
}
export function assertRetry(b: RetryBudget): void {
  if (
    ![b.startToCloseMs, b.scheduleToCloseMs, b.heartbeatMs, b.maximumAttempts, b.initialIntervalMs, b.maximumIntervalMs].every(Number.isSafeInteger) ||
    b.startToCloseMs < 1 ||
    b.scheduleToCloseMs < b.startToCloseMs ||
    b.scheduleToCloseMs > 2592000000 ||
    b.heartbeatMs < 1 ||
    b.heartbeatMs > b.startToCloseMs ||
    b.maximumAttempts < 1 ||
    b.maximumAttempts > 100 ||
    b.initialIntervalMs < 1 ||
    b.maximumIntervalMs < b.initialIntervalMs ||
    b.maximumIntervalMs > b.scheduleToCloseMs ||
    !b.nonRetryableErrorTypes.includes('CurrentAuthorityDenied') ||
    !b.nonRetryableErrorTypes.includes('ExternalEffectUnknown')
  )
    fail('catalog-retry-budget');
}
export function compileExecution(bundle: ExecutionBundle): CompiledExecution {
  if (
    bundle.interpreterVersion !== 'rice-flow-temporal-interpreter-v1' ||
    bundle.profileSha256 !== MODEL_PROFILE.inputsSha256 ||
    !bundle.activationRef ||
    !bundle.inputEvidenceRef ||
    !bundle.identity.bindingRef ||
    !bundle.identity.caseId ||
    !bundle.identity.tenantId ||
    !Number.isSafeInteger(bundle.identity.generation) ||
    bundle.identity.generation < 1
  )
    fail('execution-binding');
  // The accepted profile's scope is demo. A fixture/compiled profile cannot authorize live activation.
  if (bundle.identity.environment === 'live' && MODEL_PROFILE.scope !== 'live') fail('profile-not-live');
  assertRetry(bundle.controlRetry);
  if (bundle.controlRetry.maximumAttempts !== 1) fail('control-commit-retry-owner');
  if (bundle.releases.length < 1 || bundle.releases.length > MODEL_BOUNDS['workflow.model.maxNodes']) fail('release-closure-bound');
  const operations = new Map<string, OperationRegistration>();
  if (bundle.catalog.sha256 !== digest(bundle.catalog.operations)) fail('catalog-content-pin');
  for (const entry of bundle.catalog.operations) {
    if (operations.has(refKey(entry.ref)) || !entry.authorityContractRef || !entry.requestSchema.id || !entry.resultSchema.id) fail('catalog-registration');
    assertRetry(entry.retry);
    if ((entry.effect === 'commitment' || entry.effect === 'reservation') && entry.retry.maximumAttempts !== 1) fail('effect-retry-owner');
    operations.set(refKey(entry.ref), entry);
  }
  const plans = new Map<string, Plan>();
  for (const release of bundle.releases) {
    const validated = validateWorkflowModel(release.model);
    if (validated.status !== 'valid') fail(`canonical-model-invalid:${validated.diagnostics[0]?.code}`);
    if (
      release.model.modelId !== release.ref.modelId ||
      workflowSemanticHash(release.model) !== release.ref.semanticHash ||
      !release.lineageRef ||
      !release.reviewRef ||
      plans.has(releaseKey(release.ref))
    )
      fail('immutable-model-pin');
    if (
      !sameRef(release.model.dependencies.operationCatalog, bundle.catalog.ref) ||
      !bundle.inputSchemas.some((ref) => sameRef(ref, release.model.dependencies.inputSchema)) ||
      (sameRelease(release.ref, bundle.root) && !sameRef(release.model.dependencies.inputSchema, bundle.inputSchema))
    )
      fail('dependency-pin');
    const nodes = new Map(release.model.nodes.map((n) => [n.id, n]));
    const routes = new Map<string, WorkflowEdge[]>();
    const comps = new Map<string, Extract<WorkflowNode, { kind: 'compensation-scope' }>[]>();
    for (const edge of release.model.edges) {
      const list = routes.get(edge.from) ?? [];
      const key = edge.kind === 'branch' ? `${edge.kind}:${edge.branch}` : edge.kind === 'outcome' ? `${edge.kind}:${edge.outcome}` : edge.kind;
      if (edge.kind !== 'parallel-branch' && list.some((e) => (e.kind === 'branch' ? `${e.kind}:${e.branch}` : e.kind === 'outcome' ? `${e.kind}:${e.outcome}` : e.kind) === key))
        fail('ambiguous-route');
      list.push(edge);
      routes.set(edge.from, list);
    }
    for (const node of release.model.nodes) {
      const required = MODEL_ROUTES.requiredRoutes[node.kind as keyof typeof MODEL_ROUTES.requiredRoutes] as readonly string[];
      if (required.some((kind) => !(routes.get(node.id) ?? []).some((e) => e.kind === kind))) fail(`missing-explicit-route:${node.id}`);
      if (node.kind === 'parallel' && (routes.get(node.id) ?? []).filter((e) => e.kind === 'parallel-branch').length !== node.branches.length) fail('parallel-branch-routes');
      if (node.kind === 'exclusive-choice' && node.branches.some((b) => !(routes.get(node.id) ?? []).some((e) => e.kind === 'branch' && e.branch === b.id)))
        fail('choice-branch-route');
      if (node.kind === 'error-scope' && !(routes.get(node.id) ?? []).some((e) => e.kind === 'next')) fail('scope-success-route');
      if (node.kind === 'action' || node.kind === 'compensation-scope') {
        const op = operations.get(refKey(node.operation));
        if (!op?.contexts.includes(node.kind === 'action' ? 'action' : 'compensation')) fail('operation-unavailable');
        if (node.kind === 'compensation-scope') comps.set(node.compensates, [...(comps.get(node.compensates) ?? []), node]);
      }
      if (
        node.kind === 'decision' &&
        !bundle.decisions.some(
          (d) =>
            digest(d.ref) === digest(node.decision) &&
            d.conformanceRef &&
            d.evaluator.id === '@moabualruz/rice-flow-decision-engine' &&
            d.evaluator.kind === 'bounded-table' &&
            d.evaluator.version === '1.0.0' &&
            /^[a-f0-9]{64}$/.test(d.evaluator.implementationDigest) &&
            d.profile.id === release.model.profile.id &&
            d.profile.configurationVersion === release.model.profile.configurationVersion,
        )
      )
        fail('decision-owner-unavailable');
    }
    const visiting = new Set<string>(),
      visited = new Set<string>();
    const walk = (id: string): void => {
      if (visiting.has(id)) fail('unbounded-route-cycle');
      if (visited.has(id)) return;
      visiting.add(id);
      const n = nodes.get(id);
      if (!n) fail('unknown-route-target');
      const children = n.kind === 'sequence' ? n.steps : n.kind === 'parallel' ? n.branches : n.kind === 'repeat' ? [n.body] : n.kind === 'error-scope' ? n.contains : [];
      for (const next of [...children, ...(routes.get(id) ?? []).map((e) => e.to)]) walk(next);
      visiting.delete(id);
      visited.add(id);
    };
    walk(release.model.start);
    if (visited.size !== nodes.size) fail('unreachable-semantic-node');
    plans.set(releaseKey(release.ref), { release, nodes, routes, compensations: comps });
  }
  if (!plans.has(releaseKey(bundle.root))) fail('root-release-unavailable');
  const archived = new Map((bundle.releaseArchives ?? []).map((a) => [releaseKey(a.ref), a]));
  if (archived.size !== (bundle.releaseArchives ?? []).length || archived.size > MODEL_BOUNDS['workflow.model.maxNodes']) fail('duplicate-or-unbounded-archived-release');
  for (const a of archived.values()) {
    if (!a.lineageRef || !a.reviewRef || a.descriptor.kind !== 'workflow-model') fail('archived-release-review');
    requireArchive(a.descriptor, bundle.identity, 'workflow-model');
    const loaded = plans.get(releaseKey(a.ref));
    if (loaded) {
      const actual = [...loaded.nodes.values()]
        .filter((n): n is Extract<WorkflowNode, { kind: 'subflow' }> => n.kind === 'subflow')
        .map((n) => releaseKey(n.model))
        .sort();
      if (digest(actual) !== digest(a.subflows.map(releaseKey).sort())) fail('archived-subflow-closure-mismatch');
    }
  }
  const stack = new Set<string>();
  const children = (key: string, depth: number): void => {
    if (depth > MODEL_BOUNDS['workflow.subflow.maxDepth'] || stack.has(key)) fail('recursive-subflow');
    stack.add(key);
    const p = plans.get(key),
      a = archived.get(key);
    if (!p && !a) fail('subflow-unavailable');
    const refs = p ? [...p.nodes.values()].filter((n): n is Extract<WorkflowNode, { kind: 'subflow' }> => n.kind === 'subflow').map((n) => n.model) : a!.subflows;
    for (const ref of refs) children(releaseKey(ref), depth + 1);
    stack.delete(key);
  };
  children(releaseKey(bundle.root), 0);
  return { bundle, plans, operations };
}
export function route(plan: Plan, nodeId: string, kind: string, qualifier?: string): string {
  const candidates = (plan.routes.get(nodeId) ?? []).filter(
    (e) => e.kind === kind && (e.kind !== 'branch' || e.branch === qualifier) && (e.kind !== 'outcome' || e.outcome === qualifier),
  );
  if (candidates.length !== 1) fail(`explicit-route-unavailable:${nodeId}:${kind}`);
  return candidates[0]!.to;
}
export function semanticExecutionKey(identity: ExecutionBundle['identity'], release: ReleaseRef, nodeId: string, path: readonly string[]): string {
  return `wf-node:${digest(['rice-flow-workflow-node-v1', identity, release, nodeId, path])}`;
}
