// The one home of the cron rules (coordinator decision 2026-12-01): the BPMN compiler, the token engine
// (rice-flow-bpmn-runtime) and the Temporal adapter (rice-flow-bpmn-temporal) all import from here, because both of those
// packages depend on this one and never the reverse. Portable: no Node built-ins or host globals.
//
// Today it holds the recogniser the compiler needs. U07's parser and next-occurrence calculator (`parseCron`, `nextCron`,
// and the Unix, Spring and Quartz dialects) belong in this module too, and `isCron` should become `parseCron(value) !==
// undefined` when they land, so there is one grammar.

// A cron cycle as Camunda 7 (Quartz) and Camunda 8 (Spring) write timeCycle: five to seven whitespace-separated fields of
// numbers, month and day names, `*`, `?`, ranges, steps, lists and the Quartz `L`, `W`, `LW` and `#` forms.
const NAME = '(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)';
const VALUE = `(?:\\d+|${NAME})`;
const ITEM = `(?:\\*|\\?|LW|L(?:-\\d+)?|\\d+[LW]|${VALUE}L|\\d+#\\d|${VALUE}(?:-${VALUE})?)(?:/\\d+)?`;
const FIELD = `${ITEM}(?:,${ITEM})*`;
const CRON = new RegExp(`^${FIELD}(?:\\s+${FIELD}){4,6}$`, 'i');

/** True when the text is a cron expression in the Unix (5 fields), Spring (6) or Quartz (6 or 7) form. */
export function isCron(value: string): boolean {
  return CRON.test(value.trim());
}
