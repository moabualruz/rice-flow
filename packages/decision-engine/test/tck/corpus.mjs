// Loads the vendored, digest-verified DMN TCK corpus and enumerates every active result node.
// Denominators are verified mechanically against RECORDED; any difference throws (a missing or
// altered corpus is a failure, never a skip). Test XML is parsed with the installed fast-xml-parser,
// independent of every engine under test. XML comments are not active test content.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { CORPUS_DIR, PINNED_COMMIT, verifyCorpus } from './vendor-corpus.mjs';

/** Denominators recorded for commit 0456e1a2fa5b9c2382cc7380cc6b95f0031e4793. */
export const RECORDED = Object.freeze({
  commit: PINNED_COMMIT,
  directories: 148,
  directoriesByLevel: { 'compliance-level-2': 28, 'compliance-level-3': 120 },
  models: 156,
  testFiles: 151,
  resultNodesRaw: 3569,
  resultNodesActive: 3511,
  resultNodesActiveByLevel: { 'compliance-level-2': 126, 'compliance-level-3': 3385 },
  resultNodesCommented: 58,
  testCasesActive: 3407,
  // The preparation probe reported 1404 because it counted errorResult only inside decision-type test
  // cases; 5 active errorResult nodes sit in decisionService test cases (0082: 2, 0085: 3).
  errorResultActive: 1409,
  errorResultInDecisionServiceCases: 5,
});

/** Content pins: the digest over every vendored file digest and the provenance record itself. */
export const RECORDED_CONTENT = Object.freeze({
  filesDigest: '8cf42a71e667324cd9bb61e35531fbc8a7b606ffca49c65aeeed994b6ccd2b49',
  provenanceSha256: '1dd94a8935da04b0298cf00da7859254815d15e40896dd7c24646202c35630cb',
});

/**
 * The gating subset the profile validator selects at this commit. It is thin: 12 result nodes, all with
 * string-valued expected outputs, from four compliance-level-2 UNIQUE/FIRST tables. The owned edge suite and
 * PC01-PC16 therefore carry the semantic weight of the gate (null, money, temporal, DRG, enum and hit-policy
 * semantics); any change to this subset is a gate failure until it is re-recorded deliberately.
 */
export const RECORDED_GATING = Object.freeze({
  total: 12,
  directories: Object.freeze([
    'compliance-level-2/0004-simpletable-U',
    'compliance-level-2/0010-multi-output-U',
    'compliance-level-2/0108-first-hitpolicy',
    'compliance-level-2/0111-first-hitpolicy-singleoutputcol',
  ]),
});

const TESTCASE_NS = 'http://www.omg.org/spec/DMN/20160719/testcase';
const LEVELS = ['compliance-level-2', 'compliance-level-3'];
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

const attrs = (node) => node?.['@'] ?? {};
const kids = (node, name) => node?.[name] ?? [];
const text = (node) => (typeof node?.['#text'] === 'string' ? node['#text'] : '');
const localType = (value) => (value === undefined ? 'string' : value.replace(/^.*:/, ''));

/** Decodes a TCK valueType (value | component* | list) into the engine-neutral RawInput shape. */
export function decodeValue(node) {
  const value = kids(node, 'value')[0];
  if (value !== undefined) {
    if (attrs(value).nil === 'true') return { k: 'null' };
    return { k: 'value', t: localType(attrs(value).type), s: text(value) };
  }
  const components = kids(node, 'component');
  if (components.length > 0) return { k: 'context', entries: components.map((c) => [attrs(c).name, decodeValue(c)]) };
  const list = kids(node, 'list')[0];
  if (list !== undefined) return { k: 'list', items: kids(list, 'item').map(decodeValue) };
  return { k: 'null' };
}

/** Enumerates the corpus. Throws when provenance or any recorded denominator differs. */
export function loadCorpus() {
  const provenance = verifyCorpus();
  // The corpus digest is pinned here, not only checked against the vendored PROVENANCE.json it ships with.
  for (const [key, value] of Object.entries(RECORDED_CONTENT)) {
    if (provenance[key] !== value) throw new Error(`TCK corpus content differs from the recorded pin: ${key} ${provenance[key]}`);
  }
  const counts = {
    directories: 0,
    directoriesByLevel: {},
    models: 0,
    testFiles: 0,
    resultNodesRaw: 0,
    resultNodesActive: 0,
    resultNodesActiveByLevel: {},
    testCasesActive: 0,
    errorResultActive: 0,
    errorResultInDecisionServiceCases: 0,
  };
  const nodes = [];
  for (const level of LEVELS) {
    const levelDir = join(CORPUS_DIR, 'TestCases', level);
    const dirs = readdirSync(levelDir)
      .filter((d) => statSync(join(levelDir, d)).isDirectory())
      .sort();
    counts.directoriesByLevel[level] = dirs.length;
    counts.resultNodesActiveByLevel[level] = 0;
    counts.directories += dirs.length;
    for (const dir of dirs) {
      const files = readdirSync(join(levelDir, dir)).sort();
      counts.models += files.filter((f) => f.endsWith('.dmn')).length;
      for (const testFile of files.filter((f) => /-test-\d+\.xml$/.test(f))) {
        counts.testFiles++;
        const source = readFileSync(join(levelDir, dir, testFile), 'utf8');
        counts.resultNodesRaw += (source.match(/<resultNode\b/g) ?? []).length;
        const document = parser.parse(source);
        const root = kids(document, 'testCases')[0];
        if (root === undefined) throw new Error(`No testCases root in ${level}/${dir}/${testFile}`);
        const rootTag = /<([A-Za-z_][\w.-]*:)?testCases\b[^>]*>/.exec(source);
        const prefix = rootTag?.[1]?.slice(0, -1);
        const declared = rootTag === null ? undefined : new RegExp(`\\sxmlns${prefix ? `:${prefix}` : ''}="([^"]*)"`).exec(rootTag[0])?.[1];
        if (declared !== TESTCASE_NS) throw new Error(`Unexpected test namespace ${declared} in ${testFile}`);
        const modelName = text(kids(root, 'modelName')[0]).trim();
        for (const testCase of kids(root, 'testCase')) {
          counts.testCasesActive++;
          const type = attrs(testCase).type ?? 'decision';
          const inputs = kids(testCase, 'inputNode').map((input) => [attrs(input).name, decodeValue(input)]);
          for (const resultNode of kids(testCase, 'resultNode')) {
            counts.resultNodesActive++;
            counts.resultNodesActiveByLevel[level]++;
            const errorResult = attrs(resultNode).errorResult === 'true';
            if (errorResult) counts.errorResultActive++;
            if (errorResult && type === 'decisionService') counts.errorResultInDecisionServiceCases++;
            const expected = kids(resultNode, 'expected')[0];
            nodes.push({
              key: `${level}/${dir}/${testFile}#${attrs(testCase).id}/${attrs(resultNode).name}`,
              level,
              dir,
              testFile,
              modelFile: modelName,
              modelPath: join(levelDir, dir, modelName),
              testCaseId: attrs(testCase).id,
              testCaseType: type,
              invocableName: attrs(testCase).invocableName ?? null,
              inputs,
              resultName: attrs(resultNode).name,
              resultType: attrs(resultNode).type ?? 'decision',
              errorResult,
              expected: expected === undefined ? { k: 'null' } : decodeValue(expected),
            });
          }
        }
      }
    }
  }
  const measured = { ...counts, resultNodesCommented: counts.resultNodesRaw - counts.resultNodesActive };
  const mismatches = [];
  for (const [key, value] of Object.entries(RECORDED)) {
    if (key === 'commit') continue;
    if (JSON.stringify(measured[key]) !== JSON.stringify(value)) mismatches.push(`${key}: recorded ${JSON.stringify(value)}, measured ${JSON.stringify(measured[key])}`);
  }
  if (mismatches.length > 0) throw new Error(`TCK denominator verification failed: ${mismatches.join('; ')}`);
  return { provenance, denominators: measured, nodes };
}
