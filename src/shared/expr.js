'use strict';

const CACHE = new Map();
const MAX_CACHE = 500;

function isExpr(v) {
  return typeof v === 'string' && v.startsWith('=') && !v.startsWith('==');
}

function unescapeExpr(v) {
  if (typeof v === 'string' && v.startsWith('\\=')) return v.slice(1);
  return v;
}

function exprSource(v) {
  if (!isExpr(v)) return '';
  return v.slice(1).trim();
}

const FUNCTIONS = {
  min: (...args) => Math.min(...args.map(Number)),
  max: (...args) => Math.max(...args.map(Number)),
  abs: (x) => Math.abs(Number(x)),
  round: (x, d = 0) => {
    const n = Number(x);
    const digits = Math.trunc(Number(d) || 0);
    if (digits <= 0) return Math.round(n);
    const f = 10 ** digits;
    return Math.round(n * f) / f;
  },
  floor: (x) => Math.floor(Number(x)),
  ceil: (x) => Math.ceil(Number(x)),
  int: (x) => Math.trunc(Number(x) || 0),
  num: (x, def = 0) => {
    const n = Number(x);
    return Number.isFinite(n) ? n : Number(def || 0);
  },
  str: (x) => (x === null || x === undefined ? '' : String(x)),
  bool: (x) => {
    if (typeof x === 'boolean') return x;
    if (typeof x === 'number') return x !== 0 && !Number.isNaN(x);
    if (typeof x === 'string') {
      const s = x.trim().toLowerCase();
      if (!s || s === 'false' || s === '0' || s === 'no' || s === 'null' || s === 'off') return false;
      return true;
    }
    return Boolean(x);
  },
  len: (x) => {
    if (x === null || x === undefined) return 0;
    if (typeof x === 'string' || Array.isArray(x)) return x.length;
    if (typeof x === 'object') return Object.keys(x).length;
    return 0;
  },
  contains: (a, b) => {
    if (Array.isArray(a)) return a.includes(b);
    return String(a ?? '').includes(String(b ?? ''));
  },
  lower: (x) => String(x ?? '').toLowerCase(),
  upper: (x) => String(x ?? '').toUpperCase(),
  if: (c, a, b) => (c ? a : b),
  clamp: (x, lo, hi) => Math.max(Number(lo), Math.min(Number(hi), Number(x))),
};

function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) { i += 1; continue; }

    // Numbers
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < n && /[0-9]/.test(src[i + 1]))) {
      const start = i;
      let dot = false;
      while (i < n && (/[0-9]/.test(src[i]) || (!dot && src[i] === '.'))) {
        if (src[i] === '.') dot = true;
        i += 1;
      }
      if (i < n && (src[i] === 'e' || src[i] === 'E')) {
        i += 1;
        if (i < n && (src[i] === '+' || src[i] === '-')) i += 1;
        while (i < n && /[0-9]/.test(src[i])) i += 1;
      }
      const raw = src.slice(start, i);
      const val = Number(raw);
      if (!Number.isFinite(val)) throw new SyntaxError(`无效数字 "${raw}" (位置 ${start})`);
      tokens.push({ type: 'num', value: val, pos: start });
      continue;
    }

    // Strings
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      let out = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          const nxt = src[i + 1];
          if (nxt === 'n') out += '\n';
          else if (nxt === 'r') out += '\r';
          else if (nxt === 't') out += '\t';
          else out += nxt;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        out += c;
        i += 1;
      }
      if (!closed) throw new SyntaxError(`字符串未闭合 (位置 ${start})`);
      tokens.push({ type: 'str', value: out, pos: start });
      continue;
    }

    // Two-char operators
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two, pos: i });
      i += 2;
      continue;
    }

    // Single-char punctuation/operators
    if ('+-*/%<>!?:(),.[ ]'.includes(ch) && ch !== ' ') {
      tokens.push({ type: 'op', value: ch, pos: i });
      i += 1;
      continue;
    }

    // Identifiers (ASCII + Chinese)
    if (/[A-Za-z_$\u4e00-\u9fa5]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$\u4e00-\u9fa5]/.test(src[i])) i += 1;
      const word = src.slice(start, i);
      if (word === 'true') tokens.push({ type: 'bool', value: true, pos: start });
      else if (word === 'false') tokens.push({ type: 'bool', value: false, pos: start });
      else if (word === 'null') tokens.push({ type: 'null', value: null, pos: start });
      else tokens.push({ type: 'id', value: word, pos: start });
      continue;
    }

    throw new SyntaxError(`无法识别的字符 "${ch}" (位置 ${i})`);
  }

  tokens.push({ type: 'eof', value: '', pos: n });
  return tokens;
}

function parse(tokens) {
  let idx = 0;
  const peek = () => tokens[idx];
  const next = () => tokens[idx++];
  const matchOp = (op) => {
    if (peek().type === 'op' && peek().value === op) { next(); return true; }
    return false;
  };
  const expectOp = (op) => {
    if (!matchOp(op)) {
      const t = peek();
      throw new SyntaxError(`期望 "${op}"，但遇到 "${t.value || t.type}" (位置 ${t.pos})`);
    }
  };

  function parseTernary() {
    let cond = parseOr();
    if (matchOp('?')) {
      const consequent = parseTernary();
      expectOp(':');
      const alternate = parseTernary();
      return { type: 'ternary', cond, consequent, alternate };
    }
    return cond;
  }

  function parseOr() {
    let left = parseAnd();
    while (matchOp('||')) {
      const right = parseAnd();
      left = { type: 'logical', op: '||', left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (matchOp('&&')) {
      const right = parseEquality();
      left = { type: 'logical', op: '&&', left, right };
    }
    return left;
  }

  function parseEquality() {
    let left = parseComparison();
    while (peek().type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = next().value;
      const right = parseComparison();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  function parseComparison() {
    let left = parseAdditive();
    while (peek().type === 'op' && ['<', '<=', '>', '>='].includes(peek().value)) {
      const op = next().value;
      const right = parseAdditive();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  function parseAdditive() {
    let left = parseMultiplicative();
    while (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = next().value;
      const right = parseMultiplicative();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  function parseMultiplicative() {
    let left = parseUnary();
    while (peek().type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = next().value;
      const right = parseUnary();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  function parseUnary() {
    if (peek().type === 'op' && (peek().value === '-' || peek().value === '!' || peek().value === '+')) {
      const op = next().value;
      const arg = parseUnary();
      return { type: 'unary', op, arg };
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let expr = parsePrimary();
    for (;;) {
      if (matchOp('.')) {
        const t = peek();
        if (t.type !== 'id' && t.type !== 'bool' && t.type !== 'null') {
          throw new SyntaxError(`属性名无效 "${t.value || t.type}" (位置 ${t.pos})`);
        }
        next();
        expr = { type: 'member', object: expr, prop: String(t.value), computed: false };
      } else if (matchOp('[')) {
        const prop = parseTernary();
        expectOp(']');
        expr = { type: 'member', object: expr, prop, computed: true };
      } else if (matchOp('(')) {
        if (expr.type !== 'id') {
          throw new SyntaxError(`只能调用白名单内置函数 (位置 ${peek().pos})`);
        }
        const args = [];
        if (!(peek().type === 'op' && peek().value === ')')) {
          do {
            args.push(parseTernary());
          } while (matchOp(','));
        }
        expectOp(')');
        expr = { type: 'call', name: expr.name, args, pos: expr.pos };
      } else {
        break;
      }
    }
    return expr;
  }

  function parsePrimary() {
    const t = peek();
    if (t.type === 'num' || t.type === 'str' || t.type === 'bool' || t.type === 'null') {
      next();
      return { type: 'lit', value: t.value };
    }
    if (t.type === 'id') {
      next();
      return { type: 'id', name: t.value, pos: t.pos };
    }
    if (matchOp('(')) {
      const inner = parseTernary();
      expectOp(')');
      return inner;
    }
    throw new SyntaxError(`意外的记号 "${t.value || t.type}" (位置 ${t.pos})`);
  }

  const ast = parseTernary();
  if (peek().type !== 'eof') {
    const t = peek();
    throw new SyntaxError(`表达式末尾存在多余内容 "${t.value || t.type}" (位置 ${t.pos})`);
  }
  return ast;
}

const FORBIDDEN_PROPS = new Set(['__proto__', 'constructor', 'prototype']);

function evalAst(node, scope) {
  switch (node.type) {
    case 'lit':
      return node.value;
    case 'id': {
      if (scope && Object.prototype.hasOwnProperty.call(scope, node.name)) {
        return scope[node.name];
      }
      if (scope && scope.vars && Object.prototype.hasOwnProperty.call(scope.vars, node.name)) {
        return scope.vars[node.name];
      }
      return null;
    }
    case 'member': {
      const obj = evalAst(node.object, scope);
      if (obj === null || obj === undefined) return null;
      const key = node.computed ? evalAst(node.prop, scope) : node.prop;
      if (FORBIDDEN_PROPS.has(String(key))) return null;
      if (Object.prototype.hasOwnProperty.call(obj, key) || (Array.isArray(obj) && typeof key === 'number')) {
        const v = obj[key];
        return v === undefined ? null : v;
      }
      // Resilient cross-lookup fallback between opt and param namespaces
      if (node.object?.type === 'id') {
        if (node.object.name === 'opt' && scope?.param && Object.prototype.hasOwnProperty.call(scope.param, key)) {
          const fv = scope.param[key];
          return fv === undefined ? null : fv;
        }
        if (node.object.name === 'param' && scope?.opt && Object.prototype.hasOwnProperty.call(scope.opt, key)) {
          const fv = scope.opt[key];
          return fv === undefined ? null : fv;
        }
      }
      return null;
    }
    case 'unary': {
      const v = evalAst(node.arg, scope);
      if (node.op === '-') return -Number(v);
      if (node.op === '+') return Number(v);
      if (node.op === '!') return !v;
      return null;
    }
    case 'binary': {
      const l = evalAst(node.left, scope);
      const r = evalAst(node.right, scope);
      switch (node.op) {
        case '+': return (typeof l === 'string' || typeof r === 'string') ? `${l ?? ''}${r ?? ''}` : (Number(l) + Number(r));
        case '-': return Number(l) - Number(r);
        case '*': return Number(l) * Number(r);
        case '/': return Number(r) === 0 ? 0 : (Number(l) / Number(r));
        case '%': return Number(r) === 0 ? 0 : (Number(l) % Number(r));
        case '==': return l == r; // eslint-disable-line eqeqeq
        case '!=': return l != r; // eslint-disable-line eqeqeq
        case '<': return Number(l) < Number(r);
        case '<=': return Number(l) <= Number(r);
        case '>': return Number(l) > Number(r);
        case '>=': return Number(l) >= Number(r);
        default: return null;
      }
    }
    case 'logical': {
      if (node.op === '&&') {
        const l = evalAst(node.left, scope);
        return l ? evalAst(node.right, scope) : l;
      }
      if (node.op === '||') {
        const l = evalAst(node.left, scope);
        return l ? l : evalAst(node.right, scope);
      }
      return null;
    }
    case 'ternary':
      return evalAst(node.cond, scope) ? evalAst(node.consequent, scope) : evalAst(node.alternate, scope);
    case 'call': {
      const fn = FUNCTIONS[node.name];
      if (!fn) throw new Error(`不支持的函数: ${node.name}`);
      const args = node.args.map((a) => evalAst(a, scope));
      return fn(...args);
    }
    default:
      return null;
  }
}

function collectMemberRefs(node, rootName, out) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'member' && !node.computed && node.object?.type === 'id' && node.object.name === rootName) {
    out.add(node.prop);
  }
  if (node.type === 'member' && node.computed && node.object?.type === 'id' && node.object.name === rootName && node.prop?.type === 'lit') {
    out.add(String(node.prop.value));
  }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach((item) => collectMemberRefs(item, rootName, out));
    else if (v && typeof v === 'object') collectMemberRefs(v, rootName, out);
  }
}

function compile(src) {
  const code = String(src || '').trim();
  if (!code) throw new SyntaxError('表达式不能为空');
  if (CACHE.has(code)) return CACHE.get(code);
  const tokens = tokenize(code);
  const ast = parse(tokens);
  const fn = (scope = {}) => evalAst(ast, scope);
  fn.ast = ast;
  fn.source = code;
  if (CACHE.size >= MAX_CACHE) {
    const oldest = CACHE.keys().next().value;
    CACHE.delete(oldest);
  }
  CACHE.set(code, fn);
  return fn;
}

function evaluate(src, scope = {}) {
  const code = isExpr(src) ? exprSource(src) : String(src || '').trim();
  const fn = compile(code);
  return fn(scope);
}

function referencedOptions(src) {
  const code = isExpr(src) ? exprSource(src) : String(src || '').trim();
  if (!code) return [];
  try {
    const fn = compile(code);
    const out = new Set();
    collectMemberRefs(fn.ast, 'opt', out);
    return [...out];
  } catch {
    return [];
  }
}

function referencedParams(src) {
  const code = isExpr(src) ? exprSource(src) : String(src || '').trim();
  if (!code) return [];
  try {
    const fn = compile(code);
    const out = new Set();
    collectMemberRefs(fn.ast, 'param', out);
    return [...out];
  } catch {
    return [];
  }
}

module.exports = {
  compile,
  evaluate,
  isExpr,
  unescapeExpr,
  exprSource,
  referencedOptions,
  referencedParams,
  FUNCTIONS,
};
