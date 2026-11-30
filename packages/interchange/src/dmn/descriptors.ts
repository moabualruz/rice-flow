// moddle packages for DMN 1.5. The MODEL package is derived from dmn-moddle's DMN 1.3 descriptor (MIT, see
// THIRD-PARTY-NOTICES in this package): the namespace moves to DMN 1.5, the DMN 1.4 boxed expressions (conditional,
// filter, for, some, every) and the DMN 1.5 `typeConstraint` are added, and two upstream deviations from the XSD are
// fixed (the `organizationUnit` element name and its href lists). DC, DI and DMNDI are written here from the OMG schemas
// (DMNDI15.xsd, DI.xsd, DC.xsd): references stay plain strings (QNames and IDREFs as written) so nothing is resolved
// or lost, and DMNStyle colors are elements as the schema says.
//
// One package set serves every supported version: the reader maps the DMN 1.3 and 1.4 MODEL namespaces and the DMNDI
// 1.2 and 1.3 namespaces onto these URIs, and the writer maps them back (namespaces.ts).
import dmn13 from 'dmn-moddle/resources/dmn/json/dmn13.json' with { type: 'json' };
import { DC_NAMESPACE, DI_NAMESPACE, DMN_NAMESPACES } from './versions.js';

interface Property {
  default?: unknown;
  name: string;
  type: string;
  isMany?: boolean;
  isAttr?: boolean;
  isBody?: boolean;
  isReference?: boolean;
  xml?: { serialize?: string };
  redefines?: string;
}
interface TypeDescriptor {
  name: string;
  superClass?: string[];
  isAbstract?: boolean;
  properties?: Property[];
}
export interface PackageDescriptor {
  name: string;
  prefix: string;
  uri: string;
  xml?: { tagAlias?: string };
  types: TypeDescriptor[];
  [key: string]: unknown;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const prop = (name: string, type: string, extra: Omit<Property, 'name' | 'type'> = {}): Property => ({ name, type, ...extra });
const element = (name: string, type: string, extra: Omit<Property, 'name' | 'type' | 'xml'> = {}): Property => prop(name, type, { ...extra, xml: { serialize: 'property' } });
const attr = (name: string, type = 'String'): Property => prop(name, type, { isAttr: true });

function dmnModel(): PackageDescriptor {
  const pkg = clone(dmn13) as unknown as PackageDescriptor;
  pkg.uri = DMN_NAMESPACES['1.5'].model;
  // Schema defaults are dropped: moddle would report a default as present and omit it on write, so presence would not
  // round trip. The typed model documents each default and consumers apply it.
  for (const t of pkg.types) for (const p of t.properties ?? []) delete (p as { default?: unknown }).default;
  const type = (name: string): TypeDescriptor => {
    const found = pkg.types.find((t) => t.name === name);
    if (!found) throw new Error(`dmn-moddle descriptor lacks ${name}`);
    return found;
  };
  // DMN 1.5: typeConstraint follows allowedValues in tItemDefinition.
  const itemDefinition = type('ItemDefinition').properties as Property[];
  itemDefinition.splice(itemDefinition.findIndex((p) => p.name === 'allowedValues') + 1, 0, element('typeConstraint', 'UnaryTests'));
  // The XSD element is organizationUnit, with tDMNElementReference children.
  const unit = type('OrganisationalUnit');
  unit.name = 'OrganizationUnit';
  unit.properties = [element('decisionMade', 'DMNElementReference', { isMany: true }), element('decisionOwned', 'DMNElementReference', { isMany: true })];
  // DMN 1.4 boxed expressions.
  pkg.types.push(
    { name: 'ChildExpression', properties: [attr('id'), prop('value', 'Expression')] },
    { name: 'TypedChildExpression', superClass: ['ChildExpression'], properties: [attr('typeRef')] },
    { name: 'Iterator', isAbstract: true, superClass: ['Expression'], properties: [element('in', 'TypedChildExpression'), attr('iteratorVariable')] },
    { name: 'For', superClass: ['Iterator'], properties: [element('return', 'ChildExpression')] },
    { name: 'Quantified', isAbstract: true, superClass: ['Iterator'], properties: [element('satisfies', 'ChildExpression')] },
    { name: 'Every', superClass: ['Quantified'] },
    { name: 'Some', superClass: ['Quantified'] },
    { name: 'Conditional', superClass: ['Expression'], properties: [element('if', 'ChildExpression'), element('then', 'ChildExpression'), element('else', 'ChildExpression')] },
    { name: 'Filter', superClass: ['Expression'], properties: [element('in', 'ChildExpression'), element('match', 'ChildExpression')] },
  );
  return pkg;
}

const dc: PackageDescriptor = {
  name: 'DC',
  prefix: 'dc',
  uri: DC_NAMESPACE,
  types: [
    { name: 'Dimension', properties: [attr('width', 'Real'), attr('height', 'Real')] },
    { name: 'Bounds', properties: [attr('x', 'Real'), attr('y', 'Real'), attr('width', 'Real'), attr('height', 'Real')] },
    { name: 'Point', properties: [attr('x', 'Real'), attr('y', 'Real')] },
    { name: 'Color', properties: [attr('red', 'Integer'), attr('green', 'Integer'), attr('blue', 'Integer')] },
  ],
};

const di: PackageDescriptor = {
  name: 'DI',
  prefix: 'di',
  uri: DI_NAMESPACE,
  xml: { tagAlias: 'lowerCase' },
  types: [
    { name: 'Extension', properties: [prop('values', 'Element', { isMany: true })] },
    { name: 'DiagramElement', isAbstract: true, properties: [prop('extension', 'Extension'), prop('style', 'Style'), attr('sharedStyle'), attr('id')] },
    { name: 'Diagram', isAbstract: true, superClass: ['DiagramElement'], properties: [attr('name'), attr('documentation'), attr('resolution', 'Real')] },
    { name: 'Shape', isAbstract: true, superClass: ['DiagramElement'], properties: [prop('bounds', 'dc:Bounds')] },
    { name: 'Edge', isAbstract: true, superClass: ['DiagramElement'], properties: [element('waypoint', 'dc:Point', { isMany: true })] },
    { name: 'Style', isAbstract: true, properties: [prop('extension', 'Extension'), attr('id')] },
  ],
};

const dmndi: PackageDescriptor = {
  name: 'DMNDI',
  prefix: 'dmndi',
  uri: DMN_NAMESPACES['1.5'].dmndi,
  types: [
    { name: 'DMNDI', properties: [prop('diagrams', 'DMNDiagram', { isMany: true }), prop('styles', 'DMNStyle', { isMany: true })] },
    { name: 'Size', superClass: ['dc:Dimension'] },
    {
      name: 'DMNDiagram',
      superClass: ['di:Diagram'],
      properties: [prop('size', 'Size'), prop('diagramElements', 'DMNDiagramElement', { isMany: true }), attr('useAlternativeInputDataShape', 'Boolean')],
    },
    { name: 'DMNDiagramElement', isAbstract: true, superClass: ['di:DiagramElement'], properties: [attr('dmnElementRef')] },
    {
      name: 'DMNShape',
      superClass: ['di:Shape', 'DMNDiagramElement'],
      properties: [
        prop('label', 'DMNLabel'),
        prop('decisionServiceDividerLine', 'DMNDecisionServiceDividerLine'),
        attr('isListedInputData', 'Boolean'),
        attr('isCollapsed', 'Boolean'),
      ],
    },
    { name: 'DMNEdge', superClass: ['di:Edge', 'DMNDiagramElement'], properties: [prop('label', 'DMNLabel'), attr('sourceElement'), attr('targetElement')] },
    { name: 'DMNDecisionServiceDividerLine', superClass: ['di:Edge'] },
    { name: 'DMNLabel', superClass: ['di:Shape'], properties: [prop('text', 'Text')] },
    { name: 'Text', properties: [prop('text', 'String', { isBody: true })] },
    { name: 'FillColor', superClass: ['dc:Color'] },
    { name: 'StrokeColor', superClass: ['dc:Color'] },
    { name: 'FontColor', superClass: ['dc:Color'] },
    {
      name: 'DMNStyle',
      superClass: ['di:Style'],
      properties: [
        prop('fillColor', 'FillColor'),
        prop('strokeColor', 'StrokeColor'),
        prop('fontColor', 'FontColor'),
        attr('fontFamily'),
        attr('fontSize', 'Real'),
        attr('fontItalic', 'Boolean'),
        attr('fontBold', 'Boolean'),
        attr('fontUnderline', 'Boolean'),
        attr('fontStrikeThrough', 'Boolean'),
        attr('labelHorizontalAlignement'),
        attr('labelVerticalAlignment'),
      ],
    },
  ],
};

/** The moddle packages: DMN 1.5 MODEL, DMNDI 1.5, DC and DI. */
export function dmnPackages(): Record<string, PackageDescriptor> {
  return { dmn: dmnModel(), dmndi: clone(dmndi), dc: clone(dc), di: clone(di) };
}
