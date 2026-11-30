// Loads the vendored, digest-verified corpus and enumerates every active test case (the unit the published TCK results
// count) with its result nodes. Denominators are measured and checked against RECORDED_DENOMINATORS; any difference
// throws. Test XML is parsed with fast-xml-parser, independent of every engine under test; XML comments are inactive.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { ALL_LEVELS, CORPUS_DIR, type TckLevel } from './pin.js';
import { type CorpusPin, RECORDED_CORPUS, verifyCorpus } from './provenance.js';
import type { TckValue } from './values.js';

export const TESTCASE_NAMESPACE = 'http://www.omg.org/spec/DMN/20160719/testcase';

/** The key the published results use: directory (level/dir), test file name without `.xml`, test case id. */
export interface TckCaseKey {
  readonly folder: string;
  readonly testFile: string;
  readonly id: string;
}

export const keyString = (key: TckCaseKey): string => `${key.folder}/${key.testFile}#${key.id}`;

export interface TckResultNode {
  readonly name: string;
  readonly namespace?: string;
  /** The `type` attribute (`decision`, `bkm`, ...), when present. */
  readonly type?: string;
  readonly errorResult: boolean;
  readonly expected: TckValue;
}

export interface TckInputNode {
  readonly name: string;
  readonly namespace?: string;
  readonly value: TckValue;
}

export interface TckModelFile {
  readonly fileName: string;
  readonly path: string;
}

export interface TckTestCase {
  readonly key: TckCaseKey;
  readonly level: TckLevel;
  readonly type: 'decision' | 'bkm' | 'decisionService';
  readonly name?: string;
  readonly invocableName?: string;
  readonly description?: string;
  /** The test file's `modelName`: the main model file in the same directory. */
  readonly modelFile: string;
  /** The directory holding the main model and every model it may import. */
  readonly directory: string;
  readonly inputs: readonly TckInputNode[];
  readonly results: readonly TckResultNode[];
}

export interface TckDenominators {
  readonly directoriesByLevel: Readonly<Record<string, number>>;
  readonly models: number;
  readonly testFiles: number;
  readonly testCasesByLevel: Readonly<Record<string, number>>;
  readonly resultNodes: number;
  readonly errorResultNodes: number;
}

export interface TckCorpus {
  readonly pin: CorpusPin;
  readonly dir: string;
  readonly denominators: TckDenominators;
  readonly testCases: readonly TckTestCase[];
}

/** Denominators measured at the pinned commit; 3407 gated test cases matches the published scoreboard (docs/index.html). */
export const RECORDED_DENOMINATORS: TckDenominators = Object.freeze({
  directoriesByLevel: { 'compliance-level-2': 28, 'compliance-level-3': 122, 'non-compliant': 4 },
  models: 212,
  testFiles: 176,
  testCasesByLevel: { 'compliance-level-2': 116, 'compliance-level-3': 3321, 'non-compliant': 42 },
  resultNodes: 3591,
  errorResultNodes: 1412,
});

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  attributesGroupName: '@',
  textNodeName: '#text',
  alwaysCreateTextNode: true,
  removeNSPrefix: true,
  isArray: (_name, _path, _leaf, isAttribute) => !isAttribute,
  processEntities: true,
  htmlEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

// biome-ignore lint/suspicious/noExplicitAny: fast-xml-parser output is untyped.
type Node = any;
const attrs = (node: Node): Record<string, string> => node?.['@'] ?? {};
const kids = (node: Node, name: string): Node[] => node?.[name] ?? [];
const text = (node: Node): string => (typeof node?.['#text'] === 'string' ? node['#text'] : '');
const isNil = (node: Node): boolean => attrs(node).nil === 'true';
const localType = (value: string | undefined): string => (value === undefined ? 'string' : value.replace(/^.*:/, ''));

/** Decodes a TCK `valueType` element. */
export function decodeValue(node: Node): TckValue {
  if (node === undefined || isNil(node)) return { k: 'null' };
  const value = kids(node, 'value')[0];
  if (value !== undefined) return isNil(value) ? { k: 'null' } : { k: 'value', t: localType(attrs(value).type), s: text(value) };
  const components = kids(node, 'component');
  if (components.length > 0) return { k: 'context', entries: components.map((c) => [attrs(c).name ?? '', decodeValue(c)] as const) };
  const list = kids(node, 'list')[0];
  if (list !== undefined) return isNil(list) ? { k: 'null' } : { k: 'list', items: kids(list, 'item').map(decodeValue) };
  return { k: 'null' };
}

const optional = <K extends string>(key: K, value: string | undefined): { [P in K]?: string } => (value === undefined ? {} : { [key]: value }) as { [P in K]?: string };

/** Parses one test file. */
export function parseTestFile(source: string, level: TckLevel, folder: string, testFile: string, directory: string): TckTestCase[] {
  const rootTag = /<([A-Za-z_][\w.-]*:)?testCases\b[^>]*>/.exec(source);
  const prefix = rootTag?.[1]?.slice(0, -1);
  const declared = rootTag === null ? undefined : new RegExp(`\\sxmlns${prefix ? `:${prefix}` : ''}="([^"]*)"`).exec(rootTag[0])?.[1];
  if (declared !== TESTCASE_NAMESPACE) throw new Error(`unexpected test namespace ${declared} in ${folder}/${testFile}`);
  const root = kids(parser.parse(source), 'testCases')[0];
  const modelFile = text(kids(root, 'modelName')[0]).trim();
  return kids(root, 'testCase').map((testCase: Node): TckTestCase => {
    const a = attrs(testCase);
    const description = kids(testCase, 'description')[0];
    return {
      key: { folder, testFile: testFile.replace(/\.xml$/, ''), id: a.id ?? '' },
      level,
      type: (a.type ?? 'decision') as TckTestCase['type'],
      ...optional('name', a.name),
      ...optional('invocableName', a.invocableName),
      ...optional('description', description === undefined ? undefined : text(description)),
      modelFile,
      directory,
      inputs: kids(testCase, 'inputNode').map((input: Node) => ({
        name: attrs(input).name ?? '',
        ...optional('namespace', attrs(input).namespace),
        value: decodeValue(input),
      })),
      results: kids(testCase, 'resultNode').map((result: Node) => ({
        name: attrs(result).name ?? '',
        ...optional('namespace', attrs(result).namespace),
        ...optional('type', attrs(result).type),
        errorResult: attrs(result).errorResult === 'true',
        expected: decodeValue(kids(result, 'expected')[0]),
      })),
    };
  });
}

export interface LoadOptions {
  readonly dir?: string;
  readonly recordedCorpus?: CorpusPin;
  /** Denominators to check; the default is the pinned record. */
  readonly recorded?: TckDenominators;
}

/** Verifies and enumerates the corpus. Throws when provenance, the content pin or a recorded denominator differs. */
export function loadCorpus(options: LoadOptions = {}): TckCorpus {
  const dir = options.dir ?? CORPUS_DIR;
  const pin = verifyCorpus(dir, options.recordedCorpus ?? RECORDED_CORPUS);
  const directoriesByLevel: Record<string, number> = {};
  const testCasesByLevel: Record<string, number> = {};
  let models = 0;
  let testFiles = 0;
  let resultNodes = 0;
  let errorResultNodes = 0;
  const testCases: TckTestCase[] = [];
  for (const level of ALL_LEVELS) {
    const levelDir = join(dir, 'TestCases', level);
    const dirs = readdirSync(levelDir)
      .filter((d) => statSync(join(levelDir, d)).isDirectory())
      .sort();
    directoriesByLevel[level] = dirs.length;
    testCasesByLevel[level] = 0;
    for (const d of dirs) {
      const files = readdirSync(join(levelDir, d)).sort();
      models += files.filter((f) => f.endsWith('.dmn')).length;
      for (const testFile of files.filter((f) => /-test-\d+\.xml$/.test(f))) {
        testFiles++;
        const cases = parseTestFile(readFileSync(join(levelDir, d, testFile), 'utf8'), level, `${level}/${d}`, testFile, join(levelDir, d));
        for (const testCase of cases) {
          testCasesByLevel[level]++;
          resultNodes += testCase.results.length;
          errorResultNodes += testCase.results.filter((r) => r.errorResult).length;
          testCases.push(testCase);
        }
      }
    }
  }
  const denominators: TckDenominators = { directoriesByLevel, models, testFiles, testCasesByLevel, resultNodes, errorResultNodes };
  const recorded = options.recorded ?? RECORDED_DENOMINATORS;
  const mismatches = (Object.keys(recorded) as (keyof TckDenominators)[])
    .filter((key) => JSON.stringify(denominators[key]) !== JSON.stringify(recorded[key]))
    .map((key) => `${key}: recorded ${JSON.stringify(recorded[key])}, measured ${JSON.stringify(denominators[key])}`);
  if (mismatches.length > 0) throw new Error(`DMN TCK denominator verification failed: ${mismatches.join('; ')}`);
  const seen = new Set<string>();
  for (const testCase of testCases) {
    const key = keyString(testCase.key);
    if (seen.has(key)) throw new Error(`duplicate DMN TCK test case key ${key}`);
    seen.add(key);
  }
  return { pin, dir, denominators, testCases };
}

/** The model files of a test case's directory, main model first. */
export function modelFilesOf(testCase: TckTestCase): TckModelFile[] {
  const files = readdirSync(testCase.directory)
    .filter((f) => f.endsWith('.dmn'))
    .sort();
  const ordered = [testCase.modelFile, ...files.filter((f) => f !== testCase.modelFile)];
  return ordered.map((fileName) => ({ fileName, path: join(testCase.directory, fileName) }));
}
