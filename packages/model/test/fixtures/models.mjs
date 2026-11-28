// Canonical workflow and decision model fixtures (synthetic). Origin: the model section of the origin contract fixtures.
const sha = 'a'.repeat(64);

const profile = { id: 'rice-flow-bounded-v1', configurationVersion: 1 };
const cad = (minorUnits) => ({ type: 'money-exact-decimal', value: { currency: 'CAD', minorUnits } });

export const workflowModel = {
  schema: 'rice-flow.workflow-model/1',
  modelId: 'recovery.missed-flight',
  revision: 4,
  baseRevision: 3,
  profile,
  dependencies: {
    operationCatalog: { id: 'rice-flow.operations', version: '1.0.0' },
    inputSchema: { id: 'recovery.case-input', version: '1.2.0' },
    decisionReleases: [{ modelId: 'recovery.eligibility', release: '1.0.0', semanticHash: sha, decisionId: 'reroute-allowed' }],
  },
  inputs: [
    { name: 'caseId', type: 'string', factPath: 'case.id', required: true, nullable: false, unknown: 'error' },
    { name: 'declaredValue', type: 'money-exact-decimal', factPath: 'package.declaredValue', required: true, nullable: false, unknown: 'hold' },
    { name: 'insuredValue', type: 'money-exact-decimal', factPath: 'package.insuredValue', required: false, nullable: true },
    { name: 'handoverDeadline', type: 'instant', factPath: 'case.handoverDeadline', required: true, nullable: false, unknown: 'hold' },
  ],
  start: 'start',
  nodes: [
    { id: 'start', kind: 'start' },
    {
      id: 'eligibility',
      kind: 'decision',
      decision: { modelId: 'recovery.eligibility', release: '1.0.0', semanticHash: sha, decisionId: 'reroute-allowed' },
      facts: [
        { name: 'declaredValue', type: 'money-exact-decimal', source: { kind: 'input', input: 'declaredValue' } },
        { name: 'insuredValue', type: 'money-exact-decimal', source: { kind: 'input', input: 'insuredValue' } },
      ],
    },
    { id: 'reroute', kind: 'action', operation: { id: 'matching.reroute', version: '1.0.0' }, inputs: [{ name: 'caseId', type: 'string', source: { kind: 'input', input: 'caseId' } }], idempotencyBinding: 'caseId' },
    { id: 'await-handover', kind: 'timer', deadline: { kind: 'fact-instant', binding: 'handoverDeadline', sourceZone: 'America/Toronto' } },
    { id: 'done', kind: 'end', disposition: 'successful' },
    { id: 'held', kind: 'end', disposition: 'held' },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'eligibility', kind: 'next' },
    { id: 'e2', from: 'eligibility', to: 'reroute', kind: 'outcome', outcome: 'permit' },
    { id: 'e3', from: 'eligibility', to: 'held', kind: 'outcome', outcome: 'deny' },
    { id: 'e4', from: 'eligibility', to: 'held', kind: 'outcome', outcome: 'unknown' },
    { id: 'e4c', from: 'eligibility', to: 'held', kind: 'outcome', outcome: 'conflict' },
    { id: 'e4e', from: 'eligibility', to: 'held', kind: 'outcome', outcome: 'error' },
    { id: 'e5', from: 'reroute', to: 'await-handover', kind: 'result' },
    { id: 'e6', from: 'reroute', to: 'held', kind: 'error' },
    { id: 'e7', from: 'await-handover', to: 'done', kind: 'expiry' },
  ],
};

export const decisionModel = {
  schema: 'rice-flow.decision-model/1',
  modelId: 'recovery.eligibility',
  revision: 2,
  baseRevision: null,
  profile,
  evaluator: { id: '@moabualruz/rice-flow-decision-engine', kind: 'bounded-table', version: '1.0.0' },
  context: { clock: 'recorded-decision-instant', zone: 'America/Toronto' },
  inputs: [
    { name: 'declaredValue', type: 'money-exact-decimal', factPath: 'package.declaredValue', required: true, nullable: false, unknown: 'hold' },
    { name: 'insuredValue', type: 'money-exact-decimal', factPath: 'package.insuredValue', required: false, nullable: true },
    { name: 'serviceDate', type: 'local-date', factPath: 'trip.serviceDate', required: true, nullable: false, unknown: 'hold' },
    { name: 'riskBand', type: 'enum', values: ['low', 'medium', 'high'], factPath: 'package.riskBand', required: true, nullable: false, unknown: 'hold' },
    { name: 'handoverAt', type: 'instant', factPath: 'trip.handoverAt', required: true, nullable: false, unknown: 'hold' },
    { name: 'reviewTier', type: 'enum', values: ['standard', 'senior'], factPath: 'policy.reviewTier', required: true, nullable: false, unknown: 'deny' },
  ],
  decisions: [
    {
      id: 'reroute-allowed',
      name: 'Reroute allowed',
      hitPolicy: 'UNIQUE',
      inputs: ['declaredValue', 'insuredValue'],
      outputs: [{ id: 'permit', type: 'boolean' }],
      rules: [
        { id: 'r1', when: [{ input: 'declaredValue', test: { op: 'le', value: cad(125000) } }, { input: 'insuredValue', test: { op: 'is-null' } }], then: [{ output: 'permit', value: { type: 'boolean', value: true } }] },
        { id: 'r2', when: [{ input: 'declaredValue', test: { op: 'gt', value: cad(125000) } }], then: [{ output: 'permit', value: { type: 'boolean', value: false } }] },
      ],
      noMatch: { kind: 'hold' },
      requires: [],
    },
    {
      id: 'service-window',
      name: 'Service date window',
      hitPolicy: 'FIRST',
      inputs: ['serviceDate'],
      outputs: [{ id: 'in-window', type: 'boolean' }],
      rules: [
        { id: 'w1', when: [{ input: 'serviceDate', test: { op: 'between', min: { type: 'local-date', value: '2026-10-31' }, max: { type: 'local-date', value: '2026-11-02' }, inclusive: true } }], then: [{ output: 'in-window', value: { type: 'boolean', value: true } }] },
      ],
      noMatch: { kind: 'default', then: [{ output: 'in-window', value: { type: 'boolean', value: false } }] },
      requires: ['reroute-allowed'],
    },
    {
      // Every PR17 decision-model form: a column bound to a required decision's output (DRG data flow), closed enum
      // sets, an instant cutoff written with an offset and in UTC (same instant), a local-date range and an output
      // that passes a declared fact through.
      id: 'recovery-route',
      name: 'Recovery route',
      hitPolicy: 'UNIQUE',
      inputs: [{ name: 'rerouteAllowed', decision: 'reroute-allowed', output: 'permit' }, 'riskBand', 'handoverAt', 'serviceDate'],
      outputs: [
        { id: 'outcome', type: 'enum', values: ['permit', 'hold', 'deny'] },
        { id: 'review', type: 'enum', values: ['standard', 'senior', 'none'] },
        { id: 'cutoff', type: 'instant' },
      ],
      rules: [
        {
          id: 'before-cutoff',
          when: [
            { input: 'rerouteAllowed', test: { op: 'eq', value: { type: 'boolean', value: true } } },
            { input: 'riskBand', test: { op: 'in', values: [{ type: 'enum', value: 'low' }, { type: 'enum', value: 'medium' }] } },
            { input: 'handoverAt', test: { op: 'lt', value: { type: 'instant', value: '2026-11-01T17:00:00-05:00' } } },
            { input: 'serviceDate', test: { op: 'between', min: { type: 'local-date', value: '2026-10-01' }, max: { type: 'local-date', value: '2026-12-31' }, inclusive: true } },
          ],
          then: [
            { output: 'outcome', value: { type: 'enum', value: 'permit' } },
            { output: 'review', value: { type: 'fact', input: 'reviewTier' } },
            { output: 'cutoff', value: { type: 'instant', value: '2026-11-01T22:00:00Z' } },
          ],
        },
        {
          id: 'after-cutoff',
          when: [
            { input: 'rerouteAllowed', test: { op: 'any' } },
            { input: 'riskBand', test: { op: 'any' } },
            { input: 'handoverAt', test: { op: 'ge', value: { type: 'instant', value: '2026-11-01T22:00:00Z' } } },
            { input: 'serviceDate', test: { op: 'any' } },
          ],
          then: [
            { output: 'outcome', value: { type: 'enum', value: 'hold' } },
            { output: 'review', value: { type: 'enum', value: 'senior' } },
            { output: 'cutoff', value: { type: 'null' } },
          ],
        },
      ],
      noMatch: { kind: 'hold' },
      requires: ['reroute-allowed'],
    },
  ],
};


export const clone = (value) => structuredClone(value);
