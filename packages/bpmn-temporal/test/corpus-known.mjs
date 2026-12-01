// Known corpus failures through the adapter whose cause is outside the case and the engine, kept with the pinned outcome.
export const KNOWN = {
  '13.5.2/timer-date':
    'the absolute timer date lies before the test server clock, which cannot be set back; passes once clock control pins workflow time to the case clock',
};

export function withKnownReasons(outcomes) {
  return Object.fromEntries(Object.entries(outcomes).map(([id, status]) => [id, status === 'failed' && KNOWN[id] ? { status, reason: KNOWN[id] } : status]));
}

