import assert from 'node:assert/strict';
import test from 'node:test';
import { detectDialect, parseBpmn, writeBpmn } from '../dist/index.js';

const c8 = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  xmlns:modeler="http://camunda.org/schema/modeler/1.0" id="d" targetNamespace="urn:t" modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="8.10.0">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:taskDefinition type="charge" retries="5" /></bpmn:extensionElements></bpmn:serviceTask>
  </bpmn:process>
</bpmn:definitions>`;

const c7 = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d" targetNamespace="urn:t">
  <bpmn:process id="p" isExecutable="true"><bpmn:serviceTask id="t" camunda:type="external" camunda:topic="charge" /></bpmn:process>
</bpmn:definitions>`;

test('the moddle stack reads zeebe extension elements and detects Camunda 8 from the modeler platform', async () => {
  const { definitions, elementsById, warnings } = await parseBpmn(c8);
  assert.deepEqual(warnings, []);
  assert.equal(detectDialect(c8), 'camunda8');
  const ext = elementsById.t.get('extensionElements').get('values')[0];
  assert.equal(ext.$type, 'zeebe:TaskDefinition');
  assert.equal(ext.get('type'), 'charge');
  assert.match(await writeBpmn(definitions, 'camunda8'), /zeebe:taskDefinition type="charge" retries="5"/);
});

test('the moddle stack reads camunda attributes and detects Camunda 7 from the namespace', async () => {
  const { definitions, elementsById } = await parseBpmn(c7);
  assert.equal(detectDialect(c7), 'camunda7');
  assert.equal(elementsById.t.get('camunda:topic'), 'charge');
});
