// Typed DMN 1.5 model (`DmnDefinitions`), the contract between the interchange reader and writer and every DMN consumer
// (the DMN evaluator, Camunda ingest and the API). It is plain JSON: no class instances, no cycles, no moddle objects.
//
// Shape rules:
// - Every element kind carries a `kind` discriminator; arrays keep document order.
// - Optional attributes stay absent when the XML omits them. Schema defaults (hit policy UNIQUE, function kind FEEL,
//   isCollection false, ...) are documented on the field and applied by consumers, so write back is faithful.
// - Text (FEEL sources, names, descriptions) is kept exactly as read. Whitespace-only element values are written as CDATA.
// - References stay as written: `DmnHref.href` ("#id" or "<namespace>#id") and DMNDI QNames ("prefix:id"). The
//   declared prefixes are in `DmnDefinitions.namespaceDeclarations`.
// - Content outside the DMN, DMNDI, DC and DI namespaces (vendor extension elements and attributes) is kept as
//   `XmlForeignElement` and `XmlForeignAttribute` so it round trips.

/** The DMN versions the reader accepts and the writer emits. The typed model is the DMN 1.5 superset. */
export type DmnVersion = '1.3' | '1.4' | '1.5';

/** An attribute outside the DMN namespaces. `namespace` is the namespace URI, or '' for an unqualified attribute. */
export interface XmlForeignAttribute {
  readonly namespace: string;
  readonly name: string;
  readonly value: string;
}

/** An element outside the DMN namespaces, kept as a generic XML tree. */
export interface XmlForeignElement {
  readonly namespace: string;
  readonly name: string;
  readonly attributes: readonly XmlForeignAttribute[];
  readonly children: readonly XmlForeignElement[];
  /** Concatenated character content, when the element has any. */
  readonly text?: string;
  /** In mixed content, the position in text of each child, in order. */
  readonly childOffsets?: readonly number[];
}

/** tDMNElement: the common base. */
export interface DmnElementBase {
  readonly id?: string;
  readonly label?: string;
  readonly description?: string;
  /** Children of `extensionElements`, in order. Absent when the element has no `extensionElements`. */
  readonly extensionElements?: readonly XmlForeignElement[];
  /** Attributes in other namespaces (tDMNElement allows `##other`). */
  readonly otherAttributes?: readonly XmlForeignAttribute[];
}

/** tNamedElement. */
export interface DmnNamedElementBase extends DmnElementBase {
  readonly name: string;
}

/** tDMNElementReference: `href` is "#id" for a local element or "<namespace>#id" for an imported one. */
export interface DmnHref {
  readonly href: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Definitions, imports and item definitions

export interface DmnDefinitions extends DmnNamedElementBase {
  readonly kind: 'definitions';
  /** The DMN version of the MODEL namespace the document used (or the writer should use). */
  readonly dmnVersion: DmnVersion;
  readonly namespace: string;
  /** Default `https://www.omg.org/spec/DMN/20230324/FEEL/` for DMN 1.5. */
  readonly expressionLanguage?: string;
  /** Default `https://www.omg.org/spec/DMN/20230324/FEEL/` for DMN 1.5. */
  readonly typeLanguage?: string;
  readonly exporter?: string;
  readonly exporterVersion?: string;
  /**
   * Every `xmlns` declaration on the root element, prefix ('' for the default namespace) to URI, then any nested declaration
   * whose prefix the root does not declare. Order is not significant: the writer puts them all on the root and may reorder them.
   */
  readonly namespaceDeclarations: readonly { readonly prefix: string; readonly uri: string }[];
  readonly imports: readonly DmnImport[];
  readonly itemDefinitions: readonly DmnItemDefinition[];
  readonly drgElements: readonly DmnDrgElement[];
  readonly artifacts: readonly DmnArtifact[];
  readonly elementCollections: readonly DmnElementCollection[];
  readonly businessContextElements: readonly DmnBusinessContextElement[];
  readonly dmndi?: DmnDi;
}

/** tImport. `name` is the import prefix used in FEEL and typeRefs ("myimport.tPerson"). */
export interface DmnImport extends DmnNamedElementBase {
  readonly kind: 'import';
  readonly namespace: string;
  readonly locationURI?: string;
  /** The DMN MODEL namespace URI for a DMN import, or another language URI (PMML, XSD). */
  readonly importType: string;
}

/** tItemDefinition. `isCollection` default false. */
export interface DmnItemDefinition extends DmnNamedElementBase {
  readonly kind: 'itemDefinition';
  readonly typeRef?: string;
  readonly typeLanguage?: string;
  readonly isCollection?: boolean;
  readonly allowedValues?: DmnUnaryTests;
  /** DMN 1.5: constraint checked against the whole value (for a collection, the list itself). */
  readonly typeConstraint?: DmnUnaryTests;
  readonly itemComponents: readonly DmnItemDefinition[];
  readonly functionItem?: DmnFunctionItem;
}

/** tFunctionItem: a function type signature. */
export interface DmnFunctionItem extends DmnElementBase {
  readonly kind: 'functionItem';
  readonly outputTypeRef?: string;
  readonly parameters: readonly DmnInformationItem[];
}

/** tInformationItem: a typed variable. */
export interface DmnInformationItem extends DmnNamedElementBase {
  readonly kind: 'informationItem';
  readonly typeRef?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// DRG elements and requirements

export type DmnDrgElement = DmnDecision | DmnInputData | DmnBusinessKnowledgeModel | DmnDecisionService | DmnKnowledgeSource;

export interface DmnInformationRequirement extends DmnElementBase {
  readonly kind: 'informationRequirement';
  readonly requiredDecision?: DmnHref;
  readonly requiredInput?: DmnHref;
}

export interface DmnKnowledgeRequirement extends DmnElementBase {
  readonly kind: 'knowledgeRequirement';
  readonly requiredKnowledge: DmnHref;
}

export interface DmnAuthorityRequirement extends DmnElementBase {
  readonly kind: 'authorityRequirement';
  readonly requiredDecision?: DmnHref;
  readonly requiredInput?: DmnHref;
  readonly requiredAuthority?: DmnHref;
}

export interface DmnDecision extends DmnNamedElementBase {
  readonly kind: 'decision';
  readonly question?: string;
  readonly allowedAnswers?: string;
  readonly variable?: DmnInformationItem;
  readonly informationRequirements: readonly DmnInformationRequirement[];
  readonly knowledgeRequirements: readonly DmnKnowledgeRequirement[];
  readonly authorityRequirements: readonly DmnAuthorityRequirement[];
  readonly supportedObjectives: readonly DmnHref[];
  readonly impactedPerformanceIndicators: readonly DmnHref[];
  readonly decisionMakers: readonly DmnHref[];
  readonly decisionOwners: readonly DmnHref[];
  readonly usingProcesses: readonly DmnHref[];
  readonly usingTasks: readonly DmnHref[];
  /** The decision's boxed expression (`decisionLogic` in the metamodel). */
  readonly decisionLogic?: DmnExpression;
}

export interface DmnInputData extends DmnNamedElementBase {
  readonly kind: 'inputData';
  readonly variable?: DmnInformationItem;
}

export interface DmnBusinessKnowledgeModel extends DmnNamedElementBase {
  readonly kind: 'businessKnowledgeModel';
  readonly variable?: DmnInformationItem;
  readonly encapsulatedLogic?: DmnFunctionDefinition;
  readonly knowledgeRequirements: readonly DmnKnowledgeRequirement[];
  readonly authorityRequirements: readonly DmnAuthorityRequirement[];
}

export interface DmnDecisionService extends DmnNamedElementBase {
  readonly kind: 'decisionService';
  readonly variable?: DmnInformationItem;
  readonly outputDecisions: readonly DmnHref[];
  readonly encapsulatedDecisions: readonly DmnHref[];
  readonly inputDecisions: readonly DmnHref[];
  readonly inputData: readonly DmnHref[];
}

export interface DmnKnowledgeSource extends DmnNamedElementBase {
  readonly kind: 'knowledgeSource';
  readonly authorityRequirements: readonly DmnAuthorityRequirement[];
  readonly type?: string;
  readonly owner?: DmnHref;
  readonly locationURI?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Boxed expressions

export type DmnExpression =
  | DmnLiteralExpression
  | DmnDecisionTable
  | DmnContext
  | DmnInvocation
  | DmnList
  | DmnRelation
  | DmnFunctionDefinition
  | DmnConditional
  | DmnFilter
  | DmnFor
  | DmnQuantified;

export type DmnExpressionKind = DmnExpression['kind'];

/** tExpression: every boxed expression may carry a typeRef. */
export interface DmnExpressionBase extends DmnElementBase {
  readonly typeRef?: string;
}

export interface DmnImportedValues extends DmnElementBase {
  readonly kind: 'importedValues';
  readonly namespace: string;
  readonly locationURI?: string;
  readonly importType: string;
  readonly name?: string;
  readonly importedElement: string;
  readonly expressionLanguage?: string;
}

export interface DmnLiteralExpression extends DmnExpressionBase {
  readonly kind: 'literalExpression';
  /** The expression source (FEEL unless `expressionLanguage` says otherwise). Absent when the `text` child is absent. */
  readonly text?: string;
  readonly expressionLanguage?: string;
  readonly importedValues?: DmnImportedValues;
}

/** tUnaryTests: the source of a unary tests list (decision table input entries, allowed values, type constraints). */
export interface DmnUnaryTests extends DmnElementBase {
  readonly kind: 'unaryTests';
  readonly typeRef?: string;
  readonly text: string;
  readonly expressionLanguage?: string;
}

export type DmnHitPolicy = 'UNIQUE' | 'FIRST' | 'PRIORITY' | 'ANY' | 'COLLECT' | 'RULE ORDER' | 'OUTPUT ORDER';
export type DmnBuiltinAggregator = 'SUM' | 'COUNT' | 'MIN' | 'MAX';
export type DmnDecisionTableOrientation = 'Rule-as-Row' | 'Rule-as-Column' | 'CrossTable';

export interface DmnInputClause extends DmnElementBase {
  readonly kind: 'inputClause';
  readonly inputExpression?: DmnLiteralExpression;
  readonly inputValues?: DmnUnaryTests;
}

export interface DmnOutputClause extends DmnElementBase {
  readonly kind: 'outputClause';
  readonly name?: string;
  readonly typeRef?: string;
  readonly outputValues?: DmnUnaryTests;
  readonly defaultOutputEntry?: DmnLiteralExpression;
}

export interface DmnRuleAnnotationClause {
  readonly kind: 'ruleAnnotationClause';
  readonly name?: string;
}

export interface DmnRuleAnnotation {
  readonly kind: 'ruleAnnotation';
  readonly text?: string;
}

export interface DmnDecisionRule extends DmnElementBase {
  readonly kind: 'decisionRule';
  readonly inputEntries: readonly DmnUnaryTests[];
  readonly outputEntries: readonly DmnLiteralExpression[];
  readonly annotationEntries: readonly DmnRuleAnnotation[];
}

/** tDecisionTable. Defaults: hitPolicy UNIQUE, preferredOrientation Rule-as-Row. */
export interface DmnDecisionTable extends DmnExpressionBase {
  readonly kind: 'decisionTable';
  readonly inputs: readonly DmnInputClause[];
  readonly outputs: readonly DmnOutputClause[];
  readonly annotations: readonly DmnRuleAnnotationClause[];
  readonly rules: readonly DmnDecisionRule[];
  readonly hitPolicy?: DmnHitPolicy;
  readonly aggregation?: DmnBuiltinAggregator;
  readonly preferredOrientation?: DmnDecisionTableOrientation;
  readonly outputLabel?: string;
}

/** tContextEntry: an entry without `variable` is the context's final result entry. */
export interface DmnContextEntry extends DmnElementBase {
  readonly kind: 'contextEntry';
  readonly variable?: DmnInformationItem;
  readonly value?: DmnExpression;
}

export interface DmnContext extends DmnExpressionBase {
  readonly kind: 'context';
  readonly contextEntries: readonly DmnContextEntry[];
}

export interface DmnBinding {
  readonly kind: 'binding';
  readonly parameter: DmnInformationItem;
  /** The bound expression; absent means null. */
  readonly bindingFormula?: DmnExpression;
}

export interface DmnInvocation extends DmnExpressionBase {
  readonly kind: 'invocation';
  readonly calledFunction?: DmnExpression;
  readonly bindings: readonly DmnBinding[];
}

export interface DmnList extends DmnExpressionBase {
  readonly kind: 'list';
  readonly elements: readonly DmnExpression[];
}

export interface DmnRelation extends DmnExpressionBase {
  readonly kind: 'relation';
  readonly columns: readonly DmnInformationItem[];
  readonly rows: readonly DmnList[];
}

/** tFunctionKind. Default FEEL. */
export type DmnFunctionKind = 'FEEL' | 'Java' | 'PMML';

export interface DmnFunctionDefinition extends DmnExpressionBase {
  readonly kind: 'functionDefinition';
  readonly formalParameters: readonly DmnInformationItem[];
  readonly body?: DmnExpression;
  readonly functionKind?: DmnFunctionKind;
}

/** tChildExpression (DMN 1.4): a wrapper with its own optional id around one expression. */
export interface DmnChildExpression {
  readonly id?: string;
  readonly expression: DmnExpression;
}

/** tTypedChildExpression (DMN 1.4). */
export interface DmnTypedChildExpression extends DmnChildExpression {
  readonly typeRef?: string;
}

/** tConditional (DMN 1.4): if, then, else. */
export interface DmnConditional extends DmnExpressionBase {
  readonly kind: 'conditional';
  readonly if: DmnChildExpression;
  readonly then: DmnChildExpression;
  readonly else: DmnChildExpression;
}

/** tFilter (DMN 1.4): `in[match]`. */
export interface DmnFilter extends DmnExpressionBase {
  readonly kind: 'filter';
  readonly in: DmnChildExpression;
  readonly match: DmnChildExpression;
}

/** tFor (DMN 1.4): `for iteratorVariable in in return return`. */
export interface DmnFor extends DmnExpressionBase {
  readonly kind: 'for';
  readonly iteratorVariable?: string;
  readonly in: DmnTypedChildExpression;
  readonly return: DmnChildExpression;
}

/** tQuantified (DMN 1.4): `some` or `every iteratorVariable in in satisfies satisfies`. */
export interface DmnQuantified extends DmnExpressionBase {
  readonly kind: 'some' | 'every';
  readonly iteratorVariable?: string;
  readonly in: DmnTypedChildExpression;
  readonly satisfies: DmnChildExpression;
}

// ---------------------------------------------------------------------------------------------------------------
// Artifacts, collections and business context

export type DmnArtifact = DmnTextAnnotation | DmnAssociation | DmnGroup;

export interface DmnTextAnnotation extends DmnElementBase {
  readonly kind: 'textAnnotation';
  readonly text?: string;
  /** Default `text/plain`. */
  readonly textFormat?: string;
}

export interface DmnAssociation extends DmnElementBase {
  readonly kind: 'association';
  readonly sourceRef: DmnHref;
  readonly targetRef: DmnHref;
  /** Default None. */
  readonly associationDirection?: 'None' | 'One' | 'Both';
}

export interface DmnGroup extends DmnElementBase {
  readonly kind: 'group';
  readonly name?: string;
}

export interface DmnElementCollection extends DmnNamedElementBase {
  readonly kind: 'elementCollection';
  readonly drgElements: readonly DmnHref[];
}

export type DmnBusinessContextElement = DmnPerformanceIndicator | DmnOrganizationUnit;

export interface DmnPerformanceIndicator extends DmnNamedElementBase {
  readonly kind: 'performanceIndicator';
  readonly URI?: string;
  readonly impactingDecisions: readonly DmnHref[];
}

export interface DmnOrganizationUnit extends DmnNamedElementBase {
  readonly kind: 'organizationUnit';
  readonly URI?: string;
  readonly decisionMade: readonly DmnHref[];
  readonly decisionOwned: readonly DmnHref[];
}

// ---------------------------------------------------------------------------------------------------------------
// Diagram interchange (DMNDI, DC, DI)

export interface DcBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DcPoint {
  readonly x: number;
  readonly y: number;
}

export interface DcColor {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
}

export type DcAlignmentKind = 'start' | 'end' | 'center';

export interface DmnStyle {
  readonly id?: string;
  readonly fillColor?: DcColor;
  readonly strokeColor?: DcColor;
  readonly fontColor?: DcColor;
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly fontItalic?: boolean;
  readonly fontBold?: boolean;
  readonly fontUnderline?: boolean;
  readonly fontStrikeThrough?: boolean;
  /** Spelled `labelHorizontalAlignement` in the DMNDI schema; the reader and writer map it. */
  readonly labelHorizontalAlignment?: DcAlignmentKind;
  readonly labelVerticalAlignment?: DcAlignmentKind;
  readonly extension?: readonly XmlForeignElement[];
  readonly otherAttributes?: readonly XmlForeignAttribute[];
}

export interface DmnDiLabel {
  readonly id?: string;
  readonly bounds?: DcBounds;
  readonly text?: string;
  readonly sharedStyle?: string;
  readonly style?: DmnStyle;
  readonly extension?: readonly XmlForeignElement[];
  readonly otherAttributes?: readonly XmlForeignAttribute[];
}

interface DmnDiagramElementBase {
  readonly id?: string;
  /** The IDREF of a shared `DMNStyle`. */
  readonly sharedStyle?: string;
  readonly style?: DmnStyle;
  readonly label?: DmnDiLabel;
  readonly extension?: readonly XmlForeignElement[];
  readonly otherAttributes?: readonly XmlForeignAttribute[];
}

export interface DmnShape extends DmnDiagramElementBase {
  readonly kind: 'shape';
  /** QName of the DMN element, as written ("dmn:decision1", "include1:decision2" or "decision1"). */
  readonly dmnElementRef: string;
  readonly bounds?: DcBounds;
  readonly isListedInputData?: boolean;
  readonly isCollapsed?: boolean;
  readonly decisionServiceDividerLine?: DmnDecisionServiceDividerLine;
}

export interface DmnDecisionServiceDividerLine {
  readonly id?: string;
  readonly waypoints: readonly DcPoint[];
  readonly sharedStyle?: string;
  readonly style?: DmnStyle;
  readonly extension?: readonly XmlForeignElement[];
  readonly otherAttributes?: readonly XmlForeignAttribute[];
}

export interface DmnEdge extends DmnDiagramElementBase {
  readonly kind: 'edge';
  readonly dmnElementRef: string;
  readonly sourceElement?: string;
  readonly targetElement?: string;
  readonly waypoints: readonly DcPoint[];
}

export interface DmnDiagram {
  readonly id?: string;
  readonly name?: string;
  readonly documentation?: string;
  readonly resolution?: number;
  readonly sharedStyle?: string;
  readonly style?: DmnStyle;
  readonly size?: { readonly width: number; readonly height: number };
  /** DMNDI 1.5. */
  readonly useAlternativeInputDataShape?: boolean;
  readonly elements: readonly (DmnShape | DmnEdge)[];
  readonly extension?: readonly XmlForeignElement[];
  readonly otherAttributes?: readonly XmlForeignAttribute[];
}

export interface DmnDi {
  readonly diagrams: readonly DmnDiagram[];
  readonly styles: readonly DmnStyle[];
}

// ---------------------------------------------------------------------------------------------------------------
// Reader and writer contract

/** A reader or writer finding. Codes are stable (`dmn.interchange.*`). */
export interface DmnInterchangeDiagnostic {
  readonly code: string;
  readonly message: string;
  /** The id or name of the element concerned, when known. */
  readonly element?: string;
}

export interface DmnParseResult {
  readonly definitions: DmnDefinitions;
  /** Non-fatal findings: unknown DMN elements dropped, unresolved prefixes, and so on. */
  readonly warnings: readonly DmnInterchangeDiagnostic[];
}

export interface DmnWriteOptions {
  /** The MODEL namespace version to emit. Default: `definitions.dmnVersion`. Emitting 1.3 or 1.4 refuses newer constructs. */
  readonly version?: DmnVersion;
  /** Pretty print. Default true. */
  readonly format?: boolean;
}

/** Parses DMN 1.3, 1.4 or 1.5 XML. Rejects with a `DmnInterchangeError` when the document is not DMN or not well formed. */
export type DmnReader = (xml: string) => Promise<DmnParseResult>;

/** Writes `DmnDefinitions` as DMN XML. Rejects with a `DmnInterchangeError` when the model cannot be expressed. */
export type DmnWriter = (definitions: DmnDefinitions, options?: DmnWriteOptions) => Promise<string>;
