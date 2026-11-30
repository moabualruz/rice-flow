// moddle-xml ships no type declarations; this covers the surface the DMN reader and writer use.
declare module 'moddle-xml' {
  export class Reader {
    constructor(options: { model: unknown; lax?: boolean });
    handler(typeName: string): unknown;
    fromXML(xml: string, handler: unknown): Promise<unknown>;
  }
  export class Writer {
    constructor(options?: { format?: boolean; preamble?: boolean });
    toXML(element: unknown): string;
  }
}
