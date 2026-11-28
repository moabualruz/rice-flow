// Public evaluator facade: one release registry plus one killable worker pool bound to a single,
// explicit evaluator identity. There is no default engine and no fallback between engines.
//
// purpose 'activation' (the default) serves active releases: the identity must be the profile's
// activatable evaluator, only canonical releases pinned to it register, and imported XML is refused
// (it is verified against canonical releases instead). purpose 'evidence' is for conformance and
// differential runs (differential-oracle identities, imported XML); nothing it registers is activatable.
import { EvaluatorPool, type PoolOptions, type PoolStats } from './boundary/pool.js';
import { PROFILE } from './profile.js';
import { type DecisionReleaseRef, DecisionReleaseRegistry, type InterchangeResult, type RegisterResult } from './release.js';
import type { DecisionResult, Diagnostic, EvaluatorIdentity } from './types.js';

export type EvaluatorEngine = 'owned' | 'floken-guarded';
export type EvaluatorPurpose = 'activation' | 'evidence';

export interface DecisionEvaluatorOptions extends Omit<PoolOptions, 'engine' | 'purpose'> {
  readonly engine: EvaluatorEngine;
  readonly purpose?: EvaluatorPurpose;
}

export interface DecisionEvaluator {
  readonly identity: EvaluatorIdentity;
  readonly purpose: EvaluatorPurpose;
  readonly registerCanonical: (model: unknown, release: string) => RegisterResult;
  readonly registerDmnXml: (xml: string, modelId: string, release: string) => RegisterResult;
  readonly verifyDmnInterchange: (xml: string, ref: { readonly modelId: string; readonly release: string; readonly semanticHash: string }) => InterchangeResult;
  readonly evaluate: (ref: DecisionReleaseRef, facts: unknown) => Promise<DecisionResult>;
  readonly stats: () => PoolStats;
  readonly close: () => Promise<void>;
}

const isRef = (ref: unknown): ref is DecisionReleaseRef =>
  ref !== null && typeof ref === 'object' && ['modelId', 'release', 'semanticHash', 'decisionId'].every((key) => typeof (ref as Record<string, unknown>)[key] === 'string');

export async function createDecisionEvaluator(options: DecisionEvaluatorOptions): Promise<DecisionEvaluator> {
  if (options.engine !== 'owned' && options.engine !== 'floken-guarded') throw new TypeError('An explicit evaluator engine is required');
  const purpose: EvaluatorPurpose = options.purpose ?? 'activation';
  if (purpose !== 'activation' && purpose !== 'evidence') throw new TypeError('Unknown evaluator purpose');
  // The pool enforces the purpose too: an activation pool starts only for the activatable identity.
  const pool = await EvaluatorPool.start({ ...options, purpose });
  const pin = { id: pool.identity.id, kind: pool.identity.kind, version: pool.identity.version };
  const registry = new DecisionReleaseRegistry(pin, purpose);
  const failure = (decisionId: string, diagnostics: ReadonlyArray<Diagnostic>): DecisionResult => ({
    decisionId,
    outcome: 'error',
    status: 'error',
    value: null,
    trace: [],
    diagnostics,
    evaluator: pool.identity,
    profile: PROFILE,
  });
  return {
    identity: pool.identity,
    purpose,
    registerCanonical: (model, release) => registry.registerCanonical(model, release),
    registerDmnXml: (xml, modelId, release) =>
      purpose === 'activation'
        ? {
            status: 'rejected',
            diagnostics: [
              {
                code: 'release.not-activatable',
                severity: 'error',
                message: 'Imported XML carries no canonical identity; verify it against a canonical release with verifyDmnInterchange',
              },
            ],
          }
        : registry.registerDmnXml(xml, modelId, release),
    verifyDmnInterchange: (xml, ref) => registry.verifyDmnInterchange(xml, ref),
    async evaluate(ref, facts) {
      if (!isRef(ref))
        return failure('(invalid)', [
          { code: 'release.ref-invalid', severity: 'error', message: 'A decision release reference names modelId, release, semanticHash and decisionId' },
        ]);
      const resolved = registry.resolve(ref);
      if (resolved.status === 'rejected') return failure(ref.decisionId, resolved.diagnostics);
      const result = await pool.evaluate(resolved.release, resolved.key, ref.decisionId, facts);
      return resolved.notices.length === 0 ? result : { ...result, diagnostics: [...resolved.notices, ...result.diagnostics] };
    },
    stats: () => pool.stats(),
    close: () => pool.close(),
  };
}
