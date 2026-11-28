// Release identity. A release is an immutable, hash-bound model revision pinned to one evaluator.
// Registering a different model under an existing release version is rejected (drafts and recorded
// identities are preserved); evaluation requires the caller's semantic hash to match exactly.
import { createHash } from 'node:crypto';
import { canonicalJson, evaluatorRole } from '@moabualruz/rice-flow-model';
import { compileDecisionModel } from './canonical.js';
import { ExportError, exportDmnXml } from './dmn-export.js';
import { importDmnXml } from './dmn-import.js';
import type { BoundedRelease, Diagnostic, EvaluatorPin } from './types.js';

export interface DecisionReleaseRef {
  readonly modelId: string;
  readonly release: string;
  readonly semanticHash: string;
  readonly decisionId: string;
}

export type RegisterResult =
  | {
      readonly status: 'registered';
      readonly modelId: string;
      readonly release: string;
      readonly semanticHash: string;
      readonly decisions: ReadonlyArray<{ readonly id: string; readonly name: string }>;
      readonly role: ReleaseRole;
      readonly notices: ReadonlyArray<Diagnostic>;
    }
  | { readonly status: 'rejected'; readonly diagnostics: ReadonlyArray<Diagnostic> };

export type ResolveResult =
  | { readonly status: 'resolved'; readonly release: BoundedRelease; readonly key: string; readonly notices: ReadonlyArray<Diagnostic> }
  | { readonly status: 'rejected'; readonly diagnostics: ReadonlyArray<Diagnostic> };

const EXACT_VERSION = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** sha256 over canonical JSON of the model without its client-reported semanticHash. */
export function semanticHashOf(model: unknown): string {
  if (model === null || typeof model !== 'object' || Array.isArray(model)) throw new TypeError('Model must be a JSON object');
  const { semanticHash: _ignored, ...semantic } = model as Record<string, unknown>;
  void _ignored;
  return sha256(canonicalJson(semantic));
}

/**
 * activatable: a canonical release registered for activation with the activatable identity.
 * differential-oracle / evidence: registered for conformance or differential runs only. null: imported XML.
 */
export type ReleaseRole = 'activatable' | 'differential-oracle' | 'evidence' | null;

interface Entry {
  readonly release: BoundedRelease;
  readonly hash: string;
  readonly notices: ReadonlyArray<Diagnostic>;
  readonly role: ReleaseRole;
}

export type InterchangeResult =
  | { readonly status: 'verified'; readonly modelId: string; readonly release: string; readonly semanticHash: string }
  | { readonly status: 'rejected'; readonly diagnostics: ReadonlyArray<Diagnostic> };

export class DecisionReleaseRegistry {
  private readonly entries = new Map<string, Entry>();
  constructor(
    readonly evaluator: EvaluatorPin,
    readonly purpose: 'activation' | 'evidence' = 'activation',
  ) {}

  private canonicalRole(): ReleaseRole {
    const role = evaluatorRole(this.evaluator) ?? null;
    if (role === 'differential-oracle') return role;
    return role === 'activatable' && this.purpose === 'activation' ? 'activatable' : 'evidence';
  }

  private store(modelId: string, release: string, hash: string, compiled: BoundedRelease, notices: ReadonlyArray<Diagnostic>, role: Entry['role']): RegisterResult {
    if (!EXACT_VERSION.test(release))
      return { status: 'rejected', diagnostics: [{ code: 'release.version', severity: 'error', message: 'Release versions are exact x.y.z versions' }] };
    const key = `${modelId}\u0000${release}`;
    const existing = this.entries.get(key);
    if (existing !== undefined && existing.hash !== hash) {
      return {
        status: 'rejected',
        diagnostics: [
          { code: 'release.immutable', severity: 'error', message: `Release ${modelId}@${release} already exists with different content; publish a new release instead` },
        ],
      };
    }
    this.entries.set(key, { release: compiled, hash, notices, role });
    return { status: 'registered', modelId, release, semanticHash: hash, decisions: compiled.decisions.map((d) => ({ id: d.id, name: d.name })), role, notices };
  }

  /** Registers a canonical contracts decision model as an immutable release for this evaluator. */
  registerCanonical(model: unknown, release: string): RegisterResult {
    const compiled = compileDecisionModel(model, this.evaluator);
    if (compiled.status === 'rejected') return compiled;
    return this.store(compiled.release.modelId, release, semanticHashOf(model), compiled.release, compiled.notices, this.canonicalRole());
  }

  /**
   * Registers imported DMN 1.5 XML for conformance and differential evidence. XML carries no evaluator pin
   * and no canonical identity, so such a release is never activatable (role null).
   */
  registerDmnXml(xml: string, modelId: string, release: string): RegisterResult {
    const imported = importDmnXml(xml);
    if (imported.status === 'rejected') return imported;
    return this.store(modelId, release, sha256(xml), { ...imported.release, modelId }, [], null);
  }

  /**
   * Interchange rule (dmn.xml-interchange): XML is a generated form of a registered canonical release and
   * is accepted only when it is exactly the deterministic export of that release, so it shares the
   * canonical semantic hash. Releases whose semantics XML cannot carry have no interchange form.
   */
  verifyDmnInterchange(xml: string, ref: { readonly modelId: string; readonly release: string; readonly semanticHash: string }): InterchangeResult {
    const entry = this.entries.get(`${ref.modelId}\u0000${ref.release}`);
    if (entry === undefined || entry.release.source !== 'canonical')
      return { status: 'rejected', diagnostics: [{ code: 'release.unknown', severity: 'error', message: `No registered canonical release ${ref.modelId}@${ref.release}` }] };
    if (entry.hash !== ref.semanticHash)
      return { status: 'rejected', diagnostics: [{ code: 'release.hash-mismatch', severity: 'error', message: 'Semantic hash differs from the registered release' }] };
    let generated: string;
    try {
      generated = exportDmnXml(entry.release).xml;
    } catch (error) {
      if (error instanceof ExportError) return { status: 'rejected', diagnostics: [{ code: error.code, severity: 'error', message: error.message }] };
      throw error;
    }
    if (generated !== xml)
      return {
        status: 'rejected',
        diagnostics: [{ code: 'release.interchange-mismatch', severity: 'error', message: 'XML is not the deterministic interchange form of the canonical release' }],
      };
    return { status: 'verified', modelId: ref.modelId, release: ref.release, semanticHash: entry.hash };
  }

  /** Profile role of a registered release (null for imported XML, which is never activatable). */
  roleOf(ref: { readonly modelId: string; readonly release: string }): Entry['role'] | undefined {
    return this.entries.get(`${ref.modelId}\u0000${ref.release}`)?.role;
  }

  resolve(ref: DecisionReleaseRef): ResolveResult {
    const entry = this.entries.get(`${ref.modelId}\u0000${ref.release}`);
    if (entry === undefined)
      return { status: 'rejected', diagnostics: [{ code: 'release.unknown', severity: 'error', message: `No registered release ${ref.modelId}@${ref.release}` }] };
    if (entry.hash !== ref.semanticHash)
      return {
        status: 'rejected',
        diagnostics: [{ code: 'release.hash-mismatch', severity: 'error', message: 'Semantic hash differs from the registered release; model or profile version mismatch' }],
      };
    if (!entry.release.decisions.some((d) => d.id === ref.decisionId))
      return { status: 'rejected', diagnostics: [{ code: 'decision.unknown', severity: 'error', message: `Release has no decision ${ref.decisionId}` }] };
    return { status: 'resolved', release: entry.release, key: entry.hash, notices: entry.notices };
  }
}
