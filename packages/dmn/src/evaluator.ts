// The DmnEvaluator (C2): compile once, evaluate decisions, decision services and business knowledge models.
import { createFeelEvaluator, type FeelContext, type FeelEvaluator, type FeelValue } from '@moabualruz/rice-flow-feel';
import { compileDmn } from './compile.js';
import { Run } from './evaluate.js';
import type { CompiledDmn, DmnEnvironment, DmnEvaluator, DmnResult } from './types.js';

function unknown(what: string, name: string): DmnResult {
  return { outputs: {}, decisions: [{ id: name, result: null, matchedRules: [], errors: [`unknown ${what} ${name}`] }] };
}

export function createDmnEvaluator(feel: FeelEvaluator = createFeelEvaluator()): DmnEvaluator {
  const runFor = (model: CompiledDmn, input: FeelContext, env: DmnEnvironment) => new Run(model, feel, env, input);
  return {
    identity: feel.identity,
    compile: (defs, imports) => compileDmn(feel, defs, imports),
    evaluateDecision(model, decision, input, env) {
      const run = runFor(model, input, env);
      const ref = run.lookup(decision, ['decision']);
      if (!ref) return unknown('decision', decision);
      const value = run.decision(ref);
      return run.result({ [decision]: value });
    },
    evaluateDecisionById(model, id, input, env) {
      const run = runFor(model, input, env);
      const ref = { namespace: model.namespace, id };
      if (run.element(ref)?.kind !== 'decision') return unknown('decision', id);
      return run.result({ [id]: run.decision(ref) });
    },
    evaluateService(model, service, input, env) {
      const run = runFor(model, input, env);
      const ref = run.lookup(service, ['decisionService']);
      if (!ref) return unknown('decision service', service);
      const element = run.element(ref);
      if (element.kind !== 'decisionService') return unknown('decision service', service);
      const overrides = new Map<string, FeelValue>();
      const given = input.entries;
      for (const p of [...element.inputData, ...element.inputDecisions]) {
        const target = run.element(p);
        overrides.set(`${p.namespace}#${p.id}`, run.coerce(given.get(target.name) ?? null, target.typeRef, p.namespace, `parameter ${target.name}`));
      }
      const outputs = run.service(ref, element, overrides);
      return run.result(Object.fromEntries(outputs), service);
    },
    evaluateBkm(model, bkm, input, env) {
      const run = runFor(model, input, env);
      const ref = run.lookup(bkm, ['businessKnowledgeModel']);
      if (!ref) return unknown('business knowledge model', bkm);
      const fn = run.invocable(ref);
      if (fn === null || typeof fn !== 'object' || fn.kind !== 'function') return run.result({ [bkm]: run.error(`${bkm} is not a function`) }, bkm);
      const args = fn.parameters.map((p) => input.entries.get(p.name) ?? null);
      const value = fn.invoke(args, { env: run.feelEnv(new Map(), ref.namespace), warn: (w) => run.error(`${w.code}: ${w.message}`) });
      return run.result({ [bkm]: value }, bkm);
    },
  };
}
