// bpmn-moddle 10.3.1 ships types for its metamodel only (`bpmn-moddle/types`), not for its entry; this declares the part
// of the entry the reader and writer use.
declare module 'bpmn-moddle' {
  export interface ModdleWarning {
    readonly message: string;
    readonly element?: { readonly id?: string; readonly $type?: string };
    readonly property?: string;
    readonly value?: unknown;
  }
  export interface FromXmlResult {
    readonly rootElement: { readonly $type: string; readonly [key: string]: unknown };
    readonly warnings: readonly ModdleWarning[];
  }
  export class BpmnModdle {
    constructor(packages?: Record<string, object>, options?: Record<string, unknown>);
    fromXML(xml: string, typeName?: string, options?: Record<string, unknown>): Promise<FromXmlResult>;
    toXML(element: object, options?: { format?: boolean; preamble?: boolean }): Promise<{ xml: string }>;
  }
}
