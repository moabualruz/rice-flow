// Child process for the boundary test: one huge single allocation inside a resource-limited worker.
// worker_threads resourceLimits cannot always contain it: V8 may abort the whole process.
import { EvaluatorPool } from '../../dist/index.js';

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="h" name="h" namespace="https://rice-flow.invalid/h">
<inputData id="i_x" name="x"><variable name="x" typeRef="string"/></inputData>
<decision id="d" name="D"><variable name="D"/><informationRequirement><requiredInput href="#i_x"/></informationRequirement>
<decisionTable id="t" hitPolicy="UNIQUE"><input id="c"><inputExpression typeRef="string"><text>x</text></inputExpression></input><output id="o" name="o" typeRef="string"/>
<rule id="r"><inputEntry><text>-</text></inputEntry><outputEntry><text>count(for i in 1..50000000 return i)</text></outputEntry></rule></decisionTable></decision></definitions>`;
// No effective deadline: the allocation reaches the heap limit long before it, so the outcome is memory only.
const pool = await EvaluatorPool.start({ engine: 'floken-raw', purpose: 'evidence', size: 1, deadlineMs: 240000 });
const result = await pool.raw(xml, 'D', { facts: { x: 'a' } }, 240000);
process.stdout.write(`${JSON.stringify({ survived: true, result })}\n`);
await pool.close();
