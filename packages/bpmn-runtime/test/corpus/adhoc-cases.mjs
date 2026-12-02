// Owned execution cases for ad hoc subprocesses (BPMN 2.0.2 13.3.5 and the Camunda 8 ad-hoc sub-process), tag `adhoc`,
// in the contract C5 format with inline IR.
import { adHocSubProcess, chain, end, flow, inside, process, serviceTask, start, task } from '../support/ir.mjs';
import { andThen, cmd, el } from './runner.mjs';

const OWNED = { origin: 'rice-flow owned', license: 'Apache-2.0' };
const adhoc = (c) => ({ tags: ['adhoc'], bpmn: '', source: OWNED, ...c });
const AH = '{{instance:ah}}';

export const adHocCases = [
  adhoc({
    id: 'adhoc-active-elements',
    clause: '13.3.5 (Camunda 8) the active elements start on entry; without a completion condition the subprocess completes when they have',
    ir: process({
      elements: [start('s'), adHocSubProcess('ah', { activeElements: '["a", "b"]' }), ...inside('ah', serviceTask('a'), serviceTask('b'), serviceTask('unused')), end('e')],
      flows: chain('s', 'ah', 'e'),
    }),
    inputs: [
      { type: 'start', variables: {} },
      { type: 'jobCompleted', jobKey: '{{job:b}}', payload: {} },
      { type: 'jobCompleted', jobKey: '{{job:a}}', payload: {} },
    ],
    expected: [
      ...andThen('p', 's'),
      el('ah', 'activated'),
      el('a', 'activated'),
      cmd('scheduleJob', { job: { elementId: 'a' } }),
      el('b', 'activated'),
      cmd('scheduleJob', { job: { elementId: 'b' } }),
      el('b', 'completed'),
      el('a', 'completed'),
      el('ah', 'completed'),
      el('e', 'activated'),
      el('e', 'completed'),
      el('p', 'completed'),
    ],
  }),
  adhoc({
    id: 'adhoc-selection-until-condition',
    clause: '13.3.5 selected activities run (inner flows still order them, an activity may repeat); the completion condition is checked after each inner completion',
    ir: process({
      elements: [start('s'), adHocSubProcess('ah', { completionCondition: 'done = true' }), ...inside('ah', serviceTask('a'), task('x'), serviceTask('b')), end('e')],
      flows: [...chain('s', 'ah', 'e'), flow('a', 'x')],
    }),
    inputs: [
      { type: 'start', variables: { done: false } },
      { type: 'activateElements', elementInstanceKey: AH, elements: ['a', 'a'] },
      { type: 'jobCompleted', jobKey: '{{job:a}}', payload: {} },
      { type: 'jobCompleted', jobKey: '{{job:a}}', payload: {} },
      { type: 'activateElements', elementInstanceKey: AH, elements: ['b'] },
      { type: 'jobCompleted', jobKey: '{{job:b}}', payload: { variables: { done: true } } },
    ],
    expected: [
      ...andThen('p', 's'),
      el('ah', 'activated'),
      el('a', 'activated', 1),
      el('a', 'activated', 2),
      el('a', 'completed', 2),
      el('x', 'activated', 1),
      el('x', 'completed', 1),
      el('a', 'completed', 1),
      el('x', 'activated', 2),
      el('x', 'completed', 2),
      el('b', 'activated'),
      el('b', 'completed'),
      el('ah', 'completed'),
      el('e', 'activated'),
      el('e', 'completed'),
      el('p', 'completed'),
    ],
  }),
  adhoc({
    id: 'adhoc-cancel-remaining',
    clause: '13.3.5 with cancelRemainingInstances the running activities are cancelled once the completion condition holds',
    ir: process({
      elements: [
        start('s'),
        adHocSubProcess('ah', { activeElements: '["a", "b"]', completionCondition: 'done = true', cancelRemainingInstances: true }),
        ...inside('ah', serviceTask('a'), serviceTask('b')),
        end('e'),
      ],
      flows: chain('s', 'ah', 'e'),
    }),
    inputs: [
      { type: 'start', variables: { done: false } },
      { type: 'jobCompleted', jobKey: '{{job:a}}', payload: { variables: { done: true } } },
    ],
    expected: [
      ...andThen('p', 's'),
      el('ah', 'activated'),
      el('a', 'activated'),
      el('b', 'activated'),
      el('a', 'completed'),
      el('b', 'terminated'),
      cmd('cancelJob', {}),
      el('ah', 'completed'),
      el('e', 'activated'),
      el('e', 'completed'),
      el('p', 'completed'),
    ],
  }),
  adhoc({
    id: 'adhoc-wait-for-remaining',
    clause: '13.3.5 without cancelRemainingInstances the subprocess completes after the condition holds and the running activities end',
    ir: process({
      elements: [
        start('s'),
        adHocSubProcess('ah', { activeElements: '["a", "b"]', completionCondition: 'done = true' }),
        ...inside('ah', serviceTask('a'), serviceTask('b')),
        end('e'),
      ],
      flows: chain('s', 'ah', 'e'),
    }),
    inputs: [
      { type: 'start', variables: { done: false } },
      { type: 'jobCompleted', jobKey: '{{job:a}}', payload: { variables: { done: true } } },
      { type: 'jobCompleted', jobKey: '{{job:b}}', payload: {} },
    ],
    expected: [
      ...andThen('p', 's'),
      el('ah', 'activated'),
      el('a', 'activated'),
      el('b', 'activated'),
      el('a', 'completed'),
      el('b', 'completed'),
      el('ah', 'completed'),
      el('e', 'activated'),
      el('e', 'completed'),
      el('p', 'completed'),
    ],
  }),
];
