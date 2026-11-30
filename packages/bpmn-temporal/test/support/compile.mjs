// Compile BPMN XML to the IR the way the deployment service will (U06 parser, U05 compiler), with the feelin parser
// standing in for rice-flow-feel's compiler. Test code only.
import { compileBpmn } from '@moabualruz/rice-flow-bpmn';
import { parseBpmn } from '@moabualruz/rice-flow-interchange';
import { standInFeel } from '../../../bpmn/test/support/feelin-compiler.mjs';
// The corpus binding convention (plain service and business rule tasks are jobs typed by element id, plain user tasks are
// user tasks), shared with the reducer subject until the compiler applies it.
import { withDefaultBindings } from '../../../bpmn-corpus/tools/reducer-subject.mjs';

const NS = 'xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const FEEL = 'expressionLanguage="https://www.omg.org/spec/DMN/20191111/FEEL/"';

/** Wrap process bodies in a definitions element. */
export const definitions = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<definitions ${NS} id="defs" targetNamespace="urn:rice-flow:test" ${FEEL}>\n${body}\n</definitions>`;

/** Every executable process of a BPMN document, compiled; refuses diagnostics. */
export async function compile(xml) {
  const parsed = await parseBpmn(typeof xml === 'string' ? xml : new Uint8Array(xml));
  if (parsed.warnings.length > 0) throw new Error(`BPMN warnings: ${JSON.stringify(parsed.warnings)}`);
  const results = compileBpmn(parsed.definitions, { feel: standInFeel, resourceSha256: parsed.resourceSha256 });
  const problems = results.flatMap((r) => r.diagnostics.filter((d) => d.severity !== 'warning'));
  if (problems.length > 0) throw new Error(`BPMN diagnostics: ${JSON.stringify(problems)}`);
  return results.map((r) => withDefaultBindings(r.ir));
}

/** A single process document from its body. */
export async function compileProcess(processXml, extra = '') {
  const [ir] = await compile(definitions(`${extra}${processXml}`));
  return ir;
}
