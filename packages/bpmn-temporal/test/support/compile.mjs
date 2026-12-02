// Compile BPMN XML to the IR the way the deployment service will (U06 parser, U05 compiler, the shared language wiring). Test code only.
import { compileBpmn } from '@moabualruz/rice-flow-bpmn';
import { parseBpmn } from '@moabualruz/rice-flow-interchange';
import { compileCamunda, compileIngest, ingestCamunda7, ingestCamunda8 } from '../../../camunda/dist/index.js';
import { bpmnCompilerLanguages } from '../../dist/index.js';

const languages = bpmnCompilerLanguages();
const NS = 'xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const FEEL = 'expressionLanguage="https://www.omg.org/spec/DMN/20191111/FEEL/"';

/** Wrap process bodies in a definitions element. */
export const definitions = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<definitions ${NS} id="defs" targetNamespace="urn:rice-flow:test" ${FEEL}>\n${body}\n</definitions>`;

/** Every executable process of a BPMN document, compiled; refuses diagnostics. */
export async function compile(xml, format = 'bpmn') {
  if (format === 'camunda7' || format === 'camunda8') {
    const source = typeof xml === 'string' ? xml : Buffer.from(xml).toString('utf8');
    const ingest = format === 'camunda7' ? await ingestCamunda7(source, { feel: languages.feel }) : await ingestCamunda8(source, { feel: languages.feel });
    const converted = await compileIngest(source, ingest, languages.feel, compileCamunda);
    const problems = converted.diagnostics.filter((d) => d.severity === 'error');
    if (problems.length > 0) throw new Error(`BPMN diagnostics: ${JSON.stringify(problems)}`);
    return converted.irs;
  }
  const parsed = await parseBpmn(typeof xml === 'string' ? xml : new Uint8Array(xml));
  if (parsed.warnings.length > 0) throw new Error(`BPMN warnings: ${JSON.stringify(parsed.warnings)}`);
  const results = compileBpmn(parsed.definitions, { ...languages, resourceSha256: parsed.resourceSha256 });
  const problems = results.flatMap((r) => r.diagnostics.filter((d) => d.severity !== 'warning'));
  if (problems.length > 0) throw new Error(`BPMN diagnostics: ${JSON.stringify(problems)}`);
  // The compiler applies the plan C5 default bindings to plain tasks (#31), as the reducer baseline sees them.
  return results.map((r) => r.ir);
}

/** A single process document from its body. */
export async function compileProcess(processXml, extra = '') {
  const [ir] = await compile(definitions(`${extra}${processXml}`));
  return ir;
}
