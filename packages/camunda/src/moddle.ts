// The moddle stack with the Camunda descriptors: bpmn-moddle plus zeebe-bpmn-moddle (Camunda 8, `zeebe:*`) or
// camunda-bpmn-moddle (Camunda 7, `camunda:*`). The two descriptors both extend flow elements with `modelerTemplate`, so
// moddle refuses to load them together; each dialect gets its own instance. Deploy time only; nothing here runs in a
// workflow. XML parse and write sit behind these functions so the interchange package can take them over.
import { BpmnModdle } from 'bpmn-moddle';
import camundaDescriptor from 'camunda-bpmn-moddle/resources/camunda.json' with { type: 'json' };
import zeebeDescriptor from 'zeebe-bpmn-moddle/resources/zeebe.json' with { type: 'json' };

export const ZEEBE_NS = 'http://camunda.org/schema/zeebe/1.0';
export const CAMUNDA_NS = 'http://camunda.org/schema/1.0/bpmn';
export const MODELER_NS = 'http://camunda.org/schema/modeler/1.0';

export type Dialect = 'camunda8' | 'camunda7' | 'bpmn';

// A moddle element as the descriptors shape it. Descriptor properties are read with `get` and written with `set`.
export interface ModdleElement {
  readonly $type: string;
  $parent?: ModdleElement;
  $attrs?: Record<string, string>;
  get(name: string): unknown;
  set(name: string, value: unknown): void;
  readonly [key: string]: unknown;
}

export interface CamundaModdle {
  readonly dialect: Dialect;
  create(type: string, attrs?: Record<string, unknown>): ModdleElement;
  fromXML(xml: string, typeName?: string): Promise<{ rootElement: ModdleElement; elementsById: Record<string, ModdleElement>; warnings: { message: string }[] }>;
  toXML(element: ModdleElement, options?: { format?: boolean }): Promise<{ xml: string }>;
}

export interface ParseResult {
  readonly dialect: Dialect;
  readonly definitions: ModdleElement;
  readonly elementsById: Readonly<Record<string, ModdleElement>>;
  readonly warnings: readonly string[];
}

export function createModdle(dialect: Dialect): CamundaModdle {
  const packages: Record<string, unknown> = dialect === 'camunda8' ? { zeebe: zeebeDescriptor } : dialect === 'camunda7' ? { camunda: camundaDescriptor } : {};
  const moddle = new BpmnModdle(packages) as unknown as Omit<CamundaModdle, 'dialect'>;
  return Object.assign(moddle, { dialect }) as CamundaModdle;
}

// Camunda Modeler records the target in `modeler:executionPlatform`; without it the extension namespaces in use decide.
// Both namespaces present (a half migrated model) reads as Camunda 8, the newer dialect.
export function detectDialect(xml: string): Dialect {
  const platform = /executionPlatform\s*=\s*"([^"]*)"/.exec(xml)?.[1];
  if (platform === 'Camunda Cloud') return 'camunda8';
  if (platform === 'Camunda Platform') return 'camunda7';
  if (xml.includes(ZEEBE_NS)) return 'camunda8';
  if (xml.includes(CAMUNDA_NS)) return 'camunda7';
  return 'bpmn';
}

export async function parseBpmn(xml: string, dialect: Dialect = detectDialect(xml)): Promise<ParseResult> {
  const { rootElement, elementsById, warnings } = await createModdle(dialect).fromXML(xml, 'bpmn:Definitions');
  return { dialect, definitions: rootElement, elementsById, warnings: warnings.map((w) => w.message) };
}

export async function writeBpmn(definitions: ModdleElement, dialect: Dialect): Promise<string> {
  return (await createModdle(dialect).toXML(definitions, { format: true })).xml;
}
