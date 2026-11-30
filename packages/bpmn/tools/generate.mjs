// Generates the portable IR schema validator from schema/bpmn-ir.schema.json into generated/ (committed).
//
//   node tools/generate.mjs           write generated/ir-validator.js and generated/ir-validator.d.ts
//   node tools/generate.mjs --check   regenerate in memory and fail on drift
//
// The output is ajv standalone ESM with no runtime import, so it runs in the Temporal workflow sandbox, browsers and
// Hermes. Keywords that need an ajv runtime helper (minLength, maxLength, uniqueItems, formats) are refused.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import standaloneCode from 'ajv/dist/standalone/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const schema = JSON.parse(await readFile(resolve(root, 'schema/bpmn-ir.schema.json'), 'utf8'));

const ajv = new Ajv({ strict: true, allErrors: true, inlineRefs: false, code: { source: true, esm: true, lines: true } });
ajv.addSchema(schema);
ajv.getSchema(schema.$id);
const banner = '/* Generated from schema/bpmn-ir.schema.json. Do not edit; run npm run generate -w @moabualruz/rice-flow-bpmn. */';
const code = `${banner}\n${standaloneCode(ajv, { validateBpmnIrSchema: schema.$id })}\n`;
if (/\brequire\s*\(/.test(code) || /\bnode:/.test(code) || /^\s*import\s/m.test(code)) throw new Error('generated IR validator contains a nonportable runtime import');

const declarations = `${banner}
export interface IrSchemaError {
  readonly instancePath: string;
  readonly schemaPath: string;
  readonly keyword: string;
  readonly params: Record<string, unknown>;
  readonly message?: string;
}
export declare const validateBpmnIrSchema: ((data: unknown) => boolean) & { errors?: IrSchemaError[] | null };
`;

const outputs = { 'generated/ir-validator.js': code, 'generated/ir-validator.d.ts': declarations };
let drift = false;
for (const [path, text] of Object.entries(outputs)) {
  const target = resolve(root, path);
  if (check) {
    const current = await readFile(target, 'utf8').catch(() => '');
    if (current !== text) {
      console.error(`generate: ${path} is out of date; run npm run generate -w @moabualruz/rice-flow-bpmn`);
      drift = true;
    }
  } else await writeFile(target, text);
}
if (drift) process.exitCode = 1;
