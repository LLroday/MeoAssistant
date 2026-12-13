import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compile, evaluate, isExpr, unescapeExpr, referencedOptions } = require('../src/shared/expr');
const { renderTemplate } = require('../src/shared/util');

test('Expr: precedence, unary, ternary, member access, and whitelisted functions', () => {
  assert.equal(evaluate('1 + 2 * 3'), 7);
  assert.equal(evaluate('(1 + 2) * 3'), 9);
  assert.equal(evaluate('-5 + 12 / 3'), -1);
  assert.equal(evaluate('10 % 3 == 1 && 2 < 3'), true);
  assert.equal(evaluate('!(false || 0)'), true);
  assert.equal(evaluate('opt.pulls * opt.cost', { opt: { pulls: 2, cost: 3 } }), 6);
  assert.equal(evaluate("opt['mode'] == 'fast' ? 10 : 20", { opt: { mode: 'fast' } }), 10);
  assert.equal(evaluate('clamp(max(1, 15, 3), 0, 10)'), 10);
  assert.equal(evaluate("contains(lower('HelloWorld'), 'world')"), true);
  assert.equal(evaluate("if(len('abc') == 3, upper('ok'), 'no')"), 'OK');
  assert.equal(evaluate('unknown_var == null'), true);
});

test('Expr: isExpr, escapes, referencedOptions, and syntax errors', () => {
  assert.equal(isExpr('=opt.a + 1'), true);
  assert.equal(isExpr('==not_expr'), false);
  assert.equal(isExpr('\\=literal'), false);
  assert.equal(unescapeExpr('\\=literal'), '=literal');
  assert.deepEqual(referencedOptions('=opt.pulls_per_round * opt.coins_per_pull + opt.pulls_per_round').sort(), ['coins_per_pull', 'pulls_per_round']);
  assert.throws(() => compile('1 + * 2'), SyntaxError);
  assert.throws(() => compile('"unterminated'), SyntaxError);
});

test('Template: supports {var}, {opt.key}, and inline {= expr}', () => {
  const out = renderTemplate(
    '第 {n} 轮：策略 {opt.pulls} 抽，上限 {= opt.pulls * opt.cost} 金币，禁止第 {= opt.pulls + 1} 抽',
    { n: 2 },
    { pulls: 2, cost: 2 },
  );
  assert.equal(out, '第 2 轮：策略 2 抽，上限 4 金币，禁止第 3 抽');
});
