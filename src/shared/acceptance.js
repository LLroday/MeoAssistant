'use strict';

// These checks only read evidence from a single finished run. They never evaluate
// expressions, resolve file paths or interact with the target application.
const operators = {
  eq: (a, b) => a === b, ne: (a, b) => a !== b,
  gt: (a, b) => a > b, gte: (a, b) => a >= b,
  lt: (a, b) => a < b, lte: (a, b) => a <= b,
};
const idPattern = '^[a-zA-Z0-9_-]{1,64}$';
const text = (maxLength) => ({ type: 'string', minLength: 1, maxLength, pattern: '^\\S(?:[\\s\\S]*\\S)?$' });
const fields = {
  variable: {
    variable: text(128),
    op: { type: 'string', enum: Object.keys(operators) },
    value: { anyOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'string', maxLength: 500 }] },
  },
  artifact: { kind: text(80), min_count: { type: 'integer', minimum: 1, maximum: 1000000 } },
  manual: {},
};
const acceptanceRulesSchema = {
  type: 'array', maxItems: 30,
  description: '实跑结束后逐项验收。variable 比较本次写入的同类型值，大小比较仅支持数字。artifact 统计本次上报的成果，默认不限类别且至少 1 件。manual 需要用户在运行报告中填写证据。',
  items: {
    oneOf: Object.entries(fields).map(([type, props]) => ({
      type: 'object', additionalProperties: false,
      properties: { id: { type: 'string', pattern: idPattern }, label: text(120), type: { type: 'string', const: type }, ...props },
      required: ['id', 'label', 'type', ...(type === 'variable' ? Object.keys(props) : [])],
    })),
  },
};

const validText = (v, max) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= max;
const scalar = (v) => typeof v === 'boolean' || typeof v === 'string' || Number.isFinite(v);

function validateAcceptanceRules(rules) {
  if (rules === undefined) return [];
  if (!Array.isArray(rules) || rules.length > acceptanceRulesSchema.maxItems) return ['spec.acceptance_rules 必须是数组且最多 30 项'];
  const ids = new Set();
  const errors = [];
  for (const [i, r] of rules.entries()) {
    const issue = (msg) => errors.push('spec.acceptance_rules[' + i + '] ' + msg);
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.type !== 'string' || !Object.hasOwn(fields, r.type)) {
      issue('type 必须为 variable、artifact 或 manual');
      continue;
    }
    if (typeof r.id !== 'string' || !(new RegExp(idPattern)).test(r.id)) issue('id 应为 1–64 位字母、数字、下划线或短横线');
    else if (ids.has(r.id)) issue('id 重复 ' + r.id);
    else ids.add(r.id);
    if (!validText(r.label, 120)) issue('label 需填写 1–120 字的验收目标，首尾不能留空格');
    const unknown = Object.keys(r).filter(k => !['id', 'label', 'type'].includes(k) && !Object.hasOwn(fields[r.type], k));
    if (unknown.length) issue('不支持的字段 ' + unknown.join('、'));
    if (r.type === 'variable') {
      if (!validText(r.variable, 128)) issue('variable 需填写 1–128 字的运行变量名');
      if (typeof r.op !== 'string' || !Object.hasOwn(operators, r.op)) issue('op 需为 eq、ne、gt、gte、lt 或 lte');
      if (!scalar(r.value) || r.value?.length > 500) issue('value 需为数字、布尔值或不超过 500 字的文本');
      else if (!['eq', 'ne'].includes(r.op) && !Number.isFinite(r.value)) issue('大小比较要求 value 为数字');
    }
    if (r.type === 'artifact') {
      if (r.kind !== undefined && !validText(r.kind, 80)) issue('kind 应为 1–80 字，不限类别请省略此字段');
      if (r.min_count !== undefined && (!Number.isInteger(r.min_count) || r.min_count < 1 || r.min_count > 1000000)) issue('min_count 应为 1–1000000 的整数');
    }
  }
  return errors;
}

function summarizeChecks(checks) {
  if (checks.some(c => c.status === 'failed')) return 'failed';
  if (checks.some(c => c.status === 'pending')) return 'pending';
  return checks.length && checks.every(c => c.status === 'passed') ? 'passed' : 'unchecked';
}

function checkVariable(rule, written, variables) {
  const name = rule.variable;
  if (!Object.hasOwn(written, name) || !Object.hasOwn(variables, name)) return { status: 'failed', evidence: '本次未写入变量 ' + name };
  const actual = variables[name];
  if (!scalar(actual) || typeof actual !== typeof rule.value) return { status: 'failed', evidence: name + ' 类型不符，预期 ' + typeof rule.value };
  const passed = operators[rule.op](actual, rule.value);
  const display = typeof actual === 'string' && actual.length > 500 ? actual.slice(0, 500) + '…' : actual;
  const symbol = { eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤' }[rule.op];
  return {
    status: passed ? 'passed' : 'failed',
    evidence: name + ' 实际值 ' + JSON.stringify(display) + '，要求 ' + symbol + ' ' + JSON.stringify(rule.value),
  };
}

function evaluateAcceptance(rules, record, artifactCounts = new Map(), variables = record.variables || {}) {
  const unchecked = (reason) => ({ status: 'unchecked', reason, checks: [] });
  if (record.dry_run || record.replay) return unchecked('试运行或回放不作为实跑验收证据');
  if (record.status !== 'success') return unchecked('执行未成功，未进行目标验收');
  const errors = validateAcceptanceRules(rules);
  if (errors.length) return { status: 'failed', reason: errors.join('；'), checks: [] };
  if (!rules?.length) return unchecked('未设置验收规则');
  const checks = rules.map(rule => {
    if (rule.type === 'variable') return { ...rule, ...checkVariable(rule, record.variables || {}, variables) };
    if (rule.type === 'manual') return { ...rule, status: 'pending', evidence: '' };
    const count = artifactCounts.get(rule.kind || '') || 0;
    const required = rule.min_count ?? 1;
    return {
      ...rule, status: count >= required ? 'passed' : 'failed',
      evidence: (rule.kind || '全部') + ' 成果共 ' + count + ' 件，至少需要 ' + required + ' 件',
    };
  });
  return { status: summarizeChecks(checks), checks };
}

module.exports = { acceptanceRulesSchema, validateAcceptanceRules, evaluateAcceptance, summarizeChecks };
