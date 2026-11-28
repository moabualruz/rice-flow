/**
 * Typed, frozen view of the profile this build was generated from.
 *
 * tools/generate.mjs copies the selected profile document (default ../profile/rice-flow-bounded-v1.json,
 * or --profile PATH) into generated/profile-document.js, so this module imports plain JavaScript and stays
 * portable: no JSON import attributes, Node, DOM or React Native globals.
 */
import profileDocument from '../generated/profile-document.js';
import type { BoundedProfileDocument, ConstructCategory, ConstructDomain, ConstructStatus, ProfileBound, ProfileConstruct } from './profile-format.js';

export * from './profile-format.js';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/** The generated profile authority document (deeply frozen). */
export const boundedProfile: BoundedProfileDocument = deepFreeze(profileDocument as BoundedProfileDocument);

/** Identity of the active profile and the engines that implement it. */
export const modelProfile = Object.freeze({
  id: boundedProfile.profileId,
  workflowEngine: '@moabualruz/rice-flow-workflow-engine',
  decisionEngine: '@moabualruz/rice-flow-decision-engine',
  readiness: 'bootstrap' as EngineReadiness,
});
export type EngineReadiness = 'bootstrap' | 'conformance-passed';

const constructIndex = new Map(boundedProfile.constructs.map((construct) => [construct.id, construct]));
const boundIndex = new Map(boundedProfile.bounds.map((bound) => [bound.id, bound]));

export function findConstruct(id: string): ProfileConstruct | undefined {
  return constructIndex.get(id);
}

/** True only for constructs explicitly listed as supported; everything else is default-denied. */
export function isConstructSupported(id: string): boolean {
  return constructIndex.get(id)?.status === 'supported';
}

export function constructsOf(domain: ConstructDomain, status: ConstructStatus, category?: ConstructCategory): readonly ProfileConstruct[] {
  return boundedProfile.constructs.filter((construct) => construct.domain === domain && construct.status === status && (category === undefined || construct.category === category));
}

export function findBound(id: string): ProfileBound | undefined {
  return boundIndex.get(id);
}

/** Numeric value of a bound; throws for an unknown id so callers cannot silently skip a limit. */
export function boundValue(id: string): number {
  const bound = boundIndex.get(id);
  if (bound === undefined) throw new RangeError(`Unknown profile bound: ${id}`);
  return bound.value;
}
