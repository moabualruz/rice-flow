// Observes one MIWG reference model end to end: read, write, semantic diff of the original against the export, a second
// read and write (idempotence), and compilation of every process to the BPMN IR. The G2 test compares the observation
// with manifest.json; update-manifest.mjs rewrites the manifest from it (keeping the recorded reasons).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileBpmn, compileCodeClass } from '@moabualruz/rice-flow-bpmn';
import { juelCompiler } from '@moabualruz/rice-flow-juel';
import { xpathCompiler } from '@moabualruz/rice-flow-xpath';
// The stand-in FEEL compiler of the bpmn package's tests (a feelin parser wrapper) until rice-flow-feel ships one.
import { standInFeel } from '../../../bpmn/test/support/feelin-compiler.mjs';
import { decodeXml, parseBpmn, writeBpmn } from '../../src/bpmn/index.ts';
import { CORPUS_DIR } from './vendor-corpus.mjs';
import { xmlDiff } from './xml-semantic.mjs';

// Every expression language (ADR 0001 ruling 2026-12-01): XPath from rice-flow-xpath, JUEL from rice-flow-juel.
const languages = { xpath: xpathCompiler, juel: juelCompiler };
const diagnostic = (entry) => (entry.element === undefined ? entry.message : `${entry.message}@${entry.element}`);

export async function observe(file, root = CORPUS_DIR) {
  const bytes = readFileSync(join(root, file));
  const first = await parseBpmn(bytes);
  const exported = await writeBpmn(first.definitions);
  const second = await parseBpmn(exported);
  const reexported = await writeBpmn(second.definitions);
  const results = compileBpmn(first.definitions, { feel: standInFeel, languages, resourceSha256: first.resourceSha256 });
  // A separate parse of the same bytes must compile to the same IR hashes.
  const fresh = await parseBpmn(bytes);
  const again = compileBpmn(fresh.definitions, { feel: standInFeel, languages, resourceSha256: fresh.resourceSha256 });
  const hashStable = results.every((result, index) => result.ir?.sha256 === again[index]?.ir?.sha256);
  return {
    encoding: first.encoding,
    readerWarnings: first.warnings.map(diagnostic),
    losses: xmlDiff(decodeXml(bytes).text, exported),
    idempotent: reexported === exported,
    hashStable,
    secondReadWarnings: second.warnings.map(diagnostic),
    processes: Object.fromEntries(
      results.map((result) => [
        result.bpmnProcessId,
        {
          isExecutable: result.isExecutable ?? null,
          compile: result.ir
            ? 'ir'
            : result.diagnostics
                .filter((entry) => entry.severity === 'error')
                .map((entry) => `${entry.code}@${entry.element ?? ''}`)
                .sort(),
          warnings: result.diagnostics
            .filter((entry) => entry.severity === 'warning')
            .map((entry) => `${entry.code}@${entry.element ?? ''}`)
            .sort(),
          classes: [...new Set(result.diagnostics.map((entry) => compileCodeClass(entry.code) ?? 'unknown'))].sort(),
        },
      ]),
    ),
  };
}
