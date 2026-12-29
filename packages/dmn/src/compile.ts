// Compiles DmnDefinitions (the main model and its imports) into a CompiledDmn: every FEEL source precompiled with the
// names in scope at that point, item definitions turned into FEEL types with their constraints, and every DRG
// reference resolved to a namespace and id. Syntax errors stay in the compiled form as errors of their expression, so
// the rest of a model still evaluates (and the erroneous expression evaluates to null with that error).
import type { FeelEvaluator, FeelProgram, FeelType } from '@moabualruz/rice-flow-feel';
import type { DmnDecisionTable, DmnDefinitions, DmnDrgElement, DmnExpression, DmnHref, DmnItemDefinition } from '@moabualruz/rice-flow-interchange/dmn/types';
import { canonicalJson, sha256Hex } from '@moabualruz/rice-flow-model';
import { itemKey, parseTypeRef } from './typeref.js';
import type { CompiledDmn, CompiledElement, CompiledExpression, CompiledModel, CompiledType, DmnDiagnostic, DmnDiagnostics, ElementRef } from './types.js';

/** Problems that make a model unevaluable; the others surface as evaluation errors of the element concerned. */
const FATAL = new Set(['dmn.missing-import', 'dmn.unknown-reference', 'dmn.rule-arity']);

const HIT_POLICIES: ReadonlySet<string> = new Set(['UNIQUE', 'FIRST', 'PRIORITY', 'ANY', 'COLLECT', 'RULE ORDER', 'OUTPUT ORDER']);
const AGGREGATIONS: ReadonlySet<string> = new Set(['SUM', 'COUNT', 'MIN', 'MAX']);

const DMN_IMPORT_TYPES = /^https?:\/\/www\.omg\.org\/spec\/DMN\/\d+\/(MODEL|\d+)\/?$/;

interface ModelContext {
  readonly defs: DmnDefinitions;
  /** DMN imports as prefix and namespace; several imports may share the empty prefix. */
  readonly prefixes: readonly (readonly [string, string])[];
  readonly diagnostics: DmnDiagnostic[];
}

export function compileDmn(feel: FeelEvaluator, main: DmnDefinitions, imports: readonly DmnDefinitions[]): CompiledDmn | DmnDiagnostics {
  // Only the models the main model reaches through DMN imports take part; other supplied models are ignored.
  const supplied = new Map<string, DmnDefinitions>();
  for (const defs of imports) supplied.set(defs.namespace, defs);
  supplied.set(main.namespace, main);
  const all = new Map<string, DmnDefinitions>();
  const pending = [main];
  while (pending.length > 0) {
    const defs = pending.pop() as DmnDefinitions;
    if (all.has(defs.namespace)) continue;
    all.set(defs.namespace, defs);
    for (const imp of defs.imports) {
      const target = DMN_IMPORT_TYPES.test(imp.importType) ? supplied.get(imp.namespace) : undefined;
      if (target) pending.push(target);
    }
  }
  const diagnostics: DmnDiagnostic[] = [];
  const contexts = new Map<string, ModelContext>();
  for (const defs of all.values()) {
    const prefixes: [string, string][] = [];
    for (const imp of defs.imports) {
      if (!DMN_IMPORT_TYPES.test(imp.importType)) continue;
      if (!all.has(imp.namespace)) {
        diagnostics.push({ code: 'dmn.missing-import', message: `import ${imp.name} (${imp.namespace}) is not supplied`, namespace: defs.namespace });
        continue;
      }
      prefixes.push([imp.name, imp.namespace]);
    }
    contexts.set(defs.namespace, { defs, prefixes, diagnostics });
  }
  if (diagnostics.length > 0) return { kind: 'diagnostics', diagnostics };

  const models: Record<string, CompiledModel> = {};
  for (const ctx of contexts.values()) models[ctx.defs.namespace] = new ModelCompiler(feel, ctx, contexts).compile();
  const fatal = diagnostics.filter((d) => FATAL.has(d.code));
  if (fatal.length > 0) return { kind: 'diagnostics', diagnostics: fatal };
  const sources = [...all.values()].sort((a, b) => (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0));
  return {
    kind: 'compiledDmn',
    format: 'rice-flow.dmn-compiled/1',
    sha256: sha256Hex(canonicalJson({ main: main.namespace, models: sources })),
    namespace: main.namespace,
    evaluator: feel.identity,
    models,
  };
}

class ModelCompiler {
  private readonly types: Record<string, CompiledType> = {};
  private readonly elements: Record<string, CompiledElement> = {};
  private readonly byName: Record<string, string> = {};
  private readonly ns: string;

  constructor(
    private readonly feel: FeelEvaluator,
    private readonly ctx: ModelContext,
    private readonly all: ReadonlyMap<string, ModelContext>,
  ) {
    this.ns = ctx.defs.namespace;
  }

  compile(): CompiledModel {
    for (const item of this.ctx.defs.itemDefinitions) this.itemDefinition(item, [item.name]);
    for (const element of this.ctx.defs.drgElements) {
      if (element.kind === 'knowledgeSource') continue;
      const id = element.id ?? element.name;
      this.byName[element.name] = id;
      this.elements[id] = this.element(element, id);
    }
    return {
      namespace: this.ns,
      name: this.ctx.defs.name,
      imports: [...this.ctx.prefixes].map(([prefix, namespace]) => ({ prefix, namespace })),
      types: this.types,
      elements: this.elements,
      byName: this.byName,
    };
  }

  private problem(code: string, message: string, element?: string): void {
    this.ctx.diagnostics.push({ code, message, namespace: this.ns, ...(element ? { element } : {}) });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Types.

  /** The registry key of an item definition name as written in this model (`tPerson` or `prefix.tPerson`). */
  resolveTypeName = (name: string): string | undefined => {
    if (this.ctx.defs.itemDefinitions.some((d) => d.name === name)) return itemKey(this.ns, name);
    for (const [prefix, target] of this.ctx.prefixes) {
      if (prefix === '' && this.all.get(target)?.defs.itemDefinitions.some((d) => d.name === name)) return itemKey(target, name);
    }
    const dot = name.indexOf('.');
    if (dot > 0) {
      const target = this.ctx.prefixes.find(([prefix]) => prefix === name.slice(0, dot))?.[1];
      const rest = name.slice(dot + 1);
      if (target !== undefined && this.all.get(target)?.defs.itemDefinitions.some((d) => d.name === rest)) return itemKey(target, rest);
    }
    return undefined;
  };

  private typeRef(text: string | undefined): FeelType | undefined {
    if (text === undefined) return undefined;
    return parseTypeRef(text, this.resolveTypeName);
  }

  private itemDefinition(item: DmnItemDefinition, path: string[]): string {
    const key = itemKey(this.ns, ...path);
    let base: FeelType;
    if (item.functionItem) {
      base = {
        kind: 'function',
        parameters: item.functionItem.parameters.map((p) => this.typeRef(p.typeRef) ?? { kind: 'any' }),
        result: this.typeRef(item.functionItem.outputTypeRef) ?? { kind: 'any' },
      };
    } else if (item.itemComponents.length > 0) {
      base = {
        kind: 'context',
        fields: item.itemComponents.map((c) => {
          const componentKey = this.itemDefinition(c, [...path, c.name]);
          return { name: c.name, type: { kind: 'named', name: componentKey } };
        }),
      };
    } else {
      const resolved = item.typeRef === undefined ? { kind: 'any' as const } : this.typeRef(item.typeRef);
      if (resolved === undefined) this.problem('dmn.unknown-type', `item definition ${item.name} has unknown typeRef ${item.typeRef}`, item.name);
      base = resolved ?? { kind: 'any' };
    }
    const unary = (text: string | undefined) => {
      if (text === undefined) return undefined;
      const program = this.feel.compileUnaryTests(text, []);
      if (program.kind === 'diagnostics') {
        this.problem('feel.syntax', `item definition ${item.name}: ${program.diagnostics[0].message}`, item.name);
        return undefined;
      }
      return program;
    };
    const allowedValues = unary(item.allowedValues?.text);
    const typeConstraint = unary(item.typeConstraint?.text);
    this.types[key] = {
      type: item.isCollection ? { kind: 'list', item: base } : base,
      ...(allowedValues ? { allowedValues } : {}),
      ...(typeConstraint ? { typeConstraint } : {}),
      ...(item.isCollection ? { collection: true } : {}),
      ...(base.kind === 'named' ? { base: base.name } : {}),
    };
    return key;
  }

  // -------------------------------------------------------------------------------------------------------------
  // DRG elements.

  /** Resolves an href to a namespace and id. */
  private ref(href: DmnHref): ElementRef | undefined {
    const hash = href.href.indexOf('#');
    const namespace = hash <= 0 ? this.ns : href.href.slice(0, hash);
    const id = href.href.slice(hash + 1);
    const target = this.all.get(namespace);
    if (!target || !target.defs.drgElements.some((e) => (e.id ?? e.name) === id)) {
      this.problem('dmn.unknown-reference', `unresolved reference ${href.href}`);
      return undefined;
    }
    return { namespace, id };
  }

  private refs(hrefs: readonly (DmnHref | undefined)[]): ElementRef[] {
    const out: ElementRef[] = [];
    for (const href of hrefs) {
      if (!href) continue;
      const r = this.ref(href);
      if (r) out.push(r);
    }
    return out;
  }

  /** The name a referenced element has in this model's scope: its name, or the import prefix for imported elements. */
  private scopeName(ref: ElementRef): string | undefined {
    if (ref.namespace === this.ns) return this.all.get(ref.namespace)?.defs.drgElements.find((e) => (e.id ?? e.name) === ref.id)?.name;
    for (const [prefix, namespace] of this.ctx.prefixes) {
      if (namespace !== ref.namespace) continue;
      // An import without a name brings its elements into scope unprefixed
      return prefix === '' ? this.all.get(ref.namespace)?.defs.drgElements.find((e) => (e.id ?? e.name) === ref.id)?.name : prefix;
    }
    return undefined;
  }

  /** Scope names (imported elements are reached as a path from their import prefix, so only the prefix is a name). */
  private namesOf(refs: readonly ElementRef[]): string[] {
    const names = new Set<string>();
    for (const r of refs) {
      const name = this.scopeName(r);
      if (name !== undefined && name !== '') names.add(name);
    }
    return [...names];
  }

  private element(element: Exclude<DmnDrgElement, { kind: 'knowledgeSource' }>, id: string): CompiledElement {
    const typeRef = element.variable?.typeRef;
    const typed = typeRef === undefined ? {} : { typeRef };
    switch (element.kind) {
      case 'inputData':
        return { kind: 'inputData', id, name: element.name, ...typed };
      case 'decision': {
        const requires = this.refs(element.informationRequirements.flatMap((r) => [r.requiredDecision, r.requiredInput]));
        const knowledge = this.refs(element.knowledgeRequirements.map((r) => r.requiredKnowledge));
        const names = [...this.namesOf(requires), ...this.namesOf(knowledge), ...this.ctx.prefixes.map(([p]) => p).filter((p) => p !== '')];
        const logic = element.decisionLogic ? this.expression(element.decisionLogic, names) : undefined;
        return { kind: 'decision', id, name: element.name, ...typed, requires, knowledge, ...(logic ? { logic } : {}) };
      }
      case 'businessKnowledgeModel': {
        const knowledge = this.refs(element.knowledgeRequirements.map((r) => r.requiredKnowledge));
        const names = [...this.namesOf(knowledge), ...this.ctx.prefixes.map(([p]) => p).filter((p) => p !== '')];
        const logic = element.encapsulatedLogic ? this.expression(element.encapsulatedLogic, names) : undefined;
        return { kind: 'businessKnowledgeModel', id, name: element.name, ...typed, knowledge, ...(logic ? { logic } : {}) };
      }
      case 'decisionService':
        return {
          kind: 'decisionService',
          id,
          name: element.name,
          ...typed,
          outputs: this.refs(element.outputDecisions),
          encapsulated: this.refs(element.encapsulatedDecisions),
          inputDecisions: this.refs(element.inputDecisions),
          inputData: this.refs(element.inputData),
        };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Boxed expressions.

  private program(kind: 'expression' | 'unaryTests', text: string, names: readonly string[]): FeelProgram | { error: string } {
    const program = kind === 'expression' ? this.feel.compileExpression(text, names) : this.feel.compileUnaryTests(text, names);
    return program.kind === 'diagnostics' ? { error: `${program.diagnostics[0].code}: ${program.diagnostics[0].message}` } : program;
  }

  private literal(text: string | undefined, names: readonly string[], typeRef?: string): CompiledExpression {
    const typed = typeRef === undefined ? {} : { typeRef };
    if (text === undefined || text.trim() === '') return { kind: 'literal', ...typed };
    const p = this.program('expression', text, names);
    return 'error' in p ? { kind: 'literal', ...typed, error: p.error } : { kind: 'literal', ...typed, program: p };
  }

  expression(expr: DmnExpression, names: readonly string[]): CompiledExpression {
    const typed = expr.typeRef === undefined ? {} : { typeRef: expr.typeRef };
    switch (expr.kind) {
      case 'literalExpression':
        if (expr.importedValues) return { kind: 'literal', ...typed, error: 'dmn.unsupported: imported values' };
        return this.literal(expr.text, names, expr.typeRef);
      case 'context': {
        const scope = [...names];
        const entries = expr.contextEntries.map((entry) => {
          const value = entry.value ? this.expression(entry.value, scope) : undefined;
          const name = entry.variable?.name;
          if (name !== undefined) scope.push(name);
          return {
            ...(name !== undefined ? { name } : {}),
            ...(entry.variable?.typeRef !== undefined ? { typeRef: entry.variable.typeRef } : {}),
            ...(value ? { value } : {}),
          };
        });
        return { kind: 'context', ...typed, entries };
      }
      case 'decisionTable':
        return this.decisionTable(expr, names);
      case 'invocation':
        return {
          kind: 'invocation',
          ...typed,
          ...(expr.calledFunction ? { function: this.expression(expr.calledFunction, names) } : {}),
          bindings: expr.bindings.map((b) => ({ name: b.parameter.name, ...(b.bindingFormula ? { value: this.expression(b.bindingFormula, names) } : {}) })),
        };
      case 'list':
        return { kind: 'list', ...typed, items: expr.elements.map((e) => this.expression(e, names)) };
      case 'relation':
        return {
          kind: 'relation',
          ...typed,
          columns: expr.columns.map((c) => c.name),
          rows: expr.rows.map((row) => row.elements.map((e) => this.expression(e, names))),
        };
      case 'functionDefinition': {
        const parameters = expr.formalParameters.map((p) => ({ name: p.name, ...(p.typeRef !== undefined ? { typeRef: p.typeRef } : {}) }));
        const inner = [...names, ...parameters.map((p) => p.name)];
        return {
          kind: 'function',
          ...typed,
          functionKind: expr.functionKind ?? 'FEEL',
          parameters,
          ...(expr.body ? { body: this.expression(expr.body, inner) } : {}),
        };
      }
      case 'conditional':
        return {
          kind: 'conditional',
          ...typed,
          if: this.expression(expr.if.expression, names),
          then: this.expression(expr.then.expression, names),
          else: this.expression(expr.else.expression, names),
        };
      case 'filter':
        return {
          kind: 'filter',
          ...typed,
          in: this.expression(expr.in.expression, names),
          match: this.expression(expr.match.expression, [...names, 'item']),
        };
      case 'for': {
        const variable = expr.iteratorVariable ?? 'item';
        return {
          kind: 'for',
          ...typed,
          variable,
          in: this.expression(expr.in.expression, names),
          return: this.expression(expr.return.expression, [...names, variable, 'partial']),
        };
      }
      default: {
        const variable = expr.iteratorVariable ?? 'item';
        return {
          kind: expr.kind,
          ...typed,
          variable,
          in: this.expression(expr.in.expression, names),
          satisfies: this.expression(expr.satisfies.expression, [...names, variable]),
        };
      }
    }
  }

  /** A table that cannot be read completely decides nothing: it is null with an error, never an answer of its readable part. */
  private decisionTable(table: DmnDecisionTable, names: readonly string[]): CompiledExpression {
    for (const [index, rule] of table.rules.entries()) {
      if (rule.inputEntries.length !== table.inputs.length || rule.outputEntries.length !== table.outputs.length) {
        const id = rule.id ?? String(index + 1);
        this.problem(
          'dmn.rule-arity',
          `rule ${id} requires ${table.inputs.length} input and ${table.outputs.length} output entries, found ${rule.inputEntries.length} and ${rule.outputEntries.length}`,
          id,
        );
      }
    }
    const typed = table.typeRef === undefined ? {} : { typeRef: table.typeRef };
    const failed = (reason: string): CompiledExpression => ({ kind: 'literal', ...typed, error: `decision table: ${reason}` });
    // A model from a file can carry any text here, whatever the types say.
    const hitPolicy = table.hitPolicy ?? 'UNIQUE';
    if (!HIT_POLICIES.has(hitPolicy)) return failed(`unknown hit policy ${hitPolicy}`);
    if (table.aggregation && !AGGREGATIONS.has(table.aggregation)) return failed(`unknown aggregation ${table.aggregation}`);
    let unreadable: string | undefined;
    const unary = (text: string | undefined, where: string): FeelProgram | undefined => {
      if (text === undefined || text.trim() === '' || text.trim() === '-') return undefined;
      const program = this.program('unaryTests', text, names);
      if (!('error' in program)) return program;
      unreadable ??= `${where}: ${program.error}`;
      return undefined;
    };
    const inputs = table.inputs.map((input, i) => {
      const allowedValues = unary(input.inputValues?.text, `values of input ${i + 1}`);
      const typeRef = input.inputExpression?.typeRef;
      return {
        ...(input.inputExpression ? { expression: this.literal(input.inputExpression.text, names) } : {}),
        ...(allowedValues ? { allowedValues } : {}),
        ...(typeRef !== undefined ? { typeRef } : {}),
      };
    });
    const outputs = table.outputs.map((output, i) => {
      const allowedValues = unary(output.outputValues?.text, `values of output ${i + 1}`);
      const priorities = output.outputValues ? this.program('expression', `[${output.outputValues.text}]`, names) : undefined;
      return {
        ...(output.name !== undefined ? { name: output.name } : {}),
        ...(output.typeRef !== undefined ? { typeRef: output.typeRef } : {}),
        ...(allowedValues ? { allowedValues } : {}),
        ...(priorities && !('error' in priorities) ? { priorities } : {}),
        ...(output.defaultOutputEntry ? { defaultValue: this.literal(output.defaultOutputEntry.text, names) } : {}),
      };
    });
    const rules = table.rules.map((rule, index) => ({
      id: rule.id ?? String(index + 1),
      inputs: rule.inputEntries.map((entry, i) => unary(entry.text, `rule ${rule.id ?? index + 1}, input ${i + 1}`) ?? null),
      outputs: rule.outputEntries.map((entry) => this.literal(entry.text, names)),
    }));
    if (unreadable !== undefined) return failed(unreadable);
    return { kind: 'decisionTable', ...typed, hitPolicy, ...(table.aggregation ? { aggregation: table.aggregation } : {}), inputs, outputs, rules };
  }
}
