// Camunda 8 deployment bundles: resource kinds, form ids, unique ids and deployment bindings resolved inside the bundle.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dmnDecisionIds, readCamunda8Bundle, resourceKind } from '../dist/index.js';
import { feel } from './feel-compiler.mjs';

const owned = readFileSync(new URL('./fixtures/owned/camunda8-all-extensions.bpmn', import.meta.url), 'utf8');
const process = (id, body) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d" targetNamespace="urn:t">
<bpmn:process id="${id}" isExecutable="true">${body}</bpmn:process></bpmn:definitions>`;
const dmn = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="defs" name="r" namespace="urn:t"><decision id="risk" name="Risk" /></definitions>`;
const form = (id) => JSON.stringify({ id, type: 'default', schemaVersion: 16, components: [] });

test('resource kinds follow the file name', () => {
  assert.deepEqual(['a.bpmn', 'b.BPMN20.XML', 'c.dmn', 'd.form', 'e.png'].map(resourceKind), ['bpmn', 'bpmn', 'dmn', 'form', 'other']);
  assert.deepEqual(dmnDecisionIds(dmn), ['risk']);
});

test('a bundle with its decision and form resolves every deployment binding', async () => {
  const bundle = await readCamunda8Bundle(
    [
      { name: 'all.bpmn', content: owned },
      { name: 'risk.dmn', content: new TextEncoder().encode(dmn) },
      { name: 'approval.form', content: form('approval-form') },
      { name: 'logo.png', content: new Uint8Array([137, 80, 78, 71]) },
    ],
    { feel },
  );
  assert.deepEqual(
    bundle.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  assert.deepEqual(bundle.processes[0].processIds, ['all-extensions']);
  assert.deepEqual(bundle.decisions[0].decisionIds, ['risk']);
  assert.equal(bundle.forms[0].formId, 'approval-form');
  assert.equal(bundle.other[0].name, 'logo.png');
});

test('a deployment binding outside the bundle, duplicate ids and bad forms are errors', async () => {
  const bundle = await readCamunda8Bundle(
    [
      { name: 'all.bpmn', content: owned },
      { name: 'again.bpmn', content: process('all-extensions', '') },
      {
        name: 'call.bpmn',
        content: process(
          'caller',
          '<bpmn:callActivity id="c"><bpmn:extensionElements><zeebe:calledElement processId="missing" bindingType="deployment" /></bpmn:extensionElements></bpmn:callActivity>',
        ),
      },
      { name: 'a.form', content: form('f') },
      { name: 'b.form', content: form('f') },
      { name: 'c.form', content: '{' },
      { name: 'd.form', content: '{}' },
      { name: 'a.form', content: form('g') },
      { name: 'broken.bpmn', content: '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process' },
    ],
    { feel },
  );
  const codes = bundle.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
  for (const code of [
    'bundle.duplicate-process-id',
    'bundle.duplicate-form-id',
    'bundle.form-invalid',
    'bundle.form-id-missing',
    'bundle.duplicate-resource',
    'bundle.unresolved-deployment-binding',
    'bundle.xml-invalid',
  ]) {
    assert.ok(codes.includes(code), code);
  }
  const unresolved = bundle.diagnostics.filter((d) => d.code === 'bundle.unresolved-deployment-binding').map((d) => d.element);
  assert.deepEqual(unresolved.sort(), ['c', 'decide']);
});

test('an embedded form key must name a declared zeebe:userTaskForm', async () => {
  const bundle = await readCamunda8Bundle(
    [
      {
        name: 'p.bpmn',
        content: process('p', '<bpmn:userTask id="u"><bpmn:extensionElements><zeebe:formDefinition formKey="camunda-forms:bpmn:nope" /></bpmn:extensionElements></bpmn:userTask>'),
      },
    ],
    { feel },
  );
  assert.ok(bundle.diagnostics.some((d) => d.code === 'bundle.embedded-form-missing' && d.element === 'u'));
});
