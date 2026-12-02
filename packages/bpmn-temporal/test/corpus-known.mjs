// Known corpus failures through the adapter whose cause is outside the case and the engine, kept with the pinned outcome.
export const KNOWN = {};

export function withKnownReasons(outcomes) {
  return Object.fromEntries(Object.entries(outcomes).map(([id, status]) => [id, status === 'failed' && KNOWN[id] ? { status, reason: KNOWN[id] } : status]));
}
