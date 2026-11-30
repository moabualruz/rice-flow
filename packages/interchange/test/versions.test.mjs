import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DMN_NAMESPACES, DmnInterchangeError, dmnVersionOf } from '../src/index.ts';

test('every supported DMN version maps its MODEL namespace back to itself', () => {
  for (const [version, ns] of Object.entries(DMN_NAMESPACES)) assert.equal(dmnVersionOf(ns.model), version);
  assert.equal(dmnVersionOf('http://www.omg.org/spec/DMN/20180521/MODEL/'), undefined);
});

test('the DMN 1.5 namespaces match the OMG schema', () => {
  assert.deepEqual(DMN_NAMESPACES['1.5'], {
    model: 'https://www.omg.org/spec/DMN/20230324/MODEL/',
    dmndi: 'https://www.omg.org/spec/DMN/20230324/DMNDI/',
    feel: 'https://www.omg.org/spec/DMN/20230324/FEEL/',
  });
});

test('the interchange error carries its diagnostics', () => {
  const error = new DmnInterchangeError([{ code: 'dmn.interchange.not-dmn', message: 'root is not definitions' }]);
  assert.equal(error.diagnostics[0].code, 'dmn.interchange.not-dmn');
  assert.match(error.message, /not-dmn/);
});

test('the type-only entry has no runtime imports, so portable consumers can import the model', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/dmn/types.ts', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s+(?!type\b)/m.test(source), false);
  assert.equal(/^\s*export\s+(?!(type|interface)\b)/m.test(source), false);
});
