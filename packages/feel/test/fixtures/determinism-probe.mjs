// Evaluates a fixed expression set and prints the results. The host clock and random source throw if touched.
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) throw new Error('host clock read');
    super(...args);
  }
  static now() {
    throw new Error('host clock read');
  }
};
Math.random = () => {
  throw new Error('random read');
};

const feel = await import('../../dist/index.js');
const evaluator = feel.createFeelEvaluator();
const env = { variables: feel.context([['x', feel.parseNumber('7')]]), now: feel.parseDateTime('2026-03-29T00:30:00Z'), limits: feel.DEFAULT_LIMITS };
const expressions = [
  'now()',
  'today()',
  '1 / 7',
  'sqrt(x) * exp(1) / log(3)',
  'string(1 / 3)',
  'upper case("straße")',
  'lower case("İSTANBUL")',
  'date and time("2026-03-29T01:30:00@Europe/London") + duration("PT1H")',
  'date and time("2026-10-25T01:30:00@Europe/London") - date and time("2026-10-25T00:30:00Z")',
  'date and time("2026-04-05T02:30:00@Australia/Sydney").time offset',
  'date and time("1883-11-18T12:00:00@America/New_York") - date and time("1883-11-18T12:00:00Z")',
  'sort(["b", "a", "B", "ä"])',
  'for i in 1..20 return modulo(i * 37, 11)',
  'day of week(date("1582-10-15"))',
  'week of year(date("-0001-01-01"))',
  '[1.10, 2.200, 3e2]',
  'decimal(123.456789, 3)',
  'stddev([1, 2, 3, 4.5])',
  'matches("Été", "^\\\\p{L}+$")',
  'string(date and time("2026-07-01T12:00:00@America/Sao_Paulo"))',
];
for (const source of expressions) {
  const program = evaluator.compileExpression(source, ['x']);
  const result = evaluator.evaluate(program, env);
  console.log(`${source} => ${feel.literal(result.value)} ${JSON.stringify(result.warnings)}`);
}
