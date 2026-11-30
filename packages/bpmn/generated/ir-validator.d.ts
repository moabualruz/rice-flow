/* Generated from schema/bpmn-ir.schema.json. Do not edit; run npm run generate -w @moabualruz/rice-flow-bpmn. */
export interface IrSchemaError {
  readonly instancePath: string;
  readonly schemaPath: string;
  readonly keyword: string;
  readonly params: Record<string, unknown>;
  readonly message?: string;
}
export declare const validateBpmnIrSchema: ((data: unknown) => boolean) & { errors?: IrSchemaError[] | null };
