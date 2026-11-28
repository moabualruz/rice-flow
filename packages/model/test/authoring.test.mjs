import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTHORING_BOUNDS, validateAuthoringArtifact } from '../dist/index.js';

const digest = 'a'.repeat(64);
const valid = () => ({
  presentation: { positions: { start: { x: 0, y: 12.5 } }, labels: { start: 'Start' }, viewport: { x: 0, y: 0, zoom: 1 }, collapsed: [] },
  sources: [{ resource: 'policy.dmn', revision: 'r1', sha256: digest, nodeIds: ['start'] }],
  decisionPresentation: { revision: 0, labels: { amount: 'Amount' }, hiddenColumns: [], displaySort: 'semantic' },
});
const codes = (value) => {
  const result = validateAuthoringArtifact(value);
  return result.status === 'valid' ? [] : result.diagnostics.map((d) => `${d.path.join('.')}:${d.code}`);
};

test('a complete artifact and the minimal artifact are valid', () => {
  assert.deepEqual(codes(valid()), []);
  assert.deepEqual(codes({ presentation: null, sources: [] }), []);
  const result = validateAuthoringArtifact(valid());
  assert.equal(result.status, 'valid');
  assert.equal(result.model.sources[0].resource, 'policy.dmn');
});

test('non-objects and missing or excess properties are refused at every level', () => {
  assert.deepEqual(codes(null), [':authoring.type']);
  assert.deepEqual(codes([]), [':authoring.type']);
  assert.deepEqual(codes({ sources: [] }), ['presentation:authoring.missing-property']);
  assert.deepEqual(codes({ ...valid(), extra: 1 }), ['extra:authoring.unknown-property']);
  const artifact = valid();
  artifact.presentation.viewport.rotation = 0;
  artifact.sources[0].owner = 'x';
  artifact.decisionPresentation.width = 3;
  artifact.presentation.positions.start.z = 1;
  assert.deepEqual(codes(artifact).sort(), [
    'decisionPresentation.width:authoring.unknown-property',
    'presentation.positions.start.z:authoring.unknown-property',
    'presentation.viewport.rotation:authoring.unknown-property',
    'sources.0.owner:authoring.unknown-property',
  ]);
});

test('positions and the viewport must be finite and zoom positive', () => {
  const artifact = valid();
  artifact.presentation.positions.start.x = Number.NaN;
  artifact.presentation.viewport.zoom = 0;
  artifact.presentation.viewport.y = Number.POSITIVE_INFINITY;
  assert.deepEqual(codes(artifact).sort(), [
    'presentation.positions.start.x:authoring.finite-position',
    'presentation.viewport.y:authoring.finite-position',
    'presentation.viewport.zoom:authoring.zoom',
  ]);
  assert.deepEqual(codes({ ...valid(), presentation: 'layout' }), ['presentation:authoring.type']);
  assert.deepEqual(codes({ ...valid(), presentation: { ...valid().presentation, viewport: 1, positions: { a: 1 } } }).sort(), [
    'presentation.positions.a:authoring.type',
    'presentation.viewport:authoring.type',
  ]);
});

test('text, lists and maps are bounded', () => {
  const long = 'x'.repeat(AUTHORING_BOUNDS.maxTextChars + 1);
  const artifact = valid();
  artifact.presentation.labels.start = long;
  artifact.presentation.collapsed = [''];
  artifact.decisionPresentation.hiddenColumns = Array.from({ length: AUTHORING_BOUNDS.maxListItems + 1 }, (_, i) => `c${i}`);
  assert.deepEqual(codes(artifact).sort(), [
    'decisionPresentation.hiddenColumns:authoring.presentation-bound',
    'presentation.collapsed.0:authoring.text',
    'presentation.labels.start:authoring.text',
  ]);
  const many = Object.fromEntries(Array.from({ length: AUTHORING_BOUNDS.maxMapEntries + 1 }, (_, i) => [`n${i}`, 'L']));
  assert.deepEqual(codes({ presentation: { ...valid().presentation, labels: many }, sources: [] }), ['presentation.labels:authoring.presentation-bound']);
  const sources = Array.from({ length: AUTHORING_BOUNDS.maxSources + 1 }, () => valid().sources[0]);
  assert.deepEqual(codes({ presentation: null, sources }), ['sources:authoring.presentation-bound']);
  assert.deepEqual(codes({ presentation: null, sources: 'x' }), ['sources:authoring.type']);
  assert.deepEqual(codes({ presentation: { ...valid().presentation, labels: [], collapsed: 'a' }, sources: [] }).sort(), [
    'presentation.collapsed:authoring.type',
    'presentation.labels:authoring.type',
  ]);
});

test('source mappings need a lowercase digest and text fields', () => {
  assert.deepEqual(codes({ presentation: null, sources: [{ resource: '', revision: 3, sha256: digest.toUpperCase(), nodeIds: [] }] }).sort(), [
    'sources.0.resource:authoring.text',
    'sources.0.revision:authoring.text',
    'sources.0.sha256:digest.sha256',
  ]);
  assert.deepEqual(codes({ presentation: null, sources: [7] }), ['sources.0:authoring.type']);
});

test('decision presentation revision and sort are checked', () => {
  const artifact = valid();
  artifact.decisionPresentation.revision = -1;
  artifact.decisionPresentation.displaySort = 'random';
  assert.deepEqual(codes(artifact).sort(), ['decisionPresentation.displaySort:authoring.display-sort', 'decisionPresentation.revision:revision.non-negative']);
  assert.deepEqual(codes({ presentation: null, sources: [], decisionPresentation: [] }), ['decisionPresentation:authoring.type']);
});
