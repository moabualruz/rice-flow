// Coverage of the documented Camunda 8.10 REST inventory (inventory.json: method, path, group and operation of all 244
// documented endpoints, compiled clean-room from docs.camunda.io on 2026-11-30). U15 owns the orchestration groups below;
// identity, administration, backup, cluster-wide (`/cluster/v2`), agent, document, audit and global listener groups are
// outside its scope. Every in-scope endpoint is either served or deferred here with the reason; the inventory test fails
// on an in-scope endpoint that is neither, and on a served `/v2` route the documentation does not list.

export const IN_SCOPE_GROUPS: readonly string[] = [
  'Ad-hoc sub-process',
  'Clock',
  'Cluster',
  'Conditional',
  'Decision definition',
  'Decision instance',
  'Decision requirements',
  'Element instance',
  'Expression',
  'Form',
  'Incident',
  'Job',
  'Message',
  'Message subscription',
  'Process definition',
  'Process instance',
  'Resource',
  'Signal',
  'User task',
  'Variable',
];

/** Deferred in-scope endpoints, matched by `<METHOD> <path>`, each with the reason. */
export const DEFERRED: readonly (readonly [RegExp, string])[] = [
  [/^[A-Z]+ \/cluster\/v2\//, 'cluster-wide endpoints describe Zeebe brokers and partitions; mapping them to the Temporal cluster is a follow-up'],
  [/^GET \/v2\/(topology|status)$/, 'topology and status describe Zeebe brokers; mapping them to the Temporal cluster is a follow-up'],
  [/\/statistics\//, 'statistics need aggregation queries on the pluggable search store'],
  [
    /^POST \/v2\/(process-instances\/(cancellation|deletion|migration|modification|incident-resolution|resumption|suspension)|decision-instances\/deletion|jobs\/batch-update)$/,
    'batch operations need the batch operation service',
  ],
  [/^POST \/v2\/process-instances\/\{processInstanceKey\}\/(migration|modification)$/, 'instance migration and modification are plan unit U17'],
  [
    /^POST \/v2\/process-instances\/\{processInstanceKey\}\/(suspension|resumption|deletion|business-id-assignment|incident-resolution)$/,
    'remaining U15 work: the runtime port gains these process instance operations next',
  ],
  [/^GET \/v2\/process-instances\/\{processInstanceKey\}\/(call-hierarchy|sequence-flows)$/, 'needs element instance history queries on the store'],
  [/^POST \/v2\/decision-instances\/\{decisionEvaluationKey\}\/deletion$/, 'needs history deletion in the store'],
  [/^PUT \/v2\/element-instances\/\{elementInstanceKey\}\/variables$/, 'remaining U15 work: the runtime port gains the set-variables update next'],
  [/^POST \/v2\/element-instances\/ad-hoc-activities\//, 'ad-hoc sub-process activation needs the token engine scope support (U08)'],
  [/^POST \/v2\/(expression|conditionals)\/evaluation$/, 'needs the FEEL evaluator (U01) behind the runtime port'],
  [/^(GET|POST) \/v2\/resources\//, 'generic resources need the deployment service resource store'],
  [/^GET \/v2\/(forms\/\{formKey\}|process-definitions\/\{processDefinitionKey\}\/form|user-tasks\/\{userTaskKey\}\/form)$/, 'forms need the deployment service form store'],
  [
    /^POST \/v2\/(correlated-message-subscriptions\/search|element-instances\/wait-states\/search|process-definitions\/\{processDefinitionKey\}\/variable-names\/search|user-tasks\/\{userTaskKey\}\/(audit-logs|effective-variables|variables)\/search)$/,
    'derived searches need queries the store does not offer yet (correlated subscriptions, wait states, variable names, user task audit and effective variables)',
  ],
];

export function deferralOf(method: string, path: string): string | undefined {
  const key = `${method} ${path}`;
  return DEFERRED.find(([pattern]) => pattern.test(key))?.[1];
}
