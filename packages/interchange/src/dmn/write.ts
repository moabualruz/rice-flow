// `DmnDefinitions` to DMN XML.
import { preserveWhitespace } from '../xml.js';
import { DmnInterchangeError } from './errors.js';
import { type El, moddle, writeXml } from './moddle.js';
import { denormalizeNamespaces, workingUri } from './namespaces.js';
import type {
  DcBounds,
  DcColor,
  DcPoint,
  DmnArtifact,
  DmnBusinessContextElement,
  DmnChildExpression,
  DmnDefinitions,
  DmnDi,
  DmnDiagram,
  DmnDiLabel,
  DmnDrgElement,
  DmnEdge,
  DmnElementBase,
  DmnExpression,
  DmnHref,
  DmnInformationItem,
  DmnInterchangeDiagnostic,
  DmnItemDefinition,
  DmnLiteralExpression,
  DmnShape,
  DmnStyle,
  DmnTypedChildExpression,
  DmnUnaryTests,
  DmnVersion,
  DmnWriteOptions,
  XmlForeignAttribute,
  XmlForeignElement,
} from './types.js';
import { DMN_NAMESPACES } from './versions.js';

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const PLACEHOLDER_NAMESPACE = 'urn:rice-flow:interchange:placeholder';
const PLACEHOLDER_PREFIX = 'rfInterchangePlaceholder';

const escapeText = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const escapeAttribute = (value: string): string => escapeText(value).replaceAll('"', '&quot;').replaceAll('\n', '&#10;').replaceAll('\r', '&#13;').replaceAll('\t', '&#9;');

function serializeForeign(el: XmlForeignElement, prefixes: Prefixes): string {
  const attributes = el.attributes.map((a) => ` ${prefixes.qname(a.namespace, a.name)}="${escapeAttribute(a.value)}"`).join('');
  const name = prefixes.qname(el.namespace, el.name);
  const text = el.text ?? '';
  let content = '';
  let start = 0;
  for (const [index, child] of el.children.entries()) {
    const end = el.childOffsets?.[index] ?? text.length;
    content += escapeText(text.slice(start, end)) + serializeForeign(child, prefixes);
    start = end;
  }
  content += escapeText(text.slice(start));
  return content === '' ? `<${name}${attributes}/>` : `<${name}${attributes}>${content}</${name}>`;
}

function replacePlaceholders(xml: string, elements: readonly XmlForeignElement[], prefixes: Prefixes): string {
  return xml
    .replace(new RegExp(`\\sxmlns:${PLACEHOLDER_PREFIX}="[^"]*"`), '')
    .replace(new RegExp(`<${PLACEHOLDER_PREFIX}:p i="(\\d+)"\\s*/>`, 'g'), (_m, index: string) => serializeForeign(elements[Number(index)] as XmlForeignElement, prefixes));
}

/** Allocates prefixes for namespaces: the declared ones first, then generated `ns<N>` for any other. */
class Prefixes {
  private readonly byUri = new Map<string, string>();
  readonly declarations: { prefix: string; uri: string }[] = [];
  private next = 0;

  constructor(declared: readonly { prefix: string; uri: string }[]) {
    for (const d of declared) {
      const uri = workingUri(d.uri);
      this.declarations.push({ prefix: d.prefix, uri });
      if (d.prefix !== '' && !this.byUri.has(uri)) this.byUri.set(uri, d.prefix);
    }
  }

  prefixFor(uri: string): string {
    if (uri === XML_NAMESPACE) return 'xml';
    const known = this.byUri.get(uri);
    if (known !== undefined) return known;
    let prefix: string;
    do prefix = `ns${this.next++}`;
    while (this.declarations.some((d) => d.prefix === prefix));
    this.byUri.set(uri, prefix);
    this.declarations.push({ prefix, uri });
    return prefix;
  }

  qname(namespace: string, name: string): string {
    return namespace === '' ? name : `${this.prefixFor(namespace)}:${name}`;
  }
}

function check(definitions: DmnDefinitions, version: DmnVersion): DmnInterchangeDiagnostic[] {
  const problems: DmnInterchangeDiagnostic[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    const kind = node.kind;
    if (version < '1.4' && typeof kind === 'string' && ['conditional', 'filter', 'for', 'some', 'every'].includes(kind)) {
      problems.push({ code: 'dmn.interchange.version-construct', message: `${kind} needs DMN 1.4 or later`, ...(typeof node.id === 'string' ? { element: node.id } : {}) });
    }
    if (version < '1.5' && (node.typeConstraint !== undefined || node.useAlternativeInputDataShape !== undefined)) {
      problems.push({
        code: 'dmn.interchange.version-construct',
        message: `${node.typeConstraint !== undefined ? 'typeConstraint' : 'useAlternativeInputDataShape'} needs DMN 1.5`,
        ...(typeof node.id === 'string' ? { element: node.id } : {}),
      });
    }
    for (const [key, child] of Object.entries(node)) if (key !== 'kind') visit(child);
  };
  visit(definitions);
  return problems;
}

class DefinitionsWriter {
  private readonly m = moddle();
  constructor(private readonly prefixes: Prefixes) {}

  private create(type: string, props: Record<string, unknown>): El {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(props)) if (value !== undefined) clean[key] = value;
    return this.m.create(type, clean);
  }

  private attrs(list: readonly XmlForeignAttribute[] | undefined): Record<string, string> | undefined {
    if (list === undefined || list.length === 0) return undefined;
    return Object.fromEntries(list.map((a) => [this.prefixes.qname(a.namespace, a.name), a.value]));
  }

  /** Foreign subtrees are serialized here, not by moddle-xml, which drops the prefix of an attribute in its element's
   * namespace. moddle writes a placeholder that `replacePlaceholders` swaps for the serialized subtree. */
  readonly foreignElements: XmlForeignElement[] = [];

  private foreign(el: XmlForeignElement): El {
    this.declareForeign(el);
    this.foreignElements.push(el);
    return this.m.createAny(`${PLACEHOLDER_PREFIX}:p`, PLACEHOLDER_NAMESPACE, { i: String(this.foreignElements.length - 1) }) as unknown as El;
  }

  private declareForeign(el: XmlForeignElement): void {
    this.prefixes.qname(el.namespace, el.name);
    for (const a of el.attributes) this.prefixes.qname(a.namespace, a.name);
    for (const child of el.children) this.declareForeign(child);
  }

  private base(type: string, value: DmnElementBase, props: Record<string, unknown>): El {
    const el = this.create(type, {
      id: value.id,
      label: value.label,
      description: value.description,
      extensionElements: value.extensionElements === undefined ? undefined : this.create('dmn:ExtensionElements', { values: value.extensionElements.map((e) => this.foreign(e)) }),
      ...props,
    });
    const attrs = this.attrs(value.otherAttributes);
    if (attrs !== undefined) Object.assign(el.$attrs as Record<string, string>, attrs);
    return el;
  }

  private href(type: string, value: DmnHref | undefined): El | undefined {
    return value === undefined ? undefined : this.create(type, { href: value.href });
  }

  private hrefs(values: readonly DmnHref[]): El[] {
    return values.map((v) => this.create('dmn:DMNElementReference', { href: v.href }));
  }

  private ref(value: DmnHref | undefined): El | undefined {
    return this.href('dmn:DMNElementReference', value);
  }

  informationItem(value: DmnInformationItem | undefined): El | undefined {
    return value === undefined ? undefined : this.base('dmn:InformationItem', value, { name: value.name, typeRef: value.typeRef });
  }

  unaryTests(value: DmnUnaryTests | undefined): El | undefined {
    return value === undefined ? undefined : this.base('dmn:UnaryTests', value, { typeRef: value.typeRef, text: value.text, expressionLanguage: value.expressionLanguage });
  }

  itemDefinition(value: DmnItemDefinition): El {
    return this.base('dmn:ItemDefinition', value, {
      name: value.name,
      typeRef: value.typeRef,
      typeLanguage: value.typeLanguage,
      isCollection: value.isCollection,
      allowedValues: this.unaryTests(value.allowedValues),
      typeConstraint: this.unaryTests(value.typeConstraint),
      itemComponent: value.itemComponents.map((c) => this.itemDefinition(c)),
      functionItem:
        value.functionItem === undefined
          ? undefined
          : this.base('dmn:FunctionItem', value.functionItem, {
              outputTypeRef: value.functionItem.outputTypeRef,
              parameters: value.functionItem.parameters.map((p) => this.informationItem(p)),
            }),
    });
  }

  literal(value: DmnLiteralExpression | undefined): El | undefined {
    if (value === undefined) return undefined;
    const imported = value.importedValues;
    return this.base('dmn:LiteralExpression', value, {
      typeRef: value.typeRef,
      text: value.text,
      expressionLanguage: value.expressionLanguage,
      importedValues:
        imported === undefined
          ? undefined
          : this.base('dmn:ImportedValues', imported, {
              namespace: imported.namespace,
              locationURI: imported.locationURI,
              importType: imported.importType,
              name: imported.name,
              importedElement: imported.importedElement,
              expressionLanguage: imported.expressionLanguage,
            }),
    });
  }

  private child(type: string, value: DmnChildExpression | DmnTypedChildExpression): El {
    return this.create(type, { id: value.id, typeRef: 'typeRef' in value ? value.typeRef : undefined, value: this.expression(value.expression) });
  }

  expression(value: DmnExpression | undefined): El | undefined {
    if (value === undefined) return undefined;
    const typed = (type: string, props: Record<string, unknown>) => this.base(type, value, { typeRef: value.typeRef, ...props });
    switch (value.kind) {
      case 'literalExpression':
        return this.literal(value);
      case 'decisionTable':
        return typed('dmn:DecisionTable', {
          input: value.inputs.map((c) => this.base('dmn:InputClause', c, { inputExpression: this.literal(c.inputExpression), inputValues: this.unaryTests(c.inputValues) })),
          output: value.outputs.map((c) =>
            this.base('dmn:OutputClause', c, {
              name: c.name,
              typeRef: c.typeRef,
              outputValues: this.unaryTests(c.outputValues),
              defaultOutputEntry: this.literal(c.defaultOutputEntry),
            }),
          ),
          annotation: value.annotations.map((a) => this.create('dmn:RuleAnnotationClause', { name: a.name })),
          rule: value.rules.map((r) =>
            this.base('dmn:DecisionRule', r, {
              inputEntry: r.inputEntries.map((e) => this.unaryTests(e)),
              outputEntry: r.outputEntries.map((e) => this.literal(e)),
              annotationEntry: r.annotationEntries.map((a) => this.create('dmn:RuleAnnotation', { text: a.text })),
            }),
          ),
          hitPolicy: value.hitPolicy,
          aggregation: value.aggregation,
          preferredOrientation: value.preferredOrientation,
          outputLabel: value.outputLabel,
        });
      case 'context':
        return typed('dmn:Context', {
          contextEntry: value.contextEntries.map((e) => this.base('dmn:ContextEntry', e, { variable: this.informationItem(e.variable), value: this.expression(e.value) })),
        });
      case 'invocation':
        return typed('dmn:Invocation', {
          calledFunction: this.expression(value.calledFunction),
          binding: value.bindings.map((b) => this.create('dmn:Binding', { parameter: this.informationItem(b.parameter), bindingFormula: this.expression(b.bindingFormula) })),
        });
      case 'list':
        return typed('dmn:List', { elements: value.elements.map((e) => this.expression(e)) });
      case 'relation':
        return typed('dmn:Relation', { column: value.columns.map((c) => this.informationItem(c)), row: value.rows.map((r) => this.expression(r)) });
      case 'functionDefinition':
        return typed('dmn:FunctionDefinition', {
          formalParameter: value.formalParameters.map((p) => this.informationItem(p)),
          body: this.expression(value.body),
          kind: value.functionKind,
        });
      case 'conditional':
        return typed('dmn:Conditional', {
          if: this.child('dmn:ChildExpression', value.if),
          then: this.child('dmn:ChildExpression', value.then),
          else: this.child('dmn:ChildExpression', value.else),
        });
      case 'filter':
        return typed('dmn:Filter', { in: this.child('dmn:ChildExpression', value.in), match: this.child('dmn:ChildExpression', value.match) });
      case 'for':
        return typed('dmn:For', {
          iteratorVariable: value.iteratorVariable,
          in: this.child('dmn:TypedChildExpression', value.in),
          return: this.child('dmn:ChildExpression', value.return),
        });
      case 'some':
      case 'every':
        return typed(value.kind === 'some' ? 'dmn:Some' : 'dmn:Every', {
          iteratorVariable: value.iteratorVariable,
          in: this.child('dmn:TypedChildExpression', value.in),
          satisfies: this.child('dmn:ChildExpression', value.satisfies),
        });
    }
  }

  drgElement(value: DmnDrgElement): El {
    const requirement = (r: { kind: string } & DmnElementBase & Record<string, unknown>) => {
      const type = r.kind === 'informationRequirement' ? 'dmn:InformationRequirement' : r.kind === 'knowledgeRequirement' ? 'dmn:KnowledgeRequirement' : 'dmn:AuthorityRequirement';
      return this.base(type, r, {
        requiredDecision: this.ref(r.requiredDecision as DmnHref | undefined),
        requiredInput: this.ref(r.requiredInput as DmnHref | undefined),
        requiredAuthority: this.ref(r.requiredAuthority as DmnHref | undefined),
        requiredKnowledge: this.ref(r.requiredKnowledge as DmnHref | undefined),
      });
    };
    const reqs = (list: readonly object[]) => list.map((r) => requirement(r as never));
    switch (value.kind) {
      case 'decision':
        return this.base('dmn:Decision', value, {
          name: value.name,
          question: value.question,
          allowedAnswers: value.allowedAnswers,
          variable: this.informationItem(value.variable),
          informationRequirement: reqs(value.informationRequirements),
          knowledgeRequirement: reqs(value.knowledgeRequirements),
          authorityRequirement: reqs(value.authorityRequirements),
          supportedObjective: this.hrefs(value.supportedObjectives),
          impactedPerformanceIndicator: this.hrefs(value.impactedPerformanceIndicators),
          decisionMaker: this.hrefs(value.decisionMakers),
          decisionOwner: this.hrefs(value.decisionOwners),
          usingProcess: this.hrefs(value.usingProcesses),
          usingTask: this.hrefs(value.usingTasks),
          decisionLogic: this.expression(value.decisionLogic),
        });
      case 'inputData':
        return this.base('dmn:InputData', value, { name: value.name, variable: this.informationItem(value.variable) });
      case 'businessKnowledgeModel':
        return this.base('dmn:BusinessKnowledgeModel', value, {
          name: value.name,
          variable: this.informationItem(value.variable),
          encapsulatedLogic: this.expression(value.encapsulatedLogic),
          knowledgeRequirement: reqs(value.knowledgeRequirements),
          authorityRequirement: reqs(value.authorityRequirements),
        });
      case 'decisionService':
        return this.base('dmn:DecisionService', value, {
          name: value.name,
          variable: this.informationItem(value.variable),
          outputDecision: this.hrefs(value.outputDecisions),
          encapsulatedDecision: this.hrefs(value.encapsulatedDecisions),
          inputDecision: this.hrefs(value.inputDecisions),
          inputData: this.hrefs(value.inputData),
        });
      case 'knowledgeSource':
        return this.base('dmn:KnowledgeSource', value, {
          name: value.name,
          authorityRequirement: reqs(value.authorityRequirements),
          type: value.type,
          owner: this.ref(value.owner),
          locationURI: value.locationURI,
        });
    }
  }

  artifact(value: DmnArtifact): El {
    switch (value.kind) {
      case 'textAnnotation':
        return this.base('dmn:TextAnnotation', value, { text: value.text, textFormat: value.textFormat });
      case 'association':
        return this.base('dmn:Association', value, {
          sourceRef: this.ref(value.sourceRef),
          targetRef: this.ref(value.targetRef),
          associationDirection: value.associationDirection,
        });
      case 'group':
        return this.base('dmn:Group', value, { name: value.name });
    }
  }

  businessContext(value: DmnBusinessContextElement): El {
    if (value.kind === 'performanceIndicator')
      return this.base('dmn:PerformanceIndicator', value, { name: value.name, URI: value.URI, impactingDecision: this.hrefs(value.impactingDecisions) });
    return this.base('dmn:OrganizationUnit', value, {
      name: value.name,
      URI: value.URI,
      decisionMade: this.hrefs(value.decisionMade),
      decisionOwned: this.hrefs(value.decisionOwned),
    });
  }

  // Diagram interchange ---------------------------------------------------------------------------------------

  private diBase(
    type: string,
    value: { id?: string; sharedStyle?: string; style?: DmnStyle; extension?: readonly XmlForeignElement[]; otherAttributes?: readonly XmlForeignAttribute[] },
    props: Record<string, unknown>,
  ): El {
    const el = this.create(type, {
      id: value.id,
      sharedStyle: value.sharedStyle,
      style: value.style === undefined ? undefined : this.style(value.style),
      extension: value.extension === undefined ? undefined : this.create('di:Extension', { values: value.extension.map((e) => this.foreign(e)) }),
      ...props,
    });
    const attrs = this.attrs(value.otherAttributes);
    if (attrs !== undefined) Object.assign(el.$attrs as Record<string, string>, attrs);
    return el;
  }

  private bounds(value: DcBounds | undefined): El | undefined {
    return value === undefined ? undefined : this.create('dc:Bounds', { ...value });
  }

  private points(values: readonly DcPoint[]): El[] {
    return values.map((p) => this.create('dc:Point', { ...p }));
  }

  private color(type: string, value: DcColor | undefined): El | undefined {
    return value === undefined ? undefined : this.create(type, { ...value });
  }

  style(value: DmnStyle): El {
    const el = this.create('dmndi:DMNStyle', {
      id: value.id,
      fillColor: this.color('dmndi:FillColor', value.fillColor),
      strokeColor: this.color('dmndi:StrokeColor', value.strokeColor),
      fontColor: this.color('dmndi:FontColor', value.fontColor),
      fontFamily: value.fontFamily,
      fontSize: value.fontSize,
      fontItalic: value.fontItalic,
      fontBold: value.fontBold,
      fontUnderline: value.fontUnderline,
      fontStrikeThrough: value.fontStrikeThrough,
      labelHorizontalAlignement: value.labelHorizontalAlignment,
      labelVerticalAlignment: value.labelVerticalAlignment,
      extension: value.extension === undefined ? undefined : this.create('di:Extension', { values: value.extension.map((e) => this.foreign(e)) }),
    });
    const attrs = this.attrs(value.otherAttributes);
    if (attrs !== undefined) Object.assign(el.$attrs as Record<string, string>, attrs);
    return el;
  }

  private label(value: DmnDiLabel | undefined): El | undefined {
    if (value === undefined) return undefined;
    return this.diBase('dmndi:DMNLabel', value, {
      bounds: this.bounds(value.bounds),
      text: value.text === undefined ? undefined : this.create('dmndi:Text', { text: value.text }),
    });
  }

  private diagramElement(value: DmnShape | DmnEdge): El {
    if (value.kind === 'shape') {
      const divider = value.decisionServiceDividerLine;
      return this.diBase('dmndi:DMNShape', value, {
        dmnElementRef: value.dmnElementRef,
        bounds: this.bounds(value.bounds),
        label: this.label(value.label),
        decisionServiceDividerLine: divider === undefined ? undefined : this.diBase('dmndi:DMNDecisionServiceDividerLine', divider, { waypoint: this.points(divider.waypoints) }),
        isListedInputData: value.isListedInputData,
        isCollapsed: value.isCollapsed,
      });
    }
    return this.diBase('dmndi:DMNEdge', value, {
      dmnElementRef: value.dmnElementRef,
      sourceElement: value.sourceElement,
      targetElement: value.targetElement,
      waypoint: this.points(value.waypoints),
      label: this.label(value.label),
    });
  }

  dmndi(value: DmnDi): El {
    return this.create('dmndi:DMNDI', {
      diagrams: value.diagrams.map((d: DmnDiagram) =>
        this.diBase('dmndi:DMNDiagram', d, {
          name: d.name,
          documentation: d.documentation,
          resolution: d.resolution,
          size: d.size === undefined ? undefined : this.create('dmndi:Size', { ...d.size }),
          useAlternativeInputDataShape: d.useAlternativeInputDataShape,
          diagramElements: d.elements.map((e) => this.diagramElement(e)),
        }),
      ),
      styles: value.styles.map((s) => this.style(s)),
    });
  }

  definitions(value: DmnDefinitions): El {
    const root = this.base('dmn:Definitions', value, {
      name: value.name,
      namespace: value.namespace,
      expressionLanguage: value.expressionLanguage,
      typeLanguage: value.typeLanguage,
      exporter: value.exporter,
      exporterVersion: value.exporterVersion,
      import: value.imports.map((i) => this.base('dmn:Import', i, { name: i.name, namespace: i.namespace, locationURI: i.locationURI, importType: i.importType })),
      itemDefinition: value.itemDefinitions.map((d) => this.itemDefinition(d)),
      drgElement: value.drgElements.map((d) => this.drgElement(d)),
      artifact: value.artifacts.map((a) => this.artifact(a)),
      elementCollection: value.elementCollections.map((c) => this.base('dmn:ElementCollection', c, { name: c.name, drgElement: this.hrefs(c.drgElements) })),
      businessContextElement: value.businessContextElements.map((b) => this.businessContext(b)),
      dmnDI: value.dmndi === undefined ? undefined : this.dmndi(value.dmndi),
    });
    return root;
  }
}

/**
 * moddle-xml writes only the namespace declarations its elements use, so a prefix that only attribute values use (DMNDI
 * QNames such as `include1:decision`) would be lost. Every declared prefix is put back on the root start tag.
 */
function keepDeclarations(xml: string, declarations: readonly { prefix: string; uri: string }[]): string {
  const start = /<([A-Za-z_][\w.-]*:)?definitions\b[^>]*>/.exec(xml);
  if (start === null) return xml;
  const tag = start[0];
  const declared = new Set([...tag.matchAll(/\sxmlns(?::([A-Za-z_][\w.-]*))?\s*=/g)].map((m) => m[1] ?? ''));
  const missing = declarations.filter((d) => !declared.has(d.prefix));
  if (missing.length === 0) return xml;
  const extra = missing.map((d) => ` ${d.prefix === '' ? 'xmlns' : `xmlns:${d.prefix}`}="${escapeAttribute(d.uri)}"`).join('');
  const close = tag.endsWith('/>') ? tag.length - 2 : tag.length - 1;
  return xml.slice(0, start.index) + tag.slice(0, close) + extra + tag.slice(close) + xml.slice(start.index + tag.length);
}

const LANGUAGE_KEYS = new Set(['expressionLanguage', 'typeLanguage', 'importType']);

/**
 * On conversion, attribute values that name a DMN MODEL or FEEL namespace of another version (expressionLanguage,
 * typeLanguage, importType of a DMN import) move to the target version's URI.
 */
function convertLanguageUris<T>(value: T, version: DmnVersion): T {
  const target = DMN_NAMESPACES[version];
  const map = new Map<string, string>();
  for (const ns of Object.values(DMN_NAMESPACES)) {
    map.set(ns.model, target.model);
    map.set(ns.feel, target.feel);
  }
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, LANGUAGE_KEYS.has(key) && typeof child === 'string' ? (map.get(child) ?? child) : visit(child)]));
  };
  return visit(value) as T;
}

/** Writes `DmnDefinitions` as DMN XML in `options.version` (default: the model's own version). */
export async function writeDmn(definitions: DmnDefinitions, options: DmnWriteOptions = {}): Promise<string> {
  const version = options.version ?? definitions.dmnVersion;
  if (DMN_NAMESPACES[version] === undefined) throw new DmnInterchangeError([{ code: 'dmn.interchange.unsupported-version', message: `cannot write DMN ${version}` }]);
  const problems = check(definitions, version);
  if (problems.length > 0) throw new DmnInterchangeError(problems);
  const prefixes = new Prefixes(definitions.namespaceDeclarations);
  const writer = new DefinitionsWriter(prefixes);
  const root = writer.definitions(version === definitions.dmnVersion ? definitions : convertLanguageUris(definitions, version));
  // Declarations go on the root, after the element's own foreign attributes were qualified (which may add prefixes).
  const declarations: Record<string, string> = {};
  for (const d of prefixes.declarations) declarations[d.prefix === '' ? 'xmlns' : `xmlns:${d.prefix}`] = d.uri;
  const own = { ...(root.$attrs ?? {}) };
  const rootAttrs = root.$attrs as Record<string, string>;
  for (const key of Object.keys(rootAttrs)) delete rootAttrs[key];
  Object.assign(rootAttrs, declarations, own);
  // The document's own DMNDI namespace is written back unless the model is converted to another DMN version.
  const declaredDmndi = definitions.namespaceDeclarations.find((d) => workingUri(d.uri) === DMN_NAMESPACES['1.5'].dmndi)?.uri;
  const dmndiUri = version === definitions.dmnVersion && declaredDmndi !== undefined ? declaredDmndi : DMN_NAMESPACES[version].dmndi;
  const xml = keepDeclarations(replacePlaceholders(writeXml(root, options.format ?? true), writer.foreignElements, prefixes), prefixes.declarations);
  return preserveWhitespace(denormalizeNamespaces(xml, version, dmndiUri));
}
