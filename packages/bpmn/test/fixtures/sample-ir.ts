// A hand-built IR touching every element kind, binding, loop and event definition. Typechecked against the IR types
// (tsconfig.test.json) and validated against the schema at test time, so types and schema cannot drift apart silently.
import type { EvaluatorIdentity, FeelProgram, IrSingleEventDefinition, UnsealedBpmnIr } from '../../src/index.js';

export const evaluator: EvaluatorIdentity = { id: 'test-feel', version: '0.0.0', implementationDigest: '0'.repeat(64) };
export const feel = (source: string): FeelProgram => ({ kind: 'expression', ast: { kind: 'test', source }, source, evaluator });
const none = { inputs: [], outputs: [] };

const allEvents: IrSingleEventDefinition[] = [
  { type: 'message', message: 'msg' },
  { type: 'signal', signal: 'sig' },
  { type: 'timer', timer: { kind: 'cycle', value: 'R3/PT1M' } },
];

export const sampleIr: UnsealedBpmnIr = {
  schema: 'rice-flow.bpmn-ir/1',
  bpmnProcessId: 'proc',
  name: 'Sample',
  feel: evaluator,
  elements: [
    { kind: 'boundaryEvent', id: 'b_err', scope: 'proc', event: { type: 'error', error: 'err' }, interrupting: true, attachedTo: 'call' },
    {
      kind: 'boundaryEvent',
      id: 'b_timer',
      scope: 'proc',
      event: { type: 'timer', timer: { kind: 'duration', value: feel('duration("PT5M")') } },
      interrupting: false,
      attachedTo: 'svc',
    },
    {
      kind: 'callActivity',
      id: 'call',
      scope: 'proc',
      called: 'child',
      binding: { mode: 'versionTag', versionTag: 'v2' },
      propagate: { inputs: [{ target: 'x', source: feel('x') }, { target: 'cleared' }], outputs: [], propagateAll: { toChild: false, toParent: true } },
    },
    { kind: 'endEvent', id: 'end', scope: 'proc', event: { type: 'terminate' } },
    { kind: 'endEvent', id: 'es_end', scope: 'esub', event: { type: 'escalation', escalation: 'esc' } },
    { kind: 'startEvent', id: 'es_start', scope: 'esub', event: { type: 'error' }, interrupting: true },
    { kind: 'subProcess', id: 'esub', scope: 'proc', inner: 'esub', triggeredByEvent: true, transaction: false },
    { kind: 'gateway', id: 'gw', scope: 'proc', gatewayType: 'exclusive', default: 'f_default' },
    { kind: 'intermediateCatch', id: 'link_in', scope: 'proc', event: { type: 'link', name: 'L' } },
    { kind: 'intermediateThrow', id: 'link_out', scope: 'proc', event: { type: 'link', name: 'L', target: 'link_in' } },
    { kind: 'intermediateCatch', id: 'multi', scope: 'proc', event: { type: 'multiple', parallel: false, definitions: allEvents } },
    {
      kind: 'task',
      id: 'rule',
      scope: 'proc',
      taskType: 'businessRule',
      binding: { kind: 'decision', decisionId: 'd1', binding: { mode: 'deployment' }, resultVariable: 'r' },
      io: none,
    },
    { kind: 'task', id: 'script', scope: 'proc', taskType: 'script', binding: { kind: 'feelScript', expression: feel('a + 1'), resultVariable: 'a' }, io: none },
    { kind: 'startEvent', id: 'start', scope: 'proc', event: { type: 'none' } },
    {
      kind: 'subProcess',
      id: 'sub',
      scope: 'proc',
      inner: 'sub',
      triggeredByEvent: false,
      transaction: true,
      loop: { kind: 'standard', testBefore: false, condition: feel('n > 3') },
    },
    { kind: 'endEvent', id: 'sub_end', scope: 'sub', event: { type: 'none' } },
    { kind: 'startEvent', id: 'sub_start', scope: 'sub', event: { type: 'none' } },
    {
      kind: 'task',
      id: 'svc',
      scope: 'proc',
      name: 'Service',
      taskType: 'service',
      binding: { kind: 'job', mode: 'job', type: 'charge', retries: 3, headers: { k: 'v' } },
      io: { inputs: [{ target: 'amount', source: feel('order.total') }], outputs: [{ target: 'receipt', source: feel('result') }] },
      loop: { kind: 'multiInstance', sequential: false, body: 'svc#body', inputCollection: feel('items'), inputElement: 'item', behavior: 'all' },
      compensation: 'undo',
      async: { before: true, after: false },
      listeners: [{ event: 'start', job: { kind: 'job', mode: 'job', type: 'audit', retries: 3, headers: {} } }],
      extensions: { 'zeebe:properties': { tier: 'gold' } },
    },
    {
      kind: 'task',
      id: 'undo',
      scope: 'proc',
      taskType: 'service',
      binding: { kind: 'job', mode: 'native', type: 'refund', retries: feel('maxRetries'), headers: {}, taskQueue: 'q' },
      io: none,
      isForCompensation: true,
    },
    {
      kind: 'task',
      id: 'user',
      scope: 'proc',
      taskType: 'user',
      binding: { kind: 'userTask', assignee: feel('owner'), candidateGroups: 'ops', form: { kind: 'formId', value: 'f1', binding: { mode: 'version', version: 3 } }, headers: {} },
      io: none,
    },
  ],
  flows: [
    { id: 'f_default', scope: 'proc', source: 'gw', target: 'end', isDefault: true },
    { id: 'f_gw_user', scope: 'proc', source: 'gw', target: 'user', isDefault: false, condition: feel('ok') },
    { id: 'f_start_svc', scope: 'proc', source: 'start', target: 'svc', isDefault: false },
    { id: 'f_sub', scope: 'sub', source: 'sub_start', target: 'sub_end', isDefault: false },
    { id: 'f_svc_gw', scope: 'proc', source: 'svc', target: 'gw', isDefault: false },
  ],
  scopes: [
    { id: 'esub', kind: 'eventSubProcess', parent: 'proc', owner: 'esub', elements: ['es_end', 'es_start'], startEvents: ['es_start'] },
    {
      id: 'proc',
      kind: 'process',
      elements: ['b_err', 'b_timer', 'call', 'end', 'esub', 'gw', 'link_in', 'link_out', 'multi', 'rule', 'script', 'start', 'sub', 'svc', 'undo', 'user'],
      startEvents: ['start'],
    },
    { id: 'sub', kind: 'transaction', parent: 'proc', owner: 'sub', elements: ['sub_end', 'sub_start'], startEvents: ['sub_start'] },
    { id: 'svc#body', kind: 'multiInstanceBody', parent: 'proc', owner: 'svc', elements: [], startEvents: [] },
  ],
  messages: [{ id: 'msg', name: 'order-paid', correlationKey: feel('orderId') }],
  signals: [{ id: 'sig', name: 'halt' }],
  errors: [{ id: 'err', code: 'E1', name: 'Failure' }],
  escalations: [{ id: 'esc', code: 'ESC' }],
  dataObjects: [{ id: 'do1', scope: 'proc', variable: 'order', isCollection: false }],
  dataStores: [{ id: 'ds1', name: 'Store', isUnlimited: true }],
  collaboration: {
    id: 'collab',
    participants: [
      { id: 'p1', processRef: 'proc' },
      { id: 'p2', name: 'Customer' },
    ],
    messageFlows: [{ id: 'mf1', source: 'p2', target: 'multi', message: 'msg' }],
  },
  source: { format: 'bpmn', resourceSha256: 'a'.repeat(64) },
};
