/**
 * Bounded model profile format: document types and the pure consistency check.
 *
 * Portable: no profile document import and no Node, DOM or React Native globals, so the
 * generator, web, native, server and workflow code can share it. The profile a build uses
 * is chosen at generation time (tools/generate.mjs --profile) and exposed by ./profile.ts.
 */

export type ConstructDomain = 'workflow' | 'decision';
export type ConstructStatus = 'supported' | 'excluded';
export type ConstructCategory = 'node-kind' | 'edge-kind' | 'semantics' | 'exclusion' | 'dmn' | 'hit-policy' | 'drg' | 'feel' | 'data-type';

/** Bound origins of the default conventions; a profile family may name its own (see ProfileConventions). */
export const boundOrigins = ['spec-given', 'upstream-default', 'profile-chosen'] as const;
export type BoundOrigin = string;

export const boundUnits = [
  'nodes',
  'edges',
  'levels',
  'branches',
  'predicates',
  'activities',
  'iterations',
  'events',
  'rules',
  'columns',
  'decisions',
  'inputs',
  'characters',
  'ast-nodes',
  'items',
  'bytes',
  'milliseconds',
  'seconds',
  'mebibytes',
  'points',
  'density-independent-pixels',
  'css-pixels',
] as const;
export type BoundUnit = (typeof boundUnits)[number];

export interface ProfileSource {
  readonly id: string;
  readonly kind: 'repository' | 'repository-snapshot' | 'external';
  readonly path?: string;
  readonly anchor?: string;
  readonly revision?: string;
  readonly url?: string;
  readonly observedOn?: string;
  readonly sha256?: string;
  readonly note?: string;
}

export interface ConditionalRoute {
  readonly edge: string;
  readonly when: string;
}

export interface ProfileConstruct {
  readonly id: string;
  readonly domain: ConstructDomain;
  readonly category: ConstructCategory;
  readonly status: ConstructStatus;
  readonly title: string;
  readonly semantics?: string;
  readonly reason?: string;
  readonly sources: readonly string[];
  readonly requiredRoutes?: readonly string[];
  readonly conditionalRoutes?: readonly ConditionalRoute[];
  readonly boundIds?: readonly string[];
  readonly outcomes?: { readonly required: readonly string[]; readonly additional: readonly string[] };
  readonly dispositions?: readonly string[];
  readonly failureClasses?: readonly string[];
  readonly representation?: Readonly<Record<string, string>>;
  readonly taxonomyOrigin?: string;
  /** Pinned evaluator identities (dmn.evaluator-identity); only role activatable may back an active release. */
  readonly evaluators?: readonly ProfileEvaluatorIdentity[];
}

export const evaluatorRoles = ['activatable', 'differential-oracle'] as const;
export type EvaluatorRole = (typeof evaluatorRoles)[number];

/** Exact evaluator pin (id, kind, version) with its activation role. */
export interface ProfileEvaluatorIdentity {
  readonly id: string;
  readonly kind: string;
  readonly version: string;
  readonly role: EvaluatorRole;
}

export interface ContractsHint {
  readonly path: string;
  readonly keyword: string;
}

export interface ProfileBound {
  readonly id: string;
  readonly value: number;
  readonly unit: BoundUnit;
  readonly scope: string;
  readonly owner: string;
  readonly configurationVersion: number;
  readonly origin: BoundOrigin;
  readonly sources: readonly string[];
  readonly appliesTo?: readonly string[];
  readonly enforcedBy: readonly string[];
  readonly contractsHint?: ContractsHint;
  readonly rationale: string;
}

export interface ProfileInvariant {
  readonly id: string;
  readonly lhs: string;
  readonly op: '<' | '<=';
  readonly rhs: string;
}

export interface ProfileOpenQuestion {
  readonly id: string;
  readonly owner: string;
  readonly question: string;
}

export interface BoundedProfileDocument {
  readonly format: string;
  readonly formatVersion: 1;
  readonly profileId: string;
  readonly configurationVersion: number;
  readonly recordedOn: string;
  readonly recordedBy: string;
  readonly scope: string;
  readonly liveLimitsOwner: string;
  readonly status: Readonly<Record<string, string>>;
  readonly defaultRule: { readonly statement: string; readonly sources: readonly string[] };
  readonly sources: readonly ProfileSource[];
  readonly constructs: readonly ProfileConstruct[];
  readonly bounds: readonly ProfileBound[];
  readonly invariants: readonly ProfileInvariant[];
  readonly openQuestions: readonly ProfileOpenQuestion[];
}

const constructCategories = new Set<string>(['node-kind', 'edge-kind', 'semantics', 'exclusion', 'dmn', 'hit-policy', 'drg', 'feel', 'data-type']);
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
const gitRevision = /^[0-9a-f]{40}$/;

/**
 * Naming conventions of a profile family. The format fixes structure and semantics; conventions only
 * name the format, the owner identifier shape and the accepted bound origins, so a consumer profile
 * keeps its own vocabulary without a fork of the checker or the generator.
 */
export interface ProfileConventions {
  readonly format: string;
  readonly owner: RegExp;
  readonly origins: readonly string[];
}

export const defaultProfileConventions: ProfileConventions = Object.freeze({
  format: 'rice-flow-model-profile',
  owner: /^[a-z][a-z0-9-]*$/,
  origins: boundOrigins,
});

/**
 * Pure internal-consistency check of a profile document. Returns human-readable
 * problems; an empty array means consistent. Repository anchors are checked by
 * the package test, because reading files is not portable.
 */
export function checkProfileConsistency(doc: BoundedProfileDocument, conventions: ProfileConventions = defaultProfileConventions): string[] {
  const issueOwner = conventions.owner;
  const problems: string[] = [];
  const duplicates = (label: string, ids: readonly string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) problems.push(`duplicate ${label} id: ${id}`);
      seen.add(id);
    }
    return seen;
  };

  if (doc.format !== conventions.format) problems.push(`unexpected format: ${String(doc.format)}`);
  if (doc.formatVersion !== 1) problems.push(`unexpected formatVersion: ${String(doc.formatVersion)}`);
  if (!Number.isSafeInteger(doc.configurationVersion) || doc.configurationVersion < 1) problems.push('configurationVersion must be a positive integer');
  if (!isoDate.test(doc.recordedOn)) problems.push('recordedOn must be an ISO date');
  if (!issueOwner.test(doc.liveLimitsOwner)) problems.push('liveLimitsOwner must match the profile owner convention');

  const sourceIds = duplicates(
    'source',
    doc.sources.map((source) => source.id),
  );
  const constructIds = duplicates(
    'construct',
    doc.constructs.map((construct) => construct.id),
  );
  const boundIds = duplicates(
    'bound',
    doc.bounds.map((bound) => bound.id),
  );
  duplicates(
    'invariant',
    doc.invariants.map((invariant) => invariant.id),
  );
  duplicates(
    'open question',
    doc.openQuestions.map((question) => question.id),
  );

  const citesKnownSources = (owner: string, sources: readonly string[] | undefined) => {
    if (!Array.isArray(sources) || sources.length === 0) {
      problems.push(`${owner} cites no source`);
      return;
    }
    for (const id of sources) if (!sourceIds.has(id)) problems.push(`${owner} cites unknown source ${id}`);
  };

  citesKnownSources('defaultRule', doc.defaultRule.sources);

  for (const source of doc.sources) {
    if (source.kind === 'repository' || source.kind === 'repository-snapshot') {
      if (!source.path || !source.anchor) problems.push(`source ${source.id} needs path and anchor`);
      if (source.kind === 'repository-snapshot' && !gitRevision.test(source.revision ?? '')) problems.push(`source ${source.id} needs a 40-hex revision`);
    } else if (source.kind === 'external') {
      if (!source.url?.startsWith('https://')) problems.push(`source ${source.id} needs an https url`);
      if (!isoDate.test(source.observedOn ?? '')) problems.push(`source ${source.id} needs observedOn`);
      if (!sha256Hex.test(source.sha256 ?? '')) problems.push(`source ${source.id} needs a lowercase sha256`);
    } else {
      problems.push(`source ${String((source as ProfileSource).id)} has unknown kind`);
    }
  }

  const supportedEdges = new Set(doc.constructs.filter((construct) => construct.category === 'edge-kind' && construct.status === 'supported').map((construct) => construct.id));
  for (const construct of doc.constructs) {
    const owner = `construct ${construct.id}`;
    if (construct.status !== 'supported' && construct.status !== 'excluded') problems.push(`${owner} has invalid status ${String(construct.status)}`);
    if (construct.domain !== 'workflow' && construct.domain !== 'decision') problems.push(`${owner} has invalid domain`);
    if (!constructCategories.has(construct.category)) problems.push(`${owner} has invalid category ${String(construct.category)}`);
    if (!construct.title) problems.push(`${owner} has no title`);
    if (construct.status === 'supported' && !construct.semantics) problems.push(`${owner} is supported without semantics`);
    if (construct.status === 'excluded' && !construct.reason) problems.push(`${owner} is excluded without reason`);
    citesKnownSources(owner, construct.sources);
    for (const edge of construct.requiredRoutes ?? []) if (!supportedEdges.has(edge)) problems.push(`${owner} requires unknown edge ${edge}`);
    for (const route of construct.conditionalRoutes ?? []) if (!supportedEdges.has(route.edge)) problems.push(`${owner} conditionally requires unknown edge ${route.edge}`);
    for (const id of construct.boundIds ?? []) if (!boundIds.has(id)) problems.push(`${owner} references unknown bound ${id}`);
  }

  const allowedUnits = new Set<string>(boundUnits);
  const allowedOrigins = new Set<string>(conventions.origins);
  const externalSources = new Set(doc.sources.filter((source) => source.kind === 'external').map((source) => source.id));
  for (const bound of doc.bounds) {
    const owner = `bound ${bound.id}`;
    if (!Number.isSafeInteger(bound.value) || bound.value <= 0) problems.push(`${owner} value must be a positive integer`);
    if (!allowedUnits.has(bound.unit)) problems.push(`${owner} has unknown unit ${String(bound.unit)}`);
    if (!bound.scope) problems.push(`${owner} has no scope`);
    if (!issueOwner.test(bound.owner)) problems.push(`${owner} owner must match the profile owner convention`);
    if (bound.configurationVersion !== doc.configurationVersion) problems.push(`${owner} configurationVersion differs from the document`);
    if (!allowedOrigins.has(bound.origin)) problems.push(`${owner} has unknown origin ${String(bound.origin)}`);
    if (!bound.rationale) problems.push(`${owner} has no rationale`);
    if (!Array.isArray(bound.enforcedBy) || bound.enforcedBy.length === 0) problems.push(`${owner} names no enforcement point`);
    citesKnownSources(owner, bound.sources);
    if (bound.origin === 'upstream-default' && !bound.sources.some((id) => externalSources.has(id))) problems.push(`${owner} is upstream-default without an external source`);
    for (const id of bound.appliesTo ?? []) if (!constructIds.has(id)) problems.push(`${owner} applies to unknown construct ${id}`);
  }

  const values = new Map(doc.bounds.map((bound) => [bound.id, bound.value]));
  for (const invariant of doc.invariants) {
    const lhs = values.get(invariant.lhs);
    const rhs = values.get(invariant.rhs);
    if (lhs === undefined || rhs === undefined) {
      problems.push(`invariant ${invariant.id} references an unknown bound`);
      continue;
    }
    const holds = invariant.op === '<' ? lhs < rhs : invariant.op === '<=' ? lhs <= rhs : false;
    if (!holds) problems.push(`invariant ${invariant.id} fails: ${invariant.lhs}=${lhs} ${invariant.op} ${invariant.rhs}=${rhs}`);
  }

  for (const question of doc.openQuestions) {
    if (!issueOwner.test(question.owner)) problems.push(`open question ${question.id} owner must match the profile owner convention`);
    if (!question.question) problems.push(`open question ${question.id} is empty`);
  }
  return problems;
}
