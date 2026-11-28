// ADR 0013 decision rules D1 and D2 (PR17): the outcome disposition is authored. A no-match default
// never assigns permit, and the outcome output takes a non-null enum literal, never a fact reference.

import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDecisionModel } from '../dist/index.js';

const enumLit = (value) => ({ type: 'enum', value });
const model = (decisionPatch = {}) => ({
  schema: 'rice-flow.decision-model/1',
  modelId: 'd-rules',
  revision: 1,
  baseRevision: null,
  profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
  evaluator: { id: '@moabualruz/rice-flow-decision-engine', kind: 'bounded-table', version: '1.0.0' },
  context: { clock: 'recorded-decision-instant', zone: 'UTC' },
  inputs: [{ name: 'verdict', type: 'enum', factPath: 'verdict', required: true, nullable: false, unknown: 'hold', values: ['permit', 'deny'] }],
  decisions: [
    {
      id: 'd',
      name: 'D',
      hitPolicy: 'UNIQUE',
      inputs: ['verdict'],
      outputs: [{ id: 'outcome', type: 'enum', values: ['permit', 'deny', 'hold'] }],
      rules: [{ id: 'r', when: [{ input: 'verdict', test: { op: 'eq', value: enumLit('deny') } }], then: [{ output: 'outcome', value: enumLit('deny') }] }],
      noMatch: { kind: 'hold' },
      requires: [],
      ...decisionPatch,
    },
  ],
});
const codes = (value) => {
  const r = validateDecisionModel(value);
  return r.status === 'valid' ? [] : r.diagnostics.map((d) => d.code);
};

test('baseline model is valid', () => assert.deepEqual(codes(model()), []));

test('D1: a no-match default cannot assign outcome permit', () => {
  assert.deepEqual(codes(model({ noMatch: { kind: 'default', then: [{ output: 'outcome', value: enumLit('permit') }] } })), ['outcome.default-permit']);
  assert.deepEqual(codes(model({ noMatch: { kind: 'default', then: [{ output: 'outcome', value: enumLit('hold') }] } })), []);
});

test('D2: the outcome output takes an authored literal, never a fact reference or null', () => {
  const rule = (value) => [{ id: 'r', when: [{ input: 'verdict', test: { op: 'any' } }], then: [{ output: 'outcome', value }] }];
  assert.deepEqual(codes(model({ rules: rule({ type: 'fact', input: 'verdict' }) })), ['outcome.not-literal']);
  assert.deepEqual(codes(model({ rules: rule({ type: 'null' }) })), ['outcome.not-literal']);
  assert.deepEqual(codes(model({ noMatch: { kind: 'default', then: [{ output: 'outcome', value: { type: 'fact', input: 'verdict' } }] } })), ['outcome.not-literal']);
});
