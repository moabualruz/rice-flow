// The default resource readers of the deployment service. BPMN: plain BPMN goes straight to the rice-flow-bpmn compiler;
// Camunda 8 models are ingested and compiled with the fragment overlay (rice-flow-camunda). DMN: the decision
// requirements graph's ids and names come from the rice-flow-interchange reader, and rice-flow-dmn must be able to read every
// expression. Only error diagnostics fail a deploy.
import { type BpmnIr, type CompileOptions, compileBpmn, type FeelCompiler, type ModdleNode } from '@moabualruz/rice-flow-bpmn';
import { compileCamunda, compileIngest, detectDialect, ingestCamunda7, ingestCamunda8, parseBpmn, resourceSha256 } from '@moabualruz/rice-flow-camunda';
import { createDmnEvaluator, unreadable } from '@moabualruz/rice-flow-dmn';
import type { FeelEvaluator } from '@moabualruz/rice-flow-feel';
import { parseDmn } from '@moabualruz/rice-flow-interchange';
import type { BpmnResourceCompiler, CompiledProcess, Diagnostic, DmnResourceReader } from './deployment.js';
import { startFormOf } from './forms.js';

function compiledProcess(ir: BpmnIr): CompiledProcess {
  const elementNames: Record<string, string> = {};
  for (const element of ir.elements) if (element.name) elementNames[element.id] = element.name;
  return { bpmnProcessId: ir.bpmnProcessId, ir, name: ir.name ?? null, versionTag: ir.versionTag ?? null, elementNames, hasStartForm: startFormOf(ir) !== undefined };
}

/** `languages`: the XPath and JUEL compilers (`bpmnCompilerLanguages()` from rice-flow-bpmn-temporal gives all three). */
export function createBpmnCompiler(options: { readonly feel: FeelCompiler; readonly languages?: CompileOptions['languages'] }): BpmnResourceCompiler {
  return {
    async compile(resource) {
      const diagnostics: Diagnostic[] = [];
      const err = (code: string, message: string, element?: string) =>
        diagnostics.push(element === undefined ? { resource: resource.name, code, message } : { resource: resource.name, code, message, element });
      const dialect = detectDialect(resource.content);
      try {
        if (dialect === 'camunda7') {
          const ingest = await ingestCamunda7(resource.content, { feel: options.feel });
          const converted = await compileIngest(resource.content, ingest, options.feel, compileCamunda);
          for (const d of converted.diagnostics) if (d.severity === 'error') err(d.code, d.message, d.element);
          return { processes: diagnostics.length > 0 ? [] : converted.irs.map(compiledProcess), diagnostics };
        }
        if (dialect === 'camunda8') {
          const ingest = await ingestCamunda8(resource.content, { feel: options.feel });
          const converted = await compileIngest(resource.content, ingest, options.feel, compileCamunda);
          for (const d of converted.diagnostics) if (d.severity === 'error') err(d.code, d.message, d.element);
          return { processes: diagnostics.length > 0 ? [] : converted.irs.map(compiledProcess), diagnostics };
        }
        const parsed = await parseBpmn(resource.content, 'bpmn');
        for (const warning of parsed.warnings) err('deploy.xml-invalid', warning);
        if (diagnostics.length > 0) return { processes: [], diagnostics };
        const results = compileBpmn(parsed.definitions as unknown as ModdleNode, {
          feel: options.feel,
          ...(options.languages ? { languages: options.languages } : {}),
          resourceSha256: resourceSha256(resource.content),
          format: 'bpmn',
        });
        const processes: CompiledProcess[] = [];
        for (const result of results) {
          if (result.isExecutable === false) continue;
          for (const d of result.diagnostics) if (d.severity === 'error') err(d.code, d.message, d.element);
          if (result.ir) processes.push(compiledProcess(result.ir));
        }
        return { processes: diagnostics.length > 0 ? [] : processes, diagnostics };
      } catch (error) {
        err('deploy.xml-invalid', (error as Error).message);
        return { processes: [], diagnostics };
      }
    },
  };
}

export function createDmnReader(feel?: FeelEvaluator): DmnResourceReader {
  const dmn = createDmnEvaluator(feel);
  return {
    async read(resource) {
      try {
        const defs = (await parseDmn(resource.content)).definitions;
        const decisions = defs.drgElements
          .filter((e) => e.kind === 'decision')
          .map((e) => ({ decisionDefinitionId: e.id ?? '', name: e.name || e.id || '' }))
          .filter((d) => d.decisionDefinitionId !== '');
        if (!defs.id) return { diagnostics: [{ resource: resource.name, code: 'deploy.dmn-invalid', message: 'the DMN definitions need an id' }] };
        if (decisions.length === 0) return { diagnostics: [{ resource: resource.name, code: 'deploy.dmn-no-decision', message: 'the DMN resource has no decision' }] };
        const compiled = dmn.compile(defs, []);
        const problems = compiled.kind === 'diagnostics' ? compiled.diagnostics : unreadable(compiled);
        if (problems.length > 0) {
          return {
            diagnostics: problems.map(({ message, element }) => ({ resource: resource.name, code: 'deploy.dmn-invalid', message, ...(element === undefined ? {} : { element }) })),
          };
        }
        return { drg: { decisionRequirementsId: defs.id, decisionRequirementsName: defs.name || defs.id, decisions }, diagnostics: [] };
      } catch (error) {
        return { diagnostics: [{ resource: resource.name, code: 'deploy.dmn-invalid', message: (error as Error).message }] };
      }
    },
  };
}
