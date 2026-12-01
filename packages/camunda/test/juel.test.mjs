// The JUEL subset translation table: every row translates to the given FEEL (which must parse) or refuses with a code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from 'feelin';
import { isJuelExpression, juelConstant, juelForFeel, translateJuel } from '../dist/index.js';
import { feel } from './feel-compiler.mjs';

const E = (feelText) => ({ ok: true, kind: 'expression', feel: feelText });
const L = (value) => ({ ok: true, kind: 'literal', value });
const X = (code) => ({ ok: false, code });

const TABLE = [
  ['plain text', L('plain text')],
  ['escaped \\${x}', L('escaped ${x}')],
  ['${approved}', E('approved')],
  ['#{approved}', E('approved')],
  ['${order.total}', E('order.total')],
  ["${order['total']}", E('order.total')],
  ["${order['line-item']}", E('get value(order, "line-item")')],
  ['${items[0]}', E('items[1]')],
  ["${'text'}", E('"text"')],
  ['${"it\'s"}', E('"it\'s"')],
  ['${42}', E('42')],
  ['${4.5}', E('4.5')],
  ['${true}', E('true')],
  ['${null}', E('null')],
  ['${a + b * 2}', E('a + (b * 2)')],
  ['${(a + b) * 2}', E('(a + b) * 2')],
  ['${a - b / c}', E('a - (b / c)')],
  ['${a div b}', E('a / b')],
  ['${a % 2 == 0}', E('(modulo(a, 2)) = 0')],
  ['${a mod 2}', E('modulo(a, 2)')],
  ['${-amount}', E('-amount')],
  ['${a == b}', E('a = b')],
  ['${a eq b}', E('a = b')],
  ['${a != b}', E('a != b')],
  ['${a ne b}', E('a != b')],
  ['${amount > 1000}', E('amount > 1000')],
  ['${amount gt 1000}', E('amount > 1000')],
  ['${a < b}', E('a < b')],
  ['${a lt b}', E('a < b')],
  ['${a <= b}', E('a <= b')],
  ['${a le b}', E('a <= b')],
  ['${a >= b}', E('a >= b')],
  ['${a ge b}', E('a >= b')],
  ['${a && b}', E('a and b')],
  ['${a and b}', E('a and b')],
  ['${a || b}', E('a or b')],
  ['${a or b}', E('a or b')],
  ['${!approved}', E('not(approved)')],
  ['${not approved}', E('not(approved)')],
  ['${a > 1 && b < 2 || c}', E('((a > 1) and (b < 2)) or c')],
  [
    '${empty list}',
    E(
      '(if list = null then true else if list instance of string then list = "" else if list instance of list<Any> then count(list) = 0 else if list instance of context then count(get entries(list)) = 0 else false)',
    ),
  ],
  ['${approved ? "yes" : "no"}', E('if approved then "yes" else "no"')],
  ['${items.size()}', E('count(items)')],
  ['${items.isEmpty()}', E('(if items instance of string then string length(items) = 0 else count(items) = 0)')],
  ['${name.length()}', E('string length(name)')],
  ['${items.contains("a")}', E('(if items instance of string then contains(items, "a") else list contains(items, "a"))')],
  ['${status.equals("done")}', E('status = "done"')],
  ['${name.toUpperCase()}', E('upper case(name)')],
  ['${name.toLowerCase()}', E('lower case(name)')],
  ['${name.startsWith("A")}', E('starts with(name, "A")')],
  ['${name.endsWith("z")}', E('ends with(name, "z")')],
  ['${count.toString()}', E('string(count)')],
  ['${name.substring(1)}', E('substring(name, 1 + 1)')],
  ['${name.substring(1, 3)}', E('substring(name, 1 + 1, 3 - 1)')],
  ['${now()}', E('now()')],
  ['Hello ${name}!', E('"Hello " + string(name) + "!"')],
  ['${a}${b}', E('string(a) + string(b)')],
  ['${execution.getVariable("x")}', X('juel.engine-context')],
  ['${task.assignee}', X('juel.engine-context')],
  ['${authenticatedUserId}', X('juel.engine-context')],
  ['${myBean.doIt()}', X('juel.method-unsupported')],
  ['${service.client().call()}', X('juel.method-unsupported')],
  ['${items.contains()}', X('juel.method-unsupported')],
  ['${fn:concat(a, b)}', X('juel.function-unsupported')],
  ['${dateTime()}', X('juel.function-unsupported')],
  ['${items[i]}', X('juel.index-ambiguous')],
  ['${item}', X('juel.name-unsupported')],
  ['${x instanceof y}', X('juel.syntax')],
  ['${a +}', X('juel.syntax')],
  ['${a', X('juel.syntax')],
];

for (const [juel, expected] of TABLE) {
  test(`JUEL ${juel}`, () => {
    const got = translateJuel(juel);
    if (!expected.ok) {
      assert.equal(got.ok, false, JSON.stringify(got));
      assert.equal(got.code, expected.code, got.message);
      return;
    }
    assert.deepEqual(got, expected);
    if (got.kind === 'expression') assert.equal(feel.compileExpression(got.feel, []).kind, 'expression', got.feel);
  });
}

test('translated FEEL evaluates like the JUEL it came from on sample variables', () => {
  const run = (juel, context) => evaluate(translateJuel(juel).feel, context).value;
  assert.equal(run('${amount > 1000 && approved}', { amount: 1500, approved: true }), true);
  assert.equal(run('${empty xs}', { xs: [] }), true);
  assert.equal(run('${empty xs}', { xs: [1] }), false);
  assert.equal(run('${empty xs}', {}), true);
  assert.equal(run('${empty name}', { name: '' }), true);
  assert.equal(run('${items.size()}', { items: [1, 2, 3] }), 3);
  assert.equal(run('${items[0]}', { items: ['a', 'b'] }), 'a');
  assert.equal(run('${name.substring(1, 3)}', { name: 'abcdef' }), 'bc');
  assert.equal(run('Hello ${name}!', { name: 'Ann' }), 'Hello Ann!');
  assert.equal(run('${a % 2 == 0}', { a: 4 }), true);
  assert.equal(run('${items.contains("b")}', { items: ['a', 'b'] }), true);
  assert.equal(run('${name.contains("b")}', { name: 'abc' }), true);
});

test('FEEL back to JUEL only for paths and literals', () => {
  assert.equal(juelForFeel('order.total'), '${order.total}');
  assert.equal(juelForFeel('42'), '${42}');
  assert.equal(juelForFeel('"EUR"'), '${"EUR"}');
  assert.equal(juelForFeel('"a\\"b"'), '${"a\\"b"}');
  assert.equal(juelForFeel('a + b'), undefined);
  assert.equal(juelForFeel('"${x}"'), undefined);
});

test('only a single literal is a JUEL constant; plain text is not an expression', () => {
  assert.equal(juelConstant('${42}'), '42');
  assert.equal(juelConstant("${ 'b' }"), '"b"');
  assert.equal(juelConstant('${false}'), 'false');
  assert.equal(juelConstant('${null}'), 'null');
  assert.equal(juelConstant('${x}'), undefined);
  assert.equal(juelConstant('${1 + 2}'), undefined);
  assert.equal(juelConstant('a${1}'), undefined);
  assert.equal(isJuelExpression('plain'), false);
  assert.equal(isJuelExpression('a \\${b}'), false);
  assert.equal(isJuelExpression('#{b}'), true);
});
