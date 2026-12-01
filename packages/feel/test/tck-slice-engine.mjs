// The FEEL slice adapter for the shared DMN TCK harness (@moabualruz/rice-flow-dmn-tck, plan unit U02):
//   npm run tck -w @moabualruz/rice-flow-dmn-tck -- run --engine ../feel/test/tck-slice-engine.mjs --slice feel --error-flag expected
import * as feel from '../dist/index.js';

const evaluator = feel.createFeelEvaluator();
const NOW = feel.parseDateTime('2026-11-30T12:00:00Z');
const programs = new Map();

const NUMBER = /^(decimal|double|float|integer|int|long|short|byte|nonNegativeInteger|nonPositiveInteger|positiveInteger|negativeInteger|unsigned(Long|Int|Short|Byte))$/;

/** Converts a TCK value (XSD typed lexical form) to a FEEL value. */
export function fromTck(value) {
  switch (value.k) {
    case 'null':
      return null;
    case 'list':
      return feel.list(value.items.map(fromTck));
    case 'context':
      return feel.context(value.entries.map(([k, v]) => [k, fromTck(v)]));
    default: {
      const s = value.s;
      const t = value.t;
      if (NUMBER.test(t)) return feel.parseNumber(s.trim()) ?? null;
      if (t === 'boolean') return s.trim() === 'true' || s.trim() === '1';
      if (t === 'date') return feel.parseDate(s.trim()) ?? null;
      if (t === 'dateTime') return feel.parseDateTime(s.trim()) ?? null;
      if (t === 'time') return feel.parseTime(s.trim()) ?? null;
      if (t === 'duration' || t === 'dayTimeDuration' || t === 'yearMonthDuration') return feel.parseYearsMonthsDuration(s.trim()) ?? feel.parseDaysTimeDuration(s.trim()) ?? null;
      return s;
    }
  }
}

/** Converts a FEEL value to the harness's TckActual. */
export function toActual(value) {
  switch (feel.kindOf(value)) {
    case 'null':
      return { k: 'null' };
    case 'boolean':
      return { k: 'boolean', b: value };
    case 'string':
      return { k: 'string', s: value };
    case 'number':
      return { k: 'number', decimal: value.decimal };
    case 'date':
      return { k: 'date', s: feel.toFeelString(value) };
    case 'time':
      return { k: 'time', s: feel.toFeelString(value) };
    case 'dateTime':
      return { k: 'dateTime', s: feel.toFeelString(value) };
    case 'daysTimeDuration':
    case 'yearsMonthsDuration':
      return { k: 'duration', s: feel.toFeelString(value) };
    case 'list':
      return { k: 'list', items: value.items.map(toActual) };
    case 'context':
      return { k: 'context', entries: [...value.entries].map(([k, v]) => [k, toActual(v)]) };
    default:
      return { k: 'opaque', description: feel.literal(value) };
  }
}

export function createFeelSliceEvaluator() {
  return {
    name: 'rice-flow-feel',
    version: feel.feelIdentity.version,
    fromTck,
    toActual,
    evaluate(expression, scope) {
      const names = [...scope.keys()];
      const key = JSON.stringify([names, expression]);
      let program = programs.get(key);
      if (program === undefined) {
        program = evaluator.compileExpression(expression, names);
        programs.set(key, program);
      }
      if (program.kind === 'diagnostics') return { value: null, errors: program.diagnostics.map((d) => `${d.code}: ${d.message}`) };
      const result = evaluator.evaluate(program, {
        variables: feel.context(scope),
        now: NOW,
        limits: feel.DEFAULT_LIMITS,
        externalFunctions: feel.javaLangRegistry,
      });
      const errors = [...result.warnings, ...(result.failure ? [result.failure] : [])].map((w) => `${w.code}: ${w.message}`);
      return errors.length > 0 ? { value: result.value, errors } : { value: result.value };
    },
  };
}
