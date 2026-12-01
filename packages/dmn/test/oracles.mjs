// Development-only differential oracles (ADR 0001: dmn-elements and Floken are oracles, never runtime dependencies),
// as TckEngine adapters for the shared harness, so the differential uses the same corpus, selection and comparison.
// The dmn-elements adapter follows that project's own TCK runner (scripts/tck/run.js, MIT,
// https://github.com/zerodep/dmn-elements): input values are converted through FEEL, imports resolve within the test
// directory, and a thrown DecisionError counts as an error result.
import { evaluateDecision, indexModel, readDmn } from '@floken-io/dmn';
import { Context, Definition, Environment, Expressions } from 'dmn-elements';
import { alignDmnNamespaces, dmn } from 'dmn-elements/dmn-moddle';
import { DmnModdle } from 'dmn-moddle';
import { FeelDate, FeelDateTime, FeelDuration, FeelTime } from 'feelin';

const NUMBER = /^(decimal|double|float|integer|int|long|short|byte)$/;
const TEMPORAL = { date: 'date', time: 'time', dateTime: 'date and time', duration: 'duration' };

/** A TCK value as a plain JavaScript value; temporal values stay `{ $temporal, text }` for the adapter to convert. */
function plain(value) {
  switch (value.k) {
    case 'null':
      return null;
    case 'list':
      return value.items.map(plain);
    case 'context':
      return Object.fromEntries(value.entries.map(([k, v]) => [k, plain(v)]));
    default: {
      const s = value.s.trim();
      if (NUMBER.test(value.t)) return s === 'INF' ? Infinity : s === '-INF' ? -Infinity : Number(s);
      if (value.t === 'boolean') return s === 'true';
      if (TEMPORAL[value.t] || value.t === 'dayTimeDuration' || value.t === 'yearMonthDuration') return { $temporal: TEMPORAL[value.t] ?? 'duration', text: s };
      return value.s;
    }
  }
}

function mapTemporal(value, convert) {
  if (Array.isArray(value)) return value.map((v) => mapTemporal(v, convert));
  if (value && typeof value === 'object') {
    if (value.$temporal) return convert(value);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTemporal(v, convert)]));
  }
  return value;
}

/** A JavaScript result (feelin or Floken values) as a TckActual. */
function actual(value) {
  if (value === null || value === undefined) return { k: 'null' };
  if (typeof value === 'boolean') return { k: 'boolean', b: value };
  if (typeof value === 'string') return { k: 'string', s: value };
  if (typeof value === 'number') return Number.isFinite(value) ? { k: 'number', decimal: String(value) } : { k: 'null' };
  if (typeof value === 'bigint') return { k: 'number', decimal: value.toString() };
  if (Array.isArray(value)) return { k: 'list', items: value.map(actual) };
  if (value instanceof FeelDate) return { k: 'date', s: value.toString() };
  if (value instanceof FeelTime) return { k: 'time', s: value.toString() };
  if (value instanceof FeelDateTime) return { k: 'dateTime', s: value.toString() };
  if (value instanceof FeelDuration) return { k: 'duration', s: value.toString() };
  if (typeof value === 'function') return { k: 'opaque', description: 'function' };
  if (typeof value === 'object') {
    const name = value.constructor?.name ?? '';
    if (typeof value.toFixed === 'function' && typeof value.plus === 'function') return { k: 'number', decimal: value.toString() };
    if (/PlainDateTime|ZonedDateTime|DateTime/.test(name)) return { k: 'dateTime', s: value.toString() };
    if (/PlainDate|Date$/.test(name)) return { k: 'date', s: value.toString() };
    if (/PlainTime|Time$/.test(name)) return { k: 'time', s: value.toString() };
    if (/Duration/.test(name)) return { k: 'duration', s: value.toString() };
    if (Object.getPrototypeOf(value) === Object.prototype) return { k: 'context', entries: Object.entries(value).map(([k, v]) => [k, actual(v)]) };
    return { k: 'opaque', description: name || 'object' };
  }
  return { k: 'opaque', description: typeof value };
}

/** dmn-elements 0.4.1 over feelin 8.2.2. */
export function dmnElementsEngine() {
  const feel = new Expressions();
  return {
    name: 'dmn-elements',
    version: '0.4.1',
    async load(input) {
      const models = new Map();
      for (const source of input.models) {
        const { rootElement } = await new DmnModdle({ dmn }).fromXML(alignDmnNamespaces(source.xml));
        models.set(source.fileName, rootElement);
      }
      return { models, main: models.get(input.mainModel.fileName) };
    },
    async evaluate({ models, main }, testCase) {
      const byNs = new Map([...models.values()].map((m) => [m.namespace, m]));
      const input = {};
      for (const node of testCase.inputs) {
        input[node.name] = mapTemporal(plain(node.value), (t) => feel.resolveExpression(`${t.$temporal}(raw)`, { raw: t.text }));
      }
      const results = {};
      for (const node of testCase.results) {
        const targetName = testCase.invocableName ?? node.name;
        const target = (main.drgElement ?? []).find((e) => e.name === targetName);
        if (!target) {
          results[node.name] = { value: { k: 'null' }, errors: [`${targetName} not found`] };
          continue;
        }
        const environment = new Environment({
          settings: {
            validateResult: true,
            resolveImport(importDef) {
              const imported = byNs.get(importDef.namespace);
              if (!imported) throw new Error(`import ${importDef.namespace} not in the test directory`);
              return imported;
            },
          },
        });
        try {
          let value = await new Definition(new Context(main, environment)).evaluate(target.id, input);
          if (testCase.invocableName && testCase.invocableName !== node.name && value && typeof value === 'object' && node.name in value) value = value[node.name];
          results[node.name] = { value: actual(value) };
        } catch (error) {
          results[node.name] = { value: { k: 'null' }, errors: [String(error.message ?? error)] };
        }
      }
      return { status: 'evaluated', results };
    },
  };
}

/** Floken @floken-io/dmn 0.0.3. */
export function flokenEngine() {
  return {
    name: 'floken',
    version: '0.0.3',
    load(input) {
      // Parse and index once per test directory; decide() would re-read the XML per call.
      const { definitions } = readDmn(input.mainModel.xml);
      return { definitions, index: indexModel(definitions) };
    },
    evaluate({ definitions, index }, testCase) {
      const input = {};
      for (const node of testCase.inputs) input[node.name] = mapTemporal(plain(node.value), (t) => t.text);
      const results = {};
      for (const node of testCase.results) {
        try {
          const r = evaluateDecision(definitions, testCase.invocableName ?? node.name, input, { index });
          let value = r.value;
          if (testCase.invocableName && testCase.invocableName !== node.name && value && typeof value === 'object' && node.name in value) value = value[node.name];
          const errors = (r.diagnostics ?? []).filter((d) => d.severity === 'error').map((d) => `${d.code}: ${d.message}`);
          results[node.name] = { value: actual(value), ...(errors.length > 0 ? { errors } : {}) };
        } catch (error) {
          results[node.name] = { value: { k: 'null' }, errors: [String(error.message ?? error)] };
        }
      }
      return { status: 'evaluated', results };
    },
  };
}
