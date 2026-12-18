'use strict';

const { parse } = require('acorn');
const { fields, verificationKeys, decisions } = require('./realtime-schema');
const { suggestClosest } = require('./sdk-registry');

// Inspect object properties, never callback bodies or text resembling options.
// Resolve local const shorthand. Leave computed values and spreads to runtime.
function lintRealtimeCalls(code, report) {
  let tree;
  try {
    tree = parse(code, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
  } catch (err) {
    if (err instanceof SyntaxError) return; // validateUserCode reports syntax errors.
    throw err;
  }

  function visit(node, scope) {
    if (!node?.type) return;
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) {
      scope = new Map(scope);
      for (const param of node.params) if (param.type === 'Identifier') scope.delete(param.name);
    }
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      scope = new Map(scope);
      for (const stmt of node.body) {
        if (stmt.type !== 'VariableDeclaration') continue;
        for (const { id, init } of stmt.declarations) {
          if (id.type === 'Identifier') scope.set(id.name, stmt.kind === 'const' ? init : null);
        }
      }
    }
    const fn = node.callee;
    if (node.type === 'CallExpression' && fn.property?.name === 'createController'
      && fn.object?.property?.name === 'rt' && fn.object.object?.name === 'meo') {
      inspect(node.arguments[0], scope);
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(item => visit(item, scope));
      else if (child?.type) visit(child, scope);
    }
  }

  function inspect(argument, scope) {
    const resolve = node => node?.type === 'Identifier' ? scope.get(node.name) || node : node;
    function object(node, kind, path) {
      if (node?.type !== 'ObjectExpression') {
        if (node?.type === 'Literal' || node?.type === 'ArrayExpression') report('error', `${path} 必须是对象`);
        return null;
      }
      const props = new Map();
      for (const prop of node.properties) {
        if (prop.type === 'SpreadElement' || (prop.computed && prop.key.type !== 'Literal')) {
          props.set(null, null);
          continue;
        }
        const key = prop.key.name ?? String(prop.key.value);
        if (kind && !fields[kind].includes(key)) {
          const hint = suggestClosest(key, fields[kind]);
          report('error', `${path} 未知字段「${key}」${hint ? '，请核对 ' + hint : ''}`);
        }
        props.set(key, resolve(prop.value));
      }
      return props;
    }
    function callback(props, key, path) {
      const node = props.get(key);
      if (['Literal', 'ArrayExpression', 'ObjectExpression'].includes(node?.type)) report('error', `${path}.${key} 必须是函数`);
    }
    const config = object(resolve(argument), 'config', '配置');
    if (!config) return;
    for (const [section, wrong, right] of [['probes', 'fn', 'run'], ['sensors', 'type', 'kind']]) {
      for (const item of config.get(section)?.elements || []) {
        const props = object(resolve(item), null, section);
        if (props?.has(wrong) && !props.has(right) && !props.has(null)) {
          report(section === 'probes' ? 'error' : 'warn', `${section} 使用了无效属性「${wrong}」，请改为「${right}」`);
        }
      }
    }

    const plan = object(config.get('plan'), 'plan', 'plan');
    const references = new Set();
    if (plan) {
      for (const key of ['pauseWhen', 'resumeWhen']) callback(plan, key, 'plan');
      const failure = plan.get('onFailure');
      if (failure?.type === 'Literal' && !decisions.includes(failure.value)) report('error', 'plan.onFailure 策略无效');
      const steps = plan.get('steps');
      if ((!steps && !plan.has(null)) || steps?.elements?.length === 0 || ['Literal', 'ObjectExpression'].includes(steps?.type)) {
        report('error', 'plan.steps 必须是非空数组');
      }
      for (const raw of steps?.elements || []) {
        const step = resolve(raw);
        if (step?.type === 'Literal' && typeof step.value === 'string') references.add(step.value);
        else {
          const props = object(step, 'step', 'plan.steps[]');
          if (!props) continue;
          callback(props, 'skipWhen', 'plan.steps[]');
          if (!props.has('ruleId') && !props.has(null)) report('error', 'plan.steps[] 缺少 ruleId');
          if (props.get('ruleId')?.type === 'Literal') references.add(props.get('ruleId').value);
        }
      }
    }
    const rules = config.get('rules');
    if (config.has('plan') && !rules && !config.has(null)) report('error', '配置 plan 时缺少 rules');
    let known = rules?.type === 'ArrayExpression';
    const ids = new Set();
    for (const [i, raw] of (rules?.elements || []).entries()) {
      const path = `rules[${i}]`;
      const rule = object(resolve(raw), 'rule', path);
      if (!rule) { known = false; continue; }
      const id = rule.get('id') || rule.get('name');
      if (id?.type === 'Literal') ids.add(id.value);
      else known = false;
      for (const key of ['when', 'verifyEffect', 'onReceipt', 'onTrigger']) callback(rule, key, path);
      if (rule.has(null)) continue;
      const planned = references.has(id?.value);
      if ((planned || verificationKeys.some(key => rule.has(key))) && !rule.has('verifyEffect')) {
        report('error', `${path} 的 plan、onReceipt 或验证参数需要 verifyEffect 函数`);
      }
      if (planned || rule.has('onReceipt')) {
        if (!rule.has('when')) report('error', `${path} 缺少 when 函数`);
        if (!rule.has('steps') || rule.get('steps')?.elements?.length === 0) report('error', `${path} 缺少动作 steps`);
      }
    }
    if (known) {
      for (const id of references) if (!ids.has(id)) report('error', `plan.steps 引用了未定义的 ruleId「${id}」`);
    }
  }
  visit(tree, new Map());
}

module.exports = { lintRealtimeCalls };
