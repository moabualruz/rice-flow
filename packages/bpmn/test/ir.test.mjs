import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv';
import { BPMN_IR_SCHEMA, computeIrHash, IR_VALIDATION_CODES, sealIr, validateIr } from '../src/index.ts';
import { feel, sampleIr } from './fixtures/sample-ir.ts';

const codes = (ir) => [...new Set(validateIr(ir).map((d) => d.code))].sort();
const clone = (value) => structuredClone(value);

test('the sample IR seals and validates with no diagnostics', () => {
  const ir = sealIr(sampleIr);
  assert.equal(ir.schema, BPMN_IR_SCHEMA);
  assert.match(ir.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(validateIr(ir), []);
});

test('the hash is stable across runs, key order and resealing', () => {
  const first = sealIr(sampleIr);
  const second = sealIr(clone(sampleIr));
  const reordered = Object.fromEntries(Object.entries(clone(sampleIr)).reverse());
  assert.equal(first.sha256, second.sha256);
  assert.equal(computeIrHash(reordered), first.sha256);
  assert.equal(sealIr(first).sha256, first.sha256);
  // Pinned: a change here changes stored definition hashes; record it as an identity change.
  assert.equal(first.sha256, computeIrHash(JSON.parse(JSON.stringify(first))));
  assert.equal(first.sha256, 'a2a50ba86a86129763cf9b76b56728a5ed62d8b1b5ceb5dd7b5d0d0125fc2cab');
});

test('the committed JSON Schema accepts the sample under a fresh ajv (generated validator agrees with the source)', () => {
  const schema = JSON.parse(readFileSync(new URL('../schema/bpmn-ir.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv({ strict: true, allErrors: true }).compile(schema);
  assert.equal(validate(sealIr(sampleIr)), true, JSON.stringify(validate.errors));
});

test('schema violations report ir.schema', () => {
  const ir = { ...sealIr(sampleIr), extra: true };
  assert.deepEqual(codes(ir), [IR_VALIDATION_CODES.schema]);
  const badKind = clone(sealIr(sampleIr));
  badKind.elements[0].kind = 'lane';
  assert.deepEqual(codes(badKind), [IR_VALIDATION_CODES.schema]);
});

test('unsorted tables report ir.order', () => {
  const ir = clone(sampleIr);
  ir.flows.reverse();
  assert.deepEqual(codes(sealIr(ir)), [IR_VALIDATION_CODES.order]);
});

test('dangling references report ir.reference', () => {
  const ir = clone(sampleIr);
  ir.flows = ir.flows.map((flow) => (flow.id === 'f_svc_gw' ? { ...flow, target: 'missing' } : flow));
  ir.messages = [];
  assert.ok(codes(sealIr(ir)).includes(IR_VALIDATION_CODES.reference));
});

test('scope inconsistencies report ir.scope', () => {
  const ir = clone(sampleIr);
  ir.scopes = ir.scopes.map((scope) => (scope.id === 'sub' ? { ...scope, elements: ['sub_end'] } : scope));
  assert.ok(codes(sealIr(ir)).includes(IR_VALIDATION_CODES.scope));
  const crossing = clone(sampleIr);
  crossing.flows = crossing.flows.map((flow) => (flow.id === 'f_sub' ? { ...flow, target: 'end' } : flow));
  assert.ok(codes(sealIr(crossing)).includes(IR_VALIDATION_CODES.scope));
});

test('duplicate ids across shared tables report ir.duplicate-id', () => {
  const ir = clone(sampleIr);
  ir.signals = [{ id: 'svc', name: 'halt' }];
  ir.elements = ir.elements.map((element) => (element.kind === 'intermediateCatch' && element.id === 'multi' ? { ...element, event: { type: 'none' } } : element));
  assert.ok(codes(sealIr(ir)).includes(IR_VALIDATION_CODES.duplicateId));
});

test('a stale sha256 reports ir.hash', () => {
  const ir = { ...sealIr(sampleIr), sha256: 'f'.repeat(64) };
  assert.deepEqual(codes(ir), [IR_VALIDATION_CODES.hash]);
});

test('non-JSON FEEL ASTs are refused (the hash needs plain JSON)', () => {
  const program = { ...feel('x'), ast: new Map() };
  const ir = clone(sampleIr);
  ir.flows = ir.flows.map((flow) => (flow.condition ? { ...flow, condition: program } : flow));
  assert.throws(() => sealIr(ir), /plain JSON/);
  assert.deepEqual(codes({ ...ir, sha256: '0'.repeat(64) }), [IR_VALIDATION_CODES.json]);
});
