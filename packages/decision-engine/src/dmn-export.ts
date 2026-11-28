// Deterministic DMN 1.5 XML generation from a validated bounded release.
//
// Two encodings:
//  - 'interchange' (default): the profile's dmn.xml-interchange form. It carries exactly what DMN 1.5 can
//    express and importDmnXml reads back with the same behavior; a release using semantics that DMN XML
//    cannot carry (optional, nullable or non-hold unknown routes, money, time zones) is refused with a
//    stable code instead of being flattened.
//  - 'engine': the private form handed to a guarded third-party engine after the owned fact boundary has
//    already enforced those semantics (money as minor units of the column currency, zones as strings).
// Decision ids are kept; FEEL names are generated (decision_<n>) so references are always FEEL-safe.
import { DMN15_FEEL_NS, DMN15_MODEL_NS } from './profile.js';
import type { BoundedRelease, Cell, DecisionTable, FieldType, InputDecl, Operand, Positive, ScalarKind, Value } from './types.js';

export interface ExportOptions {
  readonly encoding?: 'interchange' | 'engine';
}

export interface ExportResult {
  readonly xml: string;
  /** Generated FEEL name per decision id. */
  readonly decisionNames: ReadonlyMap<string, string>;
  /** Currency of each money output with literal values, keyed by decision id then output name (engine encoding). */
  readonly outputCurrencies: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

export class ExportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const xmlText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlAttr = (text: string) => xmlText(text).replace(/"/g, '&quot;');

function typeRef(kind: ScalarKind, engine: boolean): string {
  switch (kind) {
    case 'boolean':
      return 'boolean';
    case 'string':
    case 'enum':
      return 'string';
    case 'integer':
      return 'number';
    case 'local-date':
      return 'date';
    case 'instant':
      return 'date and time';
    case 'time-zone':
      if (!engine) throw new ExportError('export.time-zone', 'DMN XML has no time-zone type; the zone check would be lost');
      return 'string';
    case 'money':
      if (!engine) throw new ExportError('export.money-unsupported', 'Money has no DMN interchange type; only the engine encoding (minor units) exists');
      return 'number';
  }
}

function literal(value: Value, engine: boolean): string {
  switch (value.t) {
    case 'null':
      return 'null';
    case 'boolean':
      return String(value.v);
    case 'string':
      return `"${value.v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
    case 'integer':
      return value.v.toString();
    case 'local-date':
      return `date("${value.v}")`;
    case 'instant':
      return `date and time("${value.iso}")`;
    case 'money':
      if (!engine) throw new ExportError('export.money-unsupported', 'Money literals have no DMN interchange form');
      return value.minor.toString();
  }
}

/** Generates DMN 1.5 XML for a release, or throws ExportError naming the semantics XML cannot carry. */
export function exportDmnXml(release: BoundedRelease, options: ExportOptions = {}): ExportResult {
  const engine = options.encoding === 'engine';
  if (!engine) {
    for (const input of release.inputs) {
      if (!input.required || input.nullable || input.unknown !== 'hold') {
        throw new ExportError('export.input-declaration', `Input ${input.name} declares required/nullable/unknown semantics that DMN XML cannot carry`);
      }
    }
  }
  const decisionNames = new Map(release.order.map((id, index) => [id, `decision_${index}`]));
  const tables = new Map(release.decisions.map((d) => [d.id, d]));
  const inputs = new Map(release.inputs.map((input) => [input.name, input]));
  const operand = (o: Operand): string => {
    if (o.kind === 'literal') return literal(o.value, engine);
    const ref = o.ref;
    if (ref.kind === 'input') return (inputs.get(ref.input) as InputDecl).path.join('.');
    const name = decisionNames.get(ref.decision) as string;
    const dependency = tables.get(ref.decision) as DecisionTable;
    // Interchange: a scalar-result decision's value is its only output, any other decision's value is a
    // context. Engine encoding: every single-output decision is scalar (the measured candidate collapses a
    // single-output table with a structured variable type to null, so the guard never hands it one).
    const scalar = engine ? dependency.outputs.length === 1 : dependency.scalarResult;
    return scalar ? name : `${name}.${ref.output ?? (dependency.outputs[0] as { name: string }).name}`;
  };
  const positive = (test: Positive): string => {
    if (test.op === 'range') return `${(test.lowClosed ? '[' : '(') + operand(test.low)}..${operand(test.high)}${test.highClosed ? ']' : ')'}`;
    if (test.op === 'eq') return operand(test.operand);
    return `${{ lt: '<', le: '<=', gt: '>', ge: '>=' }[test.op]} ${operand(test.operand)}`;
  };
  const cell = (c: Cell): string => {
    if (c.kind === 'any') return '-';
    const list = c.tests.map(positive).join(', ');
    return c.negated ? `not(${list})` : list;
  };
  // Closed string sets (enum allowedValues, inputValues, outputValues) are emitted, never dropped.
  const valueSet = (allowed: ReadonlyArray<string>) => `<text>${xmlText(allowed.map((v) => literal({ t: 'string', v }, engine)).join(','))}</text>`;
  const allowedValues = (type: FieldType) => (type.allowed === undefined ? '' : `<allowedValues>${valueSet(type.allowed)}</allowedValues>`);

  // Item definitions for structured inputs (shared first path segment).
  interface Tree {
    children: Map<string, Tree>;
    type?: FieldType;
  }
  const roots = new Map<string, Tree>();
  for (const input of release.inputs) {
    const [head, ...rest] = input.path as [string, ...string[]];
    let node: Tree | undefined = roots.get(head);
    if (node === undefined) {
      node = { children: new Map() };
      roots.set(head, node);
    }
    for (const segment of rest) {
      let next: Tree | undefined = node.children.get(segment);
      if (next === undefined) {
        next = { children: new Map() };
        node.children.set(segment, next);
      }
      node = next;
    }
    node.type = input.type;
  }
  const items: string[] = [];
  const component = (name: string, node: Tree, indent: string): string => {
    if (node.type !== undefined)
      return `${indent}<itemComponent name="${xmlAttr(name)}"><typeRef>${xmlText(typeRef(node.type.kind, engine))}</typeRef>${allowedValues(node.type)}</itemComponent>`;
    return `${indent}<itemComponent name="${xmlAttr(name)}">\n${[...node.children].map(([k, v]) => component(k, v, `${indent}  `)).join('\n')}\n${indent}</itemComponent>`;
  };
  const inputTypeName = (name: string, node: Tree): string => {
    const itemName = `tInput_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
    if (node.type !== undefined && node.type.allowed === undefined) return typeRef(node.type.kind, engine);
    if (node.type !== undefined) {
      items.push(`  <itemDefinition name="${xmlAttr(itemName)}"><typeRef>${xmlText(typeRef(node.type.kind, engine))}</typeRef>${allowedValues(node.type)}</itemDefinition>`);
      return itemName;
    }
    items.push(`  <itemDefinition name="${xmlAttr(itemName)}">\n${[...node.children].map(([k, v]) => component(k, v, '    ')).join('\n')}\n  </itemDefinition>`);
    return itemName;
  };
  const inputData = [...roots].map(
    ([name, node], index) =>
      `  <inputData id="_input_${index}" name="${xmlAttr(name)}"><variable name="${xmlAttr(name)}" typeRef="${xmlAttr(inputTypeName(name, node))}"/></inputData>`,
  );
  const inputIds = new Map([...roots.keys()].map((name, index) => [name, `_input_${index}`]));

  const outputCurrencies = new Map<string, Map<string, string>>();
  const decisions = release.order.map((id) => {
    const table = tables.get(id);
    if (table === undefined) throw new ExportError('export.missing-decision', `Unknown decision ${id}`);
    const name = decisionNames.get(id) as string;
    const currencies = new Map<string, string>();
    table.outputs.forEach((column, index) => {
      if (column.type.kind !== 'money') return;
      const found = new Set<string>();
      for (const values of [...table.rules.map((r) => r.outputs), ...(table.defaults ? [table.defaults] : [])]) {
        const o = values[index] as Operand;
        if (o.kind === 'literal' && o.value.t === 'money') found.add(o.value.currency);
      }
      if (found.size > 1) throw new ExportError('export.money-mixed-currency', `Money output ${column.name} mixes currencies`);
      if (found.size === 1) currencies.set(column.name, [...found][0] as string);
    });
    outputCurrencies.set(id, currencies);
    const usedInputs = new Set<string>();
    const usedDecisions = new Set<string>(table.requires);
    const note = (o: Operand) => {
      if (o.kind !== 'ref') return;
      if (o.ref.kind === 'input') usedInputs.add((inputs.get(o.ref.input) as InputDecl).path[0] as string);
      else usedDecisions.add(o.ref.decision);
    };
    for (const c of table.columns) note({ kind: 'ref', ref: c.ref });
    for (const rule of table.rules) {
      rule.outputs.forEach(note);
      for (const c of rule.cells)
        if (c.kind === 'tests')
          for (const t of c.tests) {
            if (t.op === 'range') {
              note(t.low);
              note(t.high);
            } else note(t.operand);
          }
    }
    table.defaults?.forEach(note);
    const requirements = [
      ...[...usedInputs].map((inputName) => `    <informationRequirement><requiredInput href="#${inputIds.get(inputName)}"/></informationRequirement>`),
      ...[...usedDecisions].map((dep) => `    <informationRequirement><requiredDecision href="#${xmlAttr(dep)}"/></informationRequirement>`),
    ];
    // Scalar-result decisions have a scalar variable type; context-result decisions a structure listing the outputs.
    let variableType = '';
    if (engine) {
      // Engine encoding: scalar variable type for single-output tables, none for multi-output tables (K1 guard).
      if (table.outputs.length === 1) variableType = ` typeRef="${xmlAttr(typeRef((table.outputs[0] as { type: FieldType }).type.kind, engine))}"`;
    } else if (table.scalarResult) {
      variableType = ` typeRef="${xmlAttr(typeRef((table.outputs[0] as { type: FieldType }).type.kind, engine))}"`;
    } else {
      const itemName = `tDecision_${name}`;
      items.push(
        `  <itemDefinition name="${xmlAttr(itemName)}">${table.outputs.map((o) => `<itemComponent name="${xmlAttr(o.name)}"><typeRef>${xmlText(typeRef(o.type.kind, engine))}</typeRef>${allowedValues(o.type)}</itemComponent>`).join('')}</itemDefinition>`,
      );
      variableType = ` typeRef="${xmlAttr(itemName)}"`;
    }
    const columns = table.columns.map((column, index) => {
      const expression = operand({ kind: 'ref', ref: column.ref });
      return `      <input id="_${name}_in${index}"><inputExpression typeRef="${xmlAttr(typeRef(column.type.kind, engine))}"><text>${xmlText(expression)}</text></inputExpression>${column.type.allowed === undefined ? '' : `<inputValues>${valueSet(column.type.allowed)}</inputValues>`}</input>`;
    });
    const outputs = table.outputs.map((column, index) => {
      const outputValues = column.type.allowed === undefined ? '' : `<outputValues>${valueSet(column.type.allowed)}</outputValues>`;
      const defaultEntry = table.defaults === null ? '' : `<defaultOutputEntry><text>${xmlText(operand(table.defaults[index] as Operand))}</text></defaultOutputEntry>`;
      return `      <output id="_${name}_out${index}" name="${xmlAttr(column.name)}" typeRef="${xmlAttr(typeRef(column.type.kind, engine))}">${outputValues}${defaultEntry}</output>`;
    });
    const rules = table.rules.map(
      (rule) =>
        '      <rule id="' +
        xmlAttr(rule.id) +
        '">' +
        rule.cells.map((c) => `<inputEntry><text>${xmlText(cell(c))}</text></inputEntry>`).join('') +
        rule.outputs.map((o) => `<outputEntry><text>${xmlText(operand(o))}</text></outputEntry>`).join('') +
        '</rule>',
    );
    return (
      '  <decision id="' +
      xmlAttr(id) +
      '" name="' +
      name +
      '">\n    <variable name="' +
      name +
      '"' +
      variableType +
      '/>\n' +
      requirements.join('\n') +
      (requirements.length ? '\n' : '') +
      '    <decisionTable id="_' +
      name +
      '_table" hitPolicy="' +
      table.hitPolicy +
      '">\n' +
      [...columns, ...outputs, ...rules].join('\n') +
      '\n    </decisionTable>\n  </decision>'
    );
  });
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<definitions xmlns="' +
    DMN15_MODEL_NS +
    '" id="' +
    xmlAttr(release.modelId) +
    '" name="' +
    xmlAttr(release.modelId) +
    '" namespace="https://rice-flow.invalid/decision/' +
    encodeURIComponent(release.modelId) +
    '" expressionLanguage="' +
    DMN15_FEEL_NS +
    '" typeLanguage="' +
    DMN15_FEEL_NS +
    '">\n' +
    [...items, ...inputData, ...decisions].join('\n') +
    '\n</definitions>\n';
  return { xml, decisionNames, outputCurrencies };
}
