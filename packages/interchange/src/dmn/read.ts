// DMN XML to `DmnDefinitions`.
import { prepareXml } from '../xml.js';
import { DmnInterchangeError } from './errors.js';
import { type El, readXml } from './moddle.js';
import { normalizeNamespaces } from './namespaces.js';
import type {
  DcBounds,
  DcColor,
  DcPoint,
  DmnArtifact,
  DmnBinding,
  DmnBusinessContextElement,
  DmnChildExpression,
  DmnContextEntry,
  DmnDecisionRule,
  DmnDefinitions,
  DmnDi,
  DmnDiagram,
  DmnDiLabel,
  DmnDrgElement,
  DmnEdge,
  DmnElementBase,
  DmnExpression,
  DmnFunctionItem,
  DmnHref,
  DmnImport,
  DmnInformationItem,
  DmnInputClause,
  DmnInterchangeDiagnostic,
  DmnItemDefinition,
  DmnList,
  DmnLiteralExpression,
  DmnOutputClause,
  DmnParseResult,
  DmnShape,
  DmnStyle,
  DmnTypedChildExpression,
  DmnUnaryTests,
  DmnVersion,
  XmlForeignAttribute,
  XmlForeignElement,
} from './types.js';
import { DMN_NAMESPACES } from './versions.js';

type Scope = ReadonlyMap<string, string>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const NEWER: Readonly<Record<string, DmnVersion>> = {
  conditional: '1.4',
  filter: '1.4',
  for: '1.4',
  some: '1.4',
  every: '1.4',
  typeConstraint: '1.5',
  useAlternativeInputDataShape: '1.5',
};

class ReadContext {
  readonly warnings: DmnInterchangeDiagnostic[] = [];
  readonly declarations: { prefix: string; uri: string }[] = [];
  readonly usedNewer = new Set<string>();
  constructor(readonly original: (workingUri: string) => string) {}

  /** Extends the scope with the element's own declarations and records new prefixes. */
  scope(parent: Scope, attrs: Record<string, unknown>): Scope {
    let scope = parent;
    for (const [key, value] of Object.entries(attrs)) {
      if (key !== 'xmlns' && !key.startsWith('xmlns:')) continue;
      const prefix = key === 'xmlns' ? '' : key.slice(6);
      const uri = String(value);
      if (scope === parent) scope = new Map(parent);
      (scope as Map<string, string>).set(prefix, uri);
      const known = this.declarations.find((d) => d.prefix === prefix);
      if (known === undefined) this.declarations.push({ prefix, uri: this.original(uri) });
      else if (known.uri !== this.original(uri)) this.warn('dmn.interchange.prefix-rebound', `prefix '${prefix}' is bound to more than one namespace; the first binding is kept`);
    }
    return scope;
  }

  warn(code: string, message: string, element?: string): void {
    this.warnings.push({ code, message, ...(element === undefined ? {} : { element }) });
  }
}

const isDeclaration = (key: string): boolean => key === 'xmlns' || key.startsWith('xmlns:');

function qualify(name: string, scope: Scope, unprefixedDefault: boolean): { namespace: string; name: string } {
  const colon = name.indexOf(':');
  if (colon < 0) return { namespace: unprefixedDefault ? (scope.get('') ?? '') : '', name };
  const prefix = name.slice(0, colon);
  const namespace = prefix === 'xml' ? XML_NAMESPACE : scope.get(prefix);
  return { namespace: namespace ?? prefix, name: name.slice(colon + 1) };
}

function foreignAttributes(ctx: ReadContext, attrs: Record<string, unknown>, scope: Scope): XmlForeignAttribute[] {
  const out: XmlForeignAttribute[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (isDeclaration(key) || typeof value !== 'string') continue;
    const q = qualify(key, scope, false);
    if (key.includes(':') && q.namespace === key.slice(0, key.indexOf(':'))) ctx.warn('dmn.interchange.unbound-prefix', `attribute ${key} uses an undeclared prefix`);
    out.push({ namespace: q.namespace, name: q.name, value });
  }
  return out;
}

function foreignElement(ctx: ReadContext, el: El, parentScope: Scope): XmlForeignElement {
  const props: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(el)) if (!key.startsWith('$')) props[key] = value;
  const scope = ctx.scope(parentScope, props);
  const q = qualify(el.$type, scope, true);
  const children = (el.$children ?? []).map((child) => foreignElement(ctx, child, scope));
  return {
    namespace: q.namespace,
    name: q.name,
    attributes: foreignAttributes(ctx, props, scope),
    children,
    ...(typeof el.$body === 'string' ? { text: el.$body } : {}),
    ...(el.$body && el.$childOffsets ? { childOffsets: el.$childOffsets } : {}),
  };
}

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const many = (value: unknown): El[] => (Array.isArray(value) ? (value as El[]) : []);
const one = (value: unknown): El | undefined => (value !== null && typeof value === 'object' ? (value as El) : undefined);

function set<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

class DefinitionsReader {
  constructor(private readonly ctx: ReadContext) {}

  base(el: El, scope: Scope): Mutable<DmnElementBase> {
    const out: Mutable<DmnElementBase> = {};
    set(out, 'id', str(el.id));
    set(out, 'label', str(el.label));
    set(out, 'description', str(el.description));
    const extension = one(el.extensionElements);
    if (extension !== undefined) out.extensionElements = many(extension.values).map((child) => foreignElement(this.ctx, child, scope));
    const attrs = foreignAttributes(this.ctx, el.$attrs ?? {}, scope);
    if (attrs.length > 0) out.otherAttributes = attrs;
    return out;
  }

  named(el: El, scope: Scope): Mutable<DmnElementBase> & { name: string } {
    return { ...this.base(el, scope), name: str(el.name) ?? '' };
  }

  href(el: El | undefined): DmnHref | undefined {
    return el === undefined ? undefined : { href: str(el.href) ?? '' };
  }

  hrefs(value: unknown): DmnHref[] {
    return many(value).map((el) => ({ href: str(el.href) ?? '' }));
  }

  informationItem(el: El | undefined, scope: Scope): DmnInformationItem | undefined {
    if (el === undefined) return undefined;
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const out: Mutable<DmnInformationItem> = { kind: 'informationItem', ...this.named(el, s) };
    set(out, 'typeRef', str(el.typeRef));
    return out;
  }

  unaryTests(el: El | undefined, scope: Scope): DmnUnaryTests | undefined {
    if (el === undefined) return undefined;
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const out: Mutable<DmnUnaryTests> = { kind: 'unaryTests', ...this.base(el, s), text: str(el.text) ?? '' };
    set(out, 'typeRef', str(el.typeRef));
    set(out, 'expressionLanguage', str(el.expressionLanguage));
    return out;
  }

  itemDefinition(el: El, scope: Scope): DmnItemDefinition {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const out: Mutable<DmnItemDefinition> = { kind: 'itemDefinition', ...this.named(el, s), itemComponents: many(el.itemComponent).map((c) => this.itemDefinition(c, s)) };
    set(out, 'typeRef', str(el.typeRef));
    set(out, 'typeLanguage', str(el.typeLanguage));
    if (typeof el.isCollection === 'boolean') out.isCollection = el.isCollection;
    set(out, 'allowedValues', this.unaryTests(one(el.allowedValues), s));
    if (el.typeConstraint !== undefined) this.ctx.usedNewer.add('typeConstraint');
    set(out, 'typeConstraint', this.unaryTests(one(el.typeConstraint), s));
    const fn = one(el.functionItem);
    if (fn !== undefined) {
      const fs = this.ctx.scope(s, fn.$attrs ?? {});
      const item: Mutable<DmnFunctionItem> = {
        kind: 'functionItem',
        ...this.base(fn, fs),
        parameters: many(fn.parameters).map((p) => this.informationItem(p, fs) as DmnInformationItem),
      };
      set(item, 'outputTypeRef', str(fn.outputTypeRef));
      out.functionItem = item;
    }
    return out;
  }

  literal(el: El | undefined, scope: Scope): DmnLiteralExpression | undefined {
    if (el === undefined) return undefined;
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const out: Mutable<DmnLiteralExpression> = { kind: 'literalExpression', ...this.base(el, s) };
    set(out, 'typeRef', str(el.typeRef));
    set(out, 'text', str(el.text));
    set(out, 'expressionLanguage', str(el.expressionLanguage));
    const imported = one(el.importedValues);
    if (imported !== undefined) {
      const is = this.ctx.scope(s, imported.$attrs ?? {});
      out.importedValues = {
        kind: 'importedValues',
        ...this.base(imported, is),
        namespace: str(imported.namespace) ?? '',
        importType: str(imported.importType) ?? '',
        importedElement: str(imported.importedElement) ?? '',
        ...(str(imported.locationURI) === undefined ? {} : { locationURI: str(imported.locationURI) as string }),
        ...(str(imported.name) === undefined ? {} : { name: str(imported.name) as string }),
        ...(str(imported.expressionLanguage) === undefined ? {} : { expressionLanguage: str(imported.expressionLanguage) as string }),
      };
    }
    return out;
  }

  child(el: El | undefined, scope: Scope, where: string): DmnChildExpression {
    const value = el === undefined ? undefined : this.expression(one(el.value), this.ctx.scope(scope, el.$attrs ?? {}));
    if (value === undefined) {
      this.ctx.warn('dmn.interchange.missing-child-expression', `${where} has no expression; an empty literal expression stands in`);
    }
    const out: Mutable<DmnTypedChildExpression> = { expression: value ?? { kind: 'literalExpression' } };
    set(out, 'id', str(el?.id));
    set(out, 'typeRef', str(el?.typeRef));
    return out;
  }

  expression(el: El | undefined, scope: Scope): DmnExpression | undefined {
    if (el === undefined) return undefined;
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const local = el.$type.slice(el.$type.indexOf(':') + 1);
    const typed = (kind: string): Record<string, unknown> => {
      const out: Record<string, unknown> = { kind, ...this.base(el, s) };
      set(out, 'typeRef', str(el.typeRef));
      return out;
    };
    switch (local) {
      case 'LiteralExpression':
        return this.literal(el, scope);
      case 'UnaryTests':
        this.ctx.warn('dmn.interchange.unary-tests-expression', 'unary tests used as a boxed expression are read as a literal expression', str(el.id));
        return { ...(typed('literalExpression') as unknown as DmnLiteralExpression), ...(str(el.text) === undefined ? {} : { text: str(el.text) as string }) };
      case 'DecisionTable': {
        const out = typed('decisionTable');
        out.inputs = many(el.input).map((input): DmnInputClause => {
          const is = this.ctx.scope(s, input.$attrs ?? {});
          const clause: Mutable<DmnInputClause> = { kind: 'inputClause', ...this.base(input, is) };
          set(clause, 'inputExpression', this.literal(one(input.inputExpression), is));
          set(clause, 'inputValues', this.unaryTests(one(input.inputValues), is));
          return clause;
        });
        out.outputs = many(el.output).map((output): DmnOutputClause => {
          const os = this.ctx.scope(s, output.$attrs ?? {});
          const clause: Mutable<DmnOutputClause> = { kind: 'outputClause', ...this.base(output, os) };
          set(clause, 'name', str(output.name));
          set(clause, 'typeRef', str(output.typeRef));
          set(clause, 'outputValues', this.unaryTests(one(output.outputValues), os));
          set(clause, 'defaultOutputEntry', this.literal(one(output.defaultOutputEntry), os));
          return clause;
        });
        out.annotations = many(el.annotation).map((a) => ({ kind: 'ruleAnnotationClause', ...(str(a.name) === undefined ? {} : { name: str(a.name) }) }));
        out.rules = many(el.rule).map((rule): DmnDecisionRule => {
          const rs = this.ctx.scope(s, rule.$attrs ?? {});
          return {
            kind: 'decisionRule',
            ...this.base(rule, rs),
            inputEntries: many(rule.inputEntry).map((e) => this.unaryTests(e, rs) as DmnUnaryTests),
            outputEntries: many(rule.outputEntry).map((e) => this.literal(e, rs) as DmnLiteralExpression),
            annotationEntries: many(rule.annotationEntry).map((a) => ({ kind: 'ruleAnnotation', ...(str(a.text) === undefined ? {} : { text: str(a.text) as string }) })),
          };
        });
        set(out, 'hitPolicy', str(el.hitPolicy));
        set(out, 'aggregation', str(el.aggregation));
        set(out, 'preferredOrientation', str(el.preferredOrientation));
        set(out, 'outputLabel', str(el.outputLabel));
        return out as unknown as DmnExpression;
      }
      case 'Context': {
        const out = typed('context');
        out.contextEntries = many(el.contextEntry).map((entry): DmnContextEntry => {
          const es = this.ctx.scope(s, entry.$attrs ?? {});
          const ce: Mutable<DmnContextEntry> = { kind: 'contextEntry', ...this.base(entry, es) };
          set(ce, 'variable', this.informationItem(one(entry.variable), es));
          set(ce, 'value', this.expression(one(entry.value), es));
          return ce;
        });
        return out as unknown as DmnExpression;
      }
      case 'Invocation': {
        const out = typed('invocation');
        set(out, 'calledFunction', this.expression(one(el.calledFunction), s));
        out.bindings = many(el.binding).map((binding): DmnBinding => {
          const b: Mutable<DmnBinding> = { kind: 'binding', parameter: this.informationItem(one(binding.parameter), s) ?? { kind: 'informationItem', name: '' } };
          set(b, 'bindingFormula', this.expression(one(binding.bindingFormula), s));
          return b;
        });
        return out as unknown as DmnExpression;
      }
      case 'List': {
        const out = typed('list');
        out.elements = many(el.elements).map((e) => this.expression(e, s) as DmnExpression);
        return out as unknown as DmnExpression;
      }
      case 'Relation': {
        const out = typed('relation');
        out.columns = many(el.column).map((c) => this.informationItem(c, s) as DmnInformationItem);
        out.rows = many(el.row).map((r) => this.expression(r, s) as DmnList);
        return out as unknown as DmnExpression;
      }
      case 'FunctionDefinition': {
        const out = typed('functionDefinition');
        out.formalParameters = many(el.formalParameter).map((p) => this.informationItem(p, s) as DmnInformationItem);
        set(out, 'body', this.expression(one(el.body), s));
        set(out, 'functionKind', str(el.kind));
        return out as unknown as DmnExpression;
      }
      case 'Conditional': {
        this.ctx.usedNewer.add('conditional');
        const out = typed('conditional');
        out.if = this.child(one(el.if), s, 'conditional if');
        out.then = this.child(one(el.then), s, 'conditional then');
        out.else = this.child(one(el.else), s, 'conditional else');
        return out as unknown as DmnExpression;
      }
      case 'Filter': {
        this.ctx.usedNewer.add('filter');
        const out = typed('filter');
        out.in = this.child(one(el.in), s, 'filter in');
        out.match = this.child(one(el.match), s, 'filter match');
        return out as unknown as DmnExpression;
      }
      case 'For':
      case 'Some':
      case 'Every': {
        const kind = local === 'For' ? 'for' : local.toLowerCase();
        this.ctx.usedNewer.add(kind);
        const out = typed(kind);
        set(out, 'iteratorVariable', str(el.iteratorVariable));
        out.in = this.child(one(el.in), s, `${kind} in`);
        if (kind === 'for') out.return = this.child(one(el.return), s, 'for return');
        else out.satisfies = this.child(one(el.satisfies), s, `${kind} satisfies`);
        return out as unknown as DmnExpression;
      }
      default:
        this.ctx.warn('dmn.interchange.unknown-expression', `unknown boxed expression ${el.$type} dropped`, str(el.id));
        return undefined;
    }
  }

  drgElement(el: El, scope: Scope): DmnDrgElement | undefined {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const local = el.$type.slice(el.$type.indexOf(':') + 1);
    const requirement = (r: El, kind: 'informationRequirement' | 'knowledgeRequirement' | 'authorityRequirement') => {
      const rs = this.ctx.scope(s, r.$attrs ?? {});
      const out: Record<string, unknown> = { kind, ...this.base(r, rs) };
      if (kind === 'knowledgeRequirement') out.requiredKnowledge = this.href(one(r.requiredKnowledge)) ?? { href: '' };
      else {
        set(out, 'requiredDecision', this.href(one(r.requiredDecision)));
        set(out, 'requiredInput', this.href(one(r.requiredInput)));
        if (kind === 'authorityRequirement') set(out, 'requiredAuthority', this.href(one(r.requiredAuthority)));
      }
      return out as never;
    };
    const named = this.named(el, s);
    switch (local) {
      case 'Decision': {
        const out: Record<string, unknown> = { kind: 'decision', ...named };
        set(out, 'question', str(el.question));
        set(out, 'allowedAnswers', str(el.allowedAnswers));
        set(out, 'variable', this.informationItem(one(el.variable), s));
        out.informationRequirements = many(el.informationRequirement).map((r) => requirement(r, 'informationRequirement'));
        out.knowledgeRequirements = many(el.knowledgeRequirement).map((r) => requirement(r, 'knowledgeRequirement'));
        out.authorityRequirements = many(el.authorityRequirement).map((r) => requirement(r, 'authorityRequirement'));
        out.supportedObjectives = this.hrefs(el.supportedObjective);
        out.impactedPerformanceIndicators = this.hrefs(el.impactedPerformanceIndicator);
        out.decisionMakers = this.hrefs(el.decisionMaker);
        out.decisionOwners = this.hrefs(el.decisionOwner);
        out.usingProcesses = this.hrefs(el.usingProcess);
        out.usingTasks = this.hrefs(el.usingTask);
        set(out, 'decisionLogic', this.expression(one(el.decisionLogic), s));
        return out as unknown as DmnDrgElement;
      }
      case 'InputData': {
        const out: Record<string, unknown> = { kind: 'inputData', ...named };
        set(out, 'variable', this.informationItem(one(el.variable), s));
        return out as unknown as DmnDrgElement;
      }
      case 'BusinessKnowledgeModel': {
        const out: Record<string, unknown> = { kind: 'businessKnowledgeModel', ...named };
        set(out, 'variable', this.informationItem(one(el.variable), s));
        const logic = this.expression(one(el.encapsulatedLogic), s);
        if (logic !== undefined && logic.kind !== 'functionDefinition') this.ctx.warn('dmn.interchange.bkm-logic', 'encapsulatedLogic is not a function definition', named.id);
        set(out, 'encapsulatedLogic', logic);
        out.knowledgeRequirements = many(el.knowledgeRequirement).map((r) => requirement(r, 'knowledgeRequirement'));
        out.authorityRequirements = many(el.authorityRequirement).map((r) => requirement(r, 'authorityRequirement'));
        return out as unknown as DmnDrgElement;
      }
      case 'DecisionService': {
        const out: Record<string, unknown> = { kind: 'decisionService', ...named };
        set(out, 'variable', this.informationItem(one(el.variable), s));
        out.outputDecisions = this.hrefs(el.outputDecision);
        out.encapsulatedDecisions = this.hrefs(el.encapsulatedDecision);
        out.inputDecisions = this.hrefs(el.inputDecision);
        out.inputData = this.hrefs(el.inputData);
        return out as unknown as DmnDrgElement;
      }
      case 'KnowledgeSource': {
        const out: Record<string, unknown> = { kind: 'knowledgeSource', ...named };
        out.authorityRequirements = many(el.authorityRequirement).map((r) => requirement(r, 'authorityRequirement'));
        set(out, 'type', str(el.type));
        set(out, 'owner', this.href(one(el.owner)));
        set(out, 'locationURI', str(el.locationURI));
        return out as unknown as DmnDrgElement;
      }
      default:
        this.ctx.warn('dmn.interchange.unknown-drg-element', `unknown DRG element ${el.$type} dropped`, str(el.id));
        return undefined;
    }
  }

  artifact(el: El, scope: Scope): DmnArtifact | undefined {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const local = el.$type.slice(el.$type.indexOf(':') + 1);
    const out: Record<string, unknown> = { ...this.base(el, s) };
    if (local === 'TextAnnotation') {
      out.kind = 'textAnnotation';
      set(out, 'text', str(el.text));
      set(out, 'textFormat', str(el.textFormat));
    } else if (local === 'Association') {
      out.kind = 'association';
      out.sourceRef = this.href(one(el.sourceRef)) ?? { href: '' };
      out.targetRef = this.href(one(el.targetRef)) ?? { href: '' };
      set(out, 'associationDirection', str(el.associationDirection));
    } else if (local === 'Group') {
      out.kind = 'group';
      set(out, 'name', str(el.name));
    } else {
      this.ctx.warn('dmn.interchange.unknown-artifact', `unknown artifact ${el.$type} dropped`, str(el.id));
      return undefined;
    }
    return out as unknown as DmnArtifact;
  }

  businessContext(el: El, scope: Scope): DmnBusinessContextElement | undefined {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const local = el.$type.slice(el.$type.indexOf(':') + 1);
    const out: Record<string, unknown> = { ...this.named(el, s) };
    set(out, 'URI', str(el.URI));
    if (local === 'PerformanceIndicator') {
      out.kind = 'performanceIndicator';
      out.impactingDecisions = this.hrefs(el.impactingDecision);
    } else if (local === 'OrganizationUnit') {
      out.kind = 'organizationUnit';
      out.decisionMade = this.hrefs(el.decisionMade);
      out.decisionOwned = this.hrefs(el.decisionOwned);
    } else {
      this.ctx.warn('dmn.interchange.unknown-business-context', `unknown business context element ${el.$type} dropped`, str(el.id));
      return undefined;
    }
    return out as unknown as DmnBusinessContextElement;
  }

  // Diagram interchange ---------------------------------------------------------------------------------------

  private diBase(el: El, scope: Scope): Record<string, unknown> {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const out: Record<string, unknown> = {};
    set(out, 'id', str(el.id));
    set(out, 'sharedStyle', str(el.sharedStyle));
    const style = one(el.style);
    if (style !== undefined) out.style = this.style(style, s);
    const extension = one(el.extension);
    if (extension !== undefined) out.extension = many(extension.values).map((v) => foreignElement(this.ctx, v, s));
    const attrs = foreignAttributes(this.ctx, el.$attrs ?? {}, s);
    if (attrs.length > 0) out.otherAttributes = attrs;
    return out;
  }

  private bounds(el: El | undefined): DcBounds | undefined {
    return el === undefined ? undefined : { x: Number(el.x ?? 0), y: Number(el.y ?? 0), width: Number(el.width ?? 0), height: Number(el.height ?? 0) };
  }

  private points(value: unknown): DcPoint[] {
    return many(value).map((p) => ({ x: Number(p.x ?? 0), y: Number(p.y ?? 0) }));
  }

  private color(el: El | undefined): DcColor | undefined {
    return el === undefined ? undefined : { red: Number(el.red ?? 0), green: Number(el.green ?? 0), blue: Number(el.blue ?? 0) };
  }

  style(el: El, scope: Scope): DmnStyle {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const out: Record<string, unknown> = {};
    set(out, 'id', str(el.id));
    set(out, 'fillColor', this.color(one(el.fillColor)));
    set(out, 'strokeColor', this.color(one(el.strokeColor)));
    set(out, 'fontColor', this.color(one(el.fontColor)));
    set(out, 'fontFamily', str(el.fontFamily));
    if (typeof el.fontSize === 'number') out.fontSize = el.fontSize;
    for (const flag of ['fontItalic', 'fontBold', 'fontUnderline', 'fontStrikeThrough']) if (typeof el[flag] === 'boolean') out[flag] = el[flag];
    set(out, 'labelHorizontalAlignment', str(el.labelHorizontalAlignement));
    set(out, 'labelVerticalAlignment', str(el.labelVerticalAlignment));
    const extension = one(el.extension);
    if (extension !== undefined) out.extension = many(extension.values).map((v) => foreignElement(this.ctx, v, s));
    const attrs = foreignAttributes(this.ctx, el.$attrs ?? {}, s);
    if (attrs.length > 0) out.otherAttributes = attrs;
    return out as DmnStyle;
  }

  private label(el: El | undefined, scope: Scope): DmnDiLabel | undefined {
    if (el === undefined) return undefined;
    const out = this.diBase(el, scope);
    set(out, 'bounds', this.bounds(one(el.bounds)));
    const text = one(el.text);
    if (text !== undefined) out.text = str(text.text) ?? '';
    return out as DmnDiLabel;
  }

  private diagramElement(el: El, scope: Scope): DmnShape | DmnEdge | undefined {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const local = el.$type.slice(el.$type.indexOf(':') + 1);
    const out = this.diBase(el, scope);
    out.dmnElementRef = str(el.dmnElementRef) ?? '';
    set(out, 'label', this.label(one(el.label), s));
    if (local === 'DMNShape') {
      out.kind = 'shape';
      set(out, 'bounds', this.bounds(one(el.bounds)));
      if (typeof el.isListedInputData === 'boolean') out.isListedInputData = el.isListedInputData;
      if (typeof el.isCollapsed === 'boolean') out.isCollapsed = el.isCollapsed;
      const divider = one(el.decisionServiceDividerLine);
      if (divider !== undefined) out.decisionServiceDividerLine = { ...this.diBase(divider, s), waypoints: this.points(divider.waypoint) };
      return out as unknown as DmnShape;
    }
    if (local === 'DMNEdge') {
      out.kind = 'edge';
      set(out, 'sourceElement', str(el.sourceElement));
      set(out, 'targetElement', str(el.targetElement));
      out.waypoints = this.points(el.waypoint);
      return out as unknown as DmnEdge;
    }
    this.ctx.warn('dmn.interchange.unknown-diagram-element', `unknown diagram element ${el.$type} dropped`, str(el.id));
    return undefined;
  }

  dmndi(el: El, scope: Scope): DmnDi {
    const s = this.ctx.scope(scope, el.$attrs ?? {});
    const diagrams = many(el.diagrams).map((d): DmnDiagram => {
      const ds = this.ctx.scope(s, d.$attrs ?? {});
      const out = this.diBase(d, s);
      set(out, 'name', str(d.name));
      set(out, 'documentation', str(d.documentation));
      if (typeof d.resolution === 'number') out.resolution = d.resolution;
      const size = one(d.size);
      if (size !== undefined) out.size = { width: Number(size.width ?? 0), height: Number(size.height ?? 0) };
      if (typeof d.useAlternativeInputDataShape === 'boolean') {
        out.useAlternativeInputDataShape = d.useAlternativeInputDataShape;
        this.ctx.usedNewer.add('useAlternativeInputDataShape');
      }
      out.elements = many(d.diagramElements)
        .map((e) => this.diagramElement(e, ds))
        .filter((e) => e !== undefined);
      return out as unknown as DmnDiagram;
    });
    return { diagrams, styles: many(el.styles).map((st) => this.style(st, s)) };
  }

  definitions(el: El, dmnVersion: DmnVersion, rootScope: Scope): DmnDefinitions {
    const named = this.named(el, rootScope);
    const out: Record<string, unknown> = { kind: 'definitions', ...named, dmnVersion };
    set(out, 'namespace', str(el.namespace) ?? '');
    set(out, 'expressionLanguage', str(el.expressionLanguage));
    set(out, 'typeLanguage', str(el.typeLanguage));
    set(out, 'exporter', str(el.exporter));
    set(out, 'exporterVersion', str(el.exporterVersion));
    out.imports = many(el.import).map((imp): DmnImport => {
      const is = this.ctx.scope(rootScope, imp.$attrs ?? {});
      const result: Mutable<DmnImport> = { kind: 'import', ...this.named(imp, is), namespace: str(imp.namespace) ?? '', importType: str(imp.importType) ?? '' };
      set(result, 'locationURI', str(imp.locationURI));
      return result;
    });
    out.itemDefinitions = many(el.itemDefinition).map((d) => this.itemDefinition(d, rootScope));
    out.drgElements = many(el.drgElement)
      .map((d) => this.drgElement(d, rootScope))
      .filter((d) => d !== undefined);
    out.artifacts = many(el.artifact)
      .map((a) => this.artifact(a, rootScope))
      .filter((a) => a !== undefined);
    out.elementCollections = many(el.elementCollection).map((c) => {
      const cs = this.ctx.scope(rootScope, c.$attrs ?? {});
      return { kind: 'elementCollection', ...this.named(c, cs), drgElements: this.hrefs(c.drgElement) };
    });
    out.businessContextElements = many(el.businessContextElement)
      .map((b) => this.businessContext(b, rootScope))
      .filter((b) => b !== undefined);
    const di = one(el.dmnDI);
    if (di !== undefined) out.dmndi = this.dmndi(di, rootScope);
    return out as unknown as DmnDefinitions;
  }
}

/** Parses DMN 1.3, 1.4 or 1.5 XML into `DmnDefinitions`. */
export async function parseDmn(xml: string): Promise<DmnParseResult> {
  const normalized = normalizeNamespaces(xml);
  if (normalized.modelVersions.length === 0) {
    const code = normalized.unsupported.length > 0 ? 'dmn.interchange.unsupported-version' : 'dmn.interchange.not-dmn';
    const message =
      normalized.unsupported.length > 0
        ? `DMN ${normalized.unsupported.join(', ')} is not supported; read DMN 1.3, 1.4 or 1.5`
        : 'the document declares no DMN 1.3, 1.4 or 1.5 MODEL namespace';
    throw new DmnInterchangeError([{ code, message }]);
  }
  if (normalized.modelVersions.length > 1) {
    throw new DmnInterchangeError([{ code: 'dmn.interchange.mixed-versions', message: `the document declares several DMN versions: ${normalized.modelVersions.join(', ')}` }]);
  }
  const dmnVersion = normalized.modelVersions[0] as DmnVersion;
  const dmndiOriginal = normalized.dmndiUris[0];
  const original = (uri: string): string => {
    if (uri === DMN_NAMESPACES['1.5'].model) return DMN_NAMESPACES[dmnVersion].model;
    if (uri === DMN_NAMESPACES['1.5'].dmndi) return dmndiOriginal ?? uri;
    return uri;
  };
  let result: Awaited<ReturnType<typeof readXml>>;
  try {
    result = await readXml(prepareXml(normalized.xml));
  } catch (error) {
    throw new DmnInterchangeError([{ code: 'dmn.interchange.not-well-formed', message: error instanceof Error ? error.message : String(error) }]);
  }
  const root = result.rootElement;
  if (root === undefined || root.$type !== 'dmn:Definitions') {
    throw new DmnInterchangeError([{ code: 'dmn.interchange.not-dmn', message: 'the root element is not DMN definitions' }]);
  }
  const ctx = new ReadContext(original);
  for (const warning of result.warnings) ctx.warn('dmn.interchange.unparsable', warning.message.split('\n')[0] ?? warning.message);
  if (normalized.dmndiUris.length > 1) ctx.warn('dmn.interchange.mixed-dmndi', `several DMNDI namespaces are declared; ${dmndiOriginal} is written back`);
  const rootScope = ctx.scope(new Map(), root.$attrs ?? {});
  const definitions = new DefinitionsReader(ctx).definitions(root, dmnVersion, rootScope);
  for (const construct of ctx.usedNewer) {
    const since = NEWER[construct] as DmnVersion;
    if (since > dmnVersion) ctx.warn('dmn.interchange.newer-construct', `${construct} is DMN ${since}, newer than the document's DMN ${dmnVersion}`);
  }
  return { definitions: { ...definitions, namespaceDeclarations: ctx.declarations }, warnings: ctx.warnings };
}
