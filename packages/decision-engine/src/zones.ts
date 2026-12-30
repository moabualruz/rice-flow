// Jurisdictional local date of a recorded decision instant in an explicit IANA zone. This is the
// registered domain calculation that supplies local-date facts (the profile excludes ambient time and
// calendar arithmetic inside tables). It never reads the process time zone or the current clock.
import { parseInstant } from '@moabualruz/rice-flow-model';
import { isSupportedZone } from './facts.js';

const formatters = new Map<string, Intl.DateTimeFormat>();

export function localDateAt(instant: string, zone: string): string {
  const ms = parseInstant(instant);
  if (ms === undefined) throw new RangeError('Instant needs an explicit offset or Z');
  if (!isSupportedZone(zone)) throw new RangeError('Unknown or unsupported IANA time zone');
  const key = zone.toLowerCase();
  let formatter = formatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', calendar: 'gregory', numberingSystem: 'latn' });
    formatters.set(key, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return `${String(parts.year).padStart(4, '0')}-${parts.month}-${parts.day}`;
}
