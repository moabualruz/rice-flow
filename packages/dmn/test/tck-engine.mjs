// The DMN TCK engine adapter for the shared harness (@moabualruz/rice-flow-dmn-tck, plan unit U02):
//   npm run tck -w @moabualruz/rice-flow-dmn-tck -- run --engine ../dmn/test/tck-engine.mjs --error-flag expected
// Models are parsed with rice-flow-interchange, compiled once per test directory and evaluated per test case.
import { context, DEFAULT_LIMITS, javaLangRegistry, parseDateTime } from '@moabualruz/rice-flow-feel';
import { parseDmn } from '@moabualruz/rice-flow-interchange';
import { fromTck, toActual } from '../../feel/test/tck-slice-engine.mjs';
import { createDmnEvaluator } from '../dist/index.js';

const evaluator = createDmnEvaluator();
const ENV = { now: parseDateTime('2026-11-30T12:00:00Z'), limits: DEFAULT_LIMITS, externalFunctions: javaLangRegistry };

/** The import prefix path from the main model to each namespace. */
function prefixPaths(main, models) {
  const byNs = new Map(models.map((m) => [m.namespace, m]));
  const paths = new Map([[main.namespace, []]]);
  const queue = [main];
  while (queue.length > 0) {
    const m = queue.shift();
    for (const imp of m.imports) {
      if (paths.has(imp.namespace) || !byNs.has(imp.namespace)) continue;
      paths.set(imp.namespace, imp.name === '' ? paths.get(m.namespace) : [...paths.get(m.namespace), imp.name]);
      queue.push(byNs.get(imp.namespace));
    }
  }
  return paths;
}

/** Builds the request input: main model inputs at the top, imported ones nested under their prefix path. */
function inputContext(testCase, paths) {
  const root = new Map();
  for (const input of testCase.inputs) {
    const path = input.namespace === undefined ? [] : (paths.get(input.namespace) ?? []);
    let entries = root;
    for (const prefix of path) {
      let next = entries.get(prefix);
      if (!next || next.kind !== 'context') {
        next = context([]);
        entries.set(prefix, next);
      }
      entries = next.entries;
    }
    entries.set(input.name, fromTck(input.value));
  }
  return context(root);
}

export function createTckEngine() {
  return {
    name: 'rice-flow-dmn',
    version: evaluator.identity.version,
    async load(input) {
      const parsed = [];
      for (const source of input.models) parsed.push((await parseDmn(source.xml)).definitions);
      const main = (await parseDmn(input.mainModel.xml)).definitions;
      const imports = parsed.filter((d) => d.namespace !== main.namespace);
      const compiled = evaluator.compile(main, imports);
      if (compiled.kind === 'diagnostics') throw new Error(compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; '));
      return { compiled, paths: prefixPaths(main, [main, ...imports]) };
    },
    evaluate({ compiled, paths }, testCase) {
      const input = inputContext(testCase, paths);
      const results = {};
      const report = (name, value, trace) => {
        results[name] = { value: toActual(value ?? null), ...(trace && trace.errors.length > 0 ? { errors: trace.errors } : {}) };
      };
      if (testCase.type === 'decisionService' || testCase.type === 'bkm') {
        const invocable = testCase.invocableName ?? testCase.name;
        const r = testCase.type === 'bkm' ? evaluator.evaluateBkm(compiled, invocable, input, ENV) : evaluator.evaluateService(compiled, invocable, input, ENV);
        const own = r.decisions.find((d) => d.id === invocable);
        for (const node of testCase.results) {
          const nodeTrace = r.decisions.find((d) => d.id === node.name);
          const errors = [...(nodeTrace?.errors ?? []), ...(own && own !== nodeTrace ? own.errors : [])];
          report(node.name, r.outputs[node.name] ?? (node.name === invocable ? r.outputs[invocable] : null), { errors });
        }
        return { status: 'evaluated', results };
      }
      for (const node of testCase.results) {
        // A result node of an imported model is named by its import prefix path
        const path = node.namespace === undefined ? [] : (paths.get(node.namespace) ?? []);
        const qualified = [...path, node.name].join('.');
        const r = evaluator.evaluateDecision(compiled, qualified, input, ENV);
        report(
          node.name,
          r.outputs[qualified],
          r.decisions.find((d) => d.id === node.name),
        );
      }
      return { status: 'evaluated', results };
    },
  };
}
