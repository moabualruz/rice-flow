import { readFileSync } from 'node:fs';
import { ingestCamunda7 } from '../dist/index.js';
import { feel, strip } from './feel-compiler.mjs';
const xml = readFileSync(new URL('./fixtures/owned/camunda7-all-extensions.bpmn', import.meta.url), 'utf8');
const r = await ingestCamunda7(xml, { feel });
console.log(JSON.stringify(strip(r.fragments), null, 1));
for (const d of r.diagnostics) console.log(d.severity, d.code, d.element ?? '', d.message.slice(0, 140));
