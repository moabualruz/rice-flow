// A small expression evaluator for reducer tests, standing in for the FEEL engine (unit U01) behind the engine's
// ExpressionEvaluator interface. It covers the FEEL subset the tests use: literals, names and paths, lists, contexts,
// arithmetic, comparison, `and`, `or`, `not(...)`, `if then else`, a few built-ins and `x in [..]` membership. It is not FEEL.

export const TEST_FEEL = Object.freeze({ id: 'rice-flow.test-expressions', version: '1', implementationDigest: 'test' });

export const feel = (source) => ({ kind: 'expression', ast: null, source, evaluator: TEST_FEEL });

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|("(?:[^"\\]|\\.)*")|(<=|>=|!=|[-+*/=<>()[\]{},.:])|([A-Za-z_][A-Za-z0-9_]*))/y;

function lex(source) {
  const out = [];
  TOKEN.lastIndex = 0;
  let index = 0;
  while (index < source.length) {
    if (/^\s*$/.test(source.slice(index))) break;
    TOKEN.lastIndex = index;
    const m = TOKEN.exec(source);
    if (!m) throw new Error(`unexpected input at ${index}: ${source.slice(index)}`);
    index = TOKEN.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: JSON.parse(m[2]) });
    else if (m[3] !== undefined) out.push({ t: 'op', v: m[3] });
    else out.push({ t: 'id', v: m[4] });
  }
  return out;
}

function parse(source) {
  const tokens = lex(source);
  let i = 0;
  const peek = () => tokens[i];
  const isOp = (v) => peek()?.t === 'op' && peek().v === v;
  const isId = (v) => peek()?.t === 'id' && peek().v === v;
  const expect = (v) => {
    if (!isOp(v) && !isId(v)) throw new Error(`expected ${v} in ${source}`);
    i += 1;
  };
  const expr = () => ifExpr();
  const ifExpr = () => {
    if (isId('if')) {
      i += 1;
      const c = expr();
      expect('then');
      const a = expr();
      expect('else');
      const b = expr();
      return { k: 'if', c, a, b };
    }
    return or();
  };
  const or = () => {
    let left = and();
    while (isId('or')) {
      i += 1;
      left = { k: 'or', a: left, b: and() };
    }
    return left;
  };
  const and = () => {
    let left = cmp();
    while (isId('and')) {
      i += 1;
      left = { k: 'and', a: left, b: cmp() };
    }
    return left;
  };
  const cmp = () => {
    const left = add();
    for (const op of ['<=', '>=', '!=', '=', '<', '>']) {
      if (isOp(op)) {
        i += 1;
        return { k: 'cmp', op, a: left, b: add() };
      }
    }
    if (isId('in')) {
      i += 1;
      return { k: 'in', a: left, b: add() };
    }
    return left;
  };
  const add = () => {
    let left = mul();
    while (isOp('+') || isOp('-')) {
      const op = tokens[i++].v;
      left = { k: 'bin', op, a: left, b: mul() };
    }
    return left;
  };
  const mul = () => {
    let left = unary();
    while (isOp('*') || isOp('/')) {
      const op = tokens[i++].v;
      left = { k: 'bin', op, a: left, b: unary() };
    }
    return left;
  };
  const unary = () => {
    if (isOp('-')) {
      i += 1;
      return { k: 'neg', a: unary() };
    }
    return postfix();
  };
  const postfix = () => {
    let node = primary();
    while (isOp('.')) {
      i += 1;
      node = { k: 'get', a: node, name: tokens[i++].v };
    }
    return node;
  };
  const primary = () => {
    const tok = tokens[i++];
    if (!tok) throw new Error(`unexpected end of ${source}`);
    if (tok.t === 'num' || tok.t === 'str') return { k: 'lit', v: tok.v };
    if (tok.t === 'op' && tok.v === '(') {
      const e = expr();
      expect(')');
      return e;
    }
    if (tok.t === 'op' && tok.v === '[') {
      const items = [];
      while (!isOp(']')) {
        items.push(expr());
        if (isOp(',')) i += 1;
      }
      i += 1;
      return { k: 'list', items };
    }
    if (tok.t === 'op' && tok.v === '{') {
      const entries = [];
      while (!isOp('}')) {
        const key = tokens[i++].v;
        expect(':');
        entries.push([key, expr()]);
        if (isOp(',')) i += 1;
      }
      i += 1;
      return { k: 'ctx', entries };
    }
    if (tok.t === 'id') {
      if (tok.v === 'true' || tok.v === 'false') return { k: 'lit', v: tok.v === 'true' };
      if (tok.v === 'null') return { k: 'lit', v: null };
      if (isOp('(')) {
        i += 1;
        const args = [];
        while (!isOp(')')) {
          args.push(expr());
          if (isOp(',')) i += 1;
        }
        i += 1;
        return { k: 'call', name: tok.v, args };
      }
      return { k: 'name', name: tok.v };
    }
    throw new Error(`unexpected ${tok.v} in ${source}`);
  };
  const node = expr();
  if (i !== tokens.length) throw new Error(`trailing input in ${source}`);
  return node;
}

const FNS = {
  not: (x) => (typeof x === 'boolean' ? !x : null),
  count: (l) => (Array.isArray(l) ? l.length : null),
  sum: (l) => (Array.isArray(l) ? l.reduce((a, b) => a + b, 0) : null),
  string: (x) => (x === null ? null : String(x)),
  fail: (m) => {
    throw new Error(String(m));
  },
};

function run(node, vars) {
  switch (node.k) {
    case 'lit':
      return node.v;
    case 'name':
      if (!(node.name in vars)) return null;
      return vars[node.name];
    case 'get': {
      const v = run(node.a, vars);
      return v && typeof v === 'object' && !Array.isArray(v) && node.name in v ? v[node.name] : null;
    }
    case 'list':
      return node.items.map((n) => run(n, vars));
    case 'ctx':
      return Object.fromEntries(node.entries.map(([k, n]) => [k, run(n, vars)]));
    case 'if':
      return run(node.c, vars) === true ? run(node.a, vars) : run(node.b, vars);
    case 'or': {
      const a = run(node.a, vars);
      const b = run(node.b, vars);
      return a === true || b === true ? true : a === false && b === false ? false : null;
    }
    case 'and': {
      const a = run(node.a, vars);
      const b = run(node.b, vars);
      return a === false || b === false ? false : a === true && b === true ? true : null;
    }
    case 'cmp': {
      const a = run(node.a, vars);
      const b = run(node.b, vars);
      if (node.op === '=') return JSON.stringify(a) === JSON.stringify(b);
      if (node.op === '!=') return JSON.stringify(a) !== JSON.stringify(b);
      if (a === null || b === null || typeof a !== typeof b) return null;
      return { '<': a < b, '>': a > b, '<=': a <= b, '>=': a >= b }[node.op];
    }
    case 'in': {
      const a = run(node.a, vars);
      const b = run(node.b, vars);
      return Array.isArray(b) ? b.some((x) => JSON.stringify(x) === JSON.stringify(a)) : null;
    }
    case 'bin': {
      const a = run(node.a, vars);
      const b = run(node.b, vars);
      if (node.op === '+' && typeof a === 'string' && typeof b === 'string') return a + b;
      if (typeof a !== 'number' || typeof b !== 'number') return null;
      return { '+': a + b, '-': a - b, '*': a * b, '/': b === 0 ? null : a / b }[node.op];
    }
    case 'neg': {
      const a = run(node.a, vars);
      return typeof a === 'number' ? -a : null;
    }
    case 'call': {
      const fn = FNS[node.name];
      if (!fn) throw new Error(`unknown function ${node.name}`);
      return fn(...node.args.map((n) => run(n, vars)));
    }
  }
  throw new Error(`bad node ${node.k}`);
}

const parsed = new Map();

export const testEvaluator = {
  evaluate(program, { variables }) {
    try {
      let ast = parsed.get(program.source);
      if (!ast) {
        ast = parse(program.source);
        parsed.set(program.source, ast);
      }
      return { ok: true, value: run(ast, variables) };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  },
};
