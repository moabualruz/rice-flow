// Portable calendar/instant rules shared by the Effect API schemas and the canonical model
// identity validator. Pure arithmetic only: no Intl, no ambient clock, no Node built-ins,
// so gateway, worker, workflow sandbox, web and Hermes all evaluate identically.

/** UTC instant with an explicit offset. Milliseconds are optional but exactly three digits. */
export const INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** Date-only value. Calendar validity is checked separately. */
export const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * IANA zone name shape. Must equal common.schema.json IanaZone (equivalence-tested).
 * Membership in the deployed tz database is a server domain check, because ICU data
 * differs between Node, browsers and Hermes.
 */
export const IANA_ZONE_PATTERN =
  /^(?:UTC|Etc\/(?:UTC|GMT(?:\+(?:[0-9]|1[0-2])|-(?:[0-9]|1[0-4]))?)|(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z][A-Za-z0-9_+-]{1,30}(?:\/[A-Za-z][A-Za-z0-9_+-]{1,30}){0,2})$/;

const isLeapYear = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function validDate(year: number, month: number, day: number): boolean {
  return year >= 0 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function isLocalDate(text: string): boolean {
  const match = LOCAL_DATE_PATTERN.exec(text);
  return match !== null && validDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** Returns epoch milliseconds for a valid instant string, or undefined. */
export function parseInstant(text: string): number | undefined {
  const match = INSTANT_PATTERN.exec(text);
  if (match === null) return undefined;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((index) => Number(match[index]));
  if (!validDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return undefined;
  const millis = match[7] === undefined ? 0 : Number(match[7]);
  let offsetMinutes = 0;
  if (match[8] !== undefined) {
    const offsetHours = Number(match[9]);
    const offsetRest = Number(match[10]);
    const magnitude = offsetHours * 60 + offsetRest;
    // Real offsets span -12:00..+14:00; -00:00 (RFC 3339 unknown local offset) is not an instant.
    if (offsetRest > 59 || (match[8] === '+' && magnitude > 14 * 60) || (match[8] === '-' && (magnitude > 12 * 60 || magnitude === 0))) return undefined;
    offsetMinutes = (match[8] === '-' ? -1 : 1) * magnitude;
  }
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute, second, millis);
  return utc.getTime() - offsetMinutes * 60000;
}

export const isInstant = (text: string): boolean => parseInstant(text) !== undefined;
export const isIanaZone = (text: string): boolean => IANA_ZONE_PATTERN.test(text);
