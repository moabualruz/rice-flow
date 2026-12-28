// The DMN reader of the deployment service refuses what an evaluation could never answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDmnReader } from '../src/compiler.ts';

const read = (cell, requirement = '') =>
  createDmnReader().read({
    name: 'grade.dmn',
    content: `<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="defs" name="Grades" namespace="https://example.invalid/dmn">
  <inputData id="score" name="score"><variable name="score" typeRef="number"/></inputData>
  <decision id="grade" name="Grade"><variable name="Grade"/><informationRequirement><requiredInput href="#score"/></informationRequirement>${requirement}
    <decisionTable><input><inputExpression typeRef="number"><text>score</text></inputExpression></input><output/>
      <rule id="r1"><inputEntry><text>${cell}</text></inputEntry><outputEntry><text>"A"</text></outputEntry></rule></decisionTable></decision></definitions>`,
  });

test('a readable model gives its decisions', async () => {
  const { drg, diagnostics } = await read('&gt;= 90');
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(drg.decisions, [{ decisionDefinitionId: 'grade', name: 'Grade' }]);
});

test('a typing error in a cell and a missing requirement refuse the deployment', async () => {
  const typo = await read('&gt;= ');
  assert.equal(typo.drg, undefined);
  assert.deepEqual(
    typo.diagnostics.map((d) => [d.resource, d.code, d.element]),
    [['grade.dmn', 'deploy.dmn-invalid', 'grade']],
  );
  assert.match(typo.diagnostics[0].message, /^decision Grade: decision table: rule r1, input 1: feel\./);
  const missing = await read('-', '<informationRequirement><requiredInput href="#gone"/></informationRequirement>');
  assert.match(missing.diagnostics[0].message, /unresolved reference #gone/);
});
