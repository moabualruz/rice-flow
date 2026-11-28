import type { WorkflowModel } from '@moabualruz/rice-flow-model';
import { MODEL_BOUNDS } from '@moabualruz/rice-flow-model';
import type { ArchivedExecutionBundle, ExecutionBundle, ExecutionIdentity, InterpreterActivities } from '../interpreter/contracts.js';
import { InterpreterFault } from '../interpreter/contracts.js';
import { readArchivedJson } from './archive.js';

export async function hydrateExecutionBundle(
  loaded: ExecutionBundle | ArchivedExecutionBundle,
  identity: ExecutionIdentity,
  reader: InterpreterActivities['readWorkflowArchiveChunk'],
): Promise<ExecutionBundle> {
  if ('kind' in loaded && loaded.descriptor.bytes > MODEL_BOUNDS['workflow.execution.continueAsNewAtHistoryBytes'] / 2)
    throw new InterpreterFault('validation', 'workflow.lazy-model-closure-required');
  const bundle =
    'kind' in loaded ? await readArchivedJson<ExecutionBundle>(loaded.descriptor, identity, 'execution-bundle', (descriptor, index) => reader({ descriptor, index })) : loaded;
  if (bundle.releases.some((r) => r.ref.modelId === bundle.root.modelId && r.ref.release === bundle.root.release && r.ref.semanticHash === bundle.root.semanticHash)) return bundle;
  const root = bundle.releaseArchives?.find(
    (r) => r.ref.modelId === bundle.root.modelId && r.ref.release === bundle.root.release && r.ref.semanticHash === bundle.root.semanticHash,
  );
  if (!root) throw new InterpreterFault('validation', 'workflow.root-model-archive-unavailable');
  const model = await readArchivedJson<WorkflowModel>(root.descriptor, identity, 'workflow-model', (descriptor, index) => reader({ descriptor, index }));
  return { ...bundle, releases: [...bundle.releases, { ref: root.ref, model, lineageRef: root.lineageRef, reviewRef: root.reviewRef }] };
}
