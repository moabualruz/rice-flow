// Every JUEL text in the vendored Camunda 7 fixtures (packages/camunda/test/fixtures/camunda7, XML entities decoded)
// parses and evaluates with a resolver that stands in for the engine: `execution`, the beans the models name and the
// Camunda 7 `dateTime()` function. A text that only names a bean (a delegate expression) resolves to that host object.
import assert from 'node:assert/strict';
import test from 'node:test';
import { hostObject, juel } from './support.mjs';

const TEXTS = [
  '#{!approved}',
  '#{!facebook}',
  '#{!twitter}',
  '#{approved}',
  '#{emailAdapter}',
  '#{facebook}',
  '#{jobAnnouncementService.findEditor(jobAnnouncementId)}',
  '#{jobAnnouncementService.findRequester(jobAnnouncementId)}',
  '#{jobAnnouncementService.notifyAboutPostings(jobAnnouncementId)}',
  '#{jobAnnouncementService.postToFacebook(jobAnnouncementId)}',
  '#{jobAnnouncementService.postToTwitter(jobAnnouncementId)}',
  '#{jobAnnouncementService.postToWebsite(jobAnnouncementId)}',
  '#{sampleBean.someMethod(y)}',
  '#{sampleJavaDelegate}',
  '#{tweetAdapter}',
  '#{twitter}',
  '#{x>5}',
  '#{x<=5}',
  "${ 'b' }",
  "${ 'elValue' }",
  '${!approved}',
  '${!clarified}',
  '${!isHoliday}',
  '${"ASIA"}',
  '${"CANADA"}',
  '${"CollPara"}',
  '${"CollSeq"}',
  '${"EUROPE"}',
  '${"LoopPara"}',
  '${"LoopSeq"}',
  '${"USA"}',
  '${accountFrom}',
  '${accountTo}',
  '${amountTransfer}',
  '${approved}',
  '${approverGroups}',
  '${automaticAccept == true}',
  '${automaticAccept}',
  '${calculateInterestService}',
  '${callActivityMarker =="CollSeq"}',
  '${callActivityMarker =="LoopSeq"}',
  '${callActivityMarker== "CollPara"}',
  '${callActivityMarker=="LoopPara"}',
  '${clarified}',
  '${creditScores}',
  '${customers}',
  '${dateTime().plusDays(2).toDate()}',
  '${dateTime().plusWeeks(1).toDate()}',
  '${errorResolved == false}',
  '${errorResolved == true}',
  '${exprKey}',
  '${false}',
  '${invoiceId != null}',
  '${isHoliday}',
  '${orderTotal > customerCredit}',
  '${orderTotal <= customerCredit}',
  '${region=="USA"}',
  '${reviewer}',
  '${score > 5}',
  '${score <= 5}',
];

const BEANS = ['emailAdapter', 'tweetAdapter', 'sampleJavaDelegate', 'calculateInterestService'];

const variables = {
  approved: true,
  facebook: false,
  twitter: 'true',
  clarified: null,
  isHoliday: false,
  jobAnnouncementId: 7,
  y: 'why',
  x: 6,
  accountFrom: 'A-1',
  accountTo: 'B-2',
  amountTransfer: 12.5,
  approverGroups: ['accounting', 'sales'],
  automaticAccept: true,
  callActivityMarker: 'CollSeq',
  creditScores: [700, 650],
  customers: [{ name: 'a' }],
  errorResolved: false,
  exprKey: 'k',
  invoiceId: 'INV-1',
  orderTotal: 120,
  customerCredit: '100',
  region: 'USA',
  reviewer: 'demo',
  score: 5,
};

/** Joda DateTime stand-in from a fixed engine clock (epoch days), so evaluation stays deterministic. */
function dateTime(days) {
  return hostObject('org.joda.time.DateTime', {
    methods: {
      plusDays: (n) => ({ ok: true, value: { kind: 'object', object: dateTime(days + Number(n.value)) } }),
      plusWeeks: (n) => ({ ok: true, value: { kind: 'object', object: dateTime(days + 7 * Number(n.value)) } }),
      toDate: () => ({ ok: true, value: `epoch-day-${days}` }),
    },
  });
}

const service = hostObject('bean:jobAnnouncementService', {
  methods: Object.fromEntries(
    ['findEditor', 'findRequester', 'notifyAboutPostings', 'postToFacebook', 'postToTwitter', 'postToWebsite'].map((name) => [
      name,
      (id) => ({ ok: true, value: `${name}:${id.value}` }),
    ]),
  ),
});
const sampleBean = hostObject('bean:sampleBean', { methods: { someMethod: (y) => ({ ok: true, value: `some ${y}` }) } });
const resolver = {
  contextNames: ['execution'],
  resolve(name) {
    if (name === 'jobAnnouncementService') return { kind: 'object', object: service };
    if (name === 'sampleBean') return { kind: 'object', object: sampleBean };
    if (BEANS.includes(name)) return { kind: 'object', object: hostObject(`bean:${name}`) };
    return undefined;
  },
};
const functions = { dateTime: () => ({ ok: true, value: { kind: 'object', object: dateTime(20000) } }) };
const limits = { maxSteps: 1000, maxDepth: 50, maxStringLength: 10000 };

test('every Camunda 7 fixture JUEL text parses and evaluates', () => {
  const results = {};
  for (const source of TEXTS) {
    const program = juel.compileExpression(source);
    assert.equal(program.kind, 'juel', `${source}: ${JSON.stringify(program)}`);
    const bean = program.identifiers.length === 1 && BEANS.includes(program.identifiers[0]);
    const result = juel.evaluate(program, { variables, resolver, functions, limits });
    if (bean) {
      // A delegate expression names a bean: the value is the host object, which stays on the engine side.
      assert.equal(result.ok, false, source);
      assert.equal(result.failure.code, 'juel.coercion', source);
      continue;
    }
    assert.equal(result.ok, true, `${source}: ${JSON.stringify(result)}`);
    results[source] = result.value;
  }
  assert.equal(results['#{!twitter}'], false);
  assert.equal(results['#{x>5}'], true);
  assert.equal(results['${orderTotal > customerCredit}'], true);
  assert.equal(results['${invoiceId != null}'], true);
  assert.equal(results['${dateTime().plusWeeks(1).toDate()}'], 'epoch-day-20007');
  assert.equal(results['#{jobAnnouncementService.findEditor(jobAnnouncementId)}'], 'findEditor:7');
  assert.equal(results['#{sampleBean.someMethod(y)}'], 'some why');
  assert.equal(results['${callActivityMarker =="CollSeq"}'], true);
  assert.equal(results['${score > 5}'], false);
  assert.equal(results["${ 'elValue' }"], 'elValue');
});
