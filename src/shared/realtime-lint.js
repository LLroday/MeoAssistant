'use strict';

const { parse } = require('acorn');
const { CAPTURE_MODES } = require('./scan-contract');
const { inputModes, deviceBackends, resolveClickRoute } = require('./input-contract');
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
    if (node.type === 'CallExpression' && fn.type === 'MemberExpression') {
      const arg = node.arguments[0];
      const literal = arg?.type === 'Identifier' ? scope.get(arg.name) : arg;
      if (fn.object?.object?.name === 'meo' && fn.object.property?.name === 'device' && fn.property?.name === 'probeBackends') {
        require('./adb-lint').lintAdbOptions(arg, scope, report, true);
      }
      if (fn.object?.name === 'meo' && fn.property?.name === 'click') {
        const opts = node.arguments[2];
        const object = opts?.type === 'Identifier' ? scope.get(opts.name) : opts;
        if (object?.type === 'ObjectExpression') {
          const values = {};
          for (const prop of object.properties) {
            if (prop.computed || prop.type !== 'Property') continue;
            const key = prop.key.name ?? prop.key.value;
            if (['mode', 'inputMode', 'input_mode', 'activate'].includes(key)) {
              const val = prop.value?.type === 'Identifier' ? scope.get(prop.value.name) : prop.value;
              if (val?.type === 'Literal') values[key] = val.value;
            } else if (typeof key === 'string' && suggestClosest(key, ['activate'], 2)) {
              report('error', 'meo.click 未知字段「' + key + '」，请核对 activate');
            }
          }
          const route = resolveClickRoute(values);
          if (route.error) report('error', 'meo.click ' + route.error);
        }
      }
      const sdkScan = fn.object?.name === 'meo' && fn.property?.name === 'scan';
      const realtime = fn.object?.object?.name === 'meo' && fn.object?.property?.name === 'rt'
        && ['createController', 'runSentinelGroup'].includes(fn.property?.name);
      if (sdkScan || realtime) {
        const path = sdkScan ? 'meo.scan' : 'meo.rt.' + fn.property.name;
        const opts = node.arguments[sdkScan ? 1 : 0];
        const object = opts?.type === 'Identifier' ? scope.get(opts.name) : opts;
        for (const prop of object?.type === 'ObjectExpression' ? object.properties : []) {
          if (prop.computed && prop.key?.type !== 'Literal') continue;
          const key = prop.key?.name || prop.key?.value;
          if (key === 'capture_mode' || (realtime && key === 'mode')) report('error', path + ' 采集参数请用 ' + (sdkScan ? 'mode 或 captureMode' : 'captureMode'));
          if (!['mode', 'captureMode'].includes(key)) continue;
          const val = prop.value?.type === 'Identifier' ? scope.get(prop.value.name) : prop.value;
          if (val?.type === 'Literal' && !CAPTURE_MODES.includes(String(val.value).trim().toLowerCase())) {
            report('error', path + ' 无效 captureMode「' + val.value + '」，支持 ' + CAPTURE_MODES.join(' / '));
          }
        }
      }
      if (fn.object?.name === 'meo' && fn.property?.name === 'runProgram') {
        if (!arg || (literal?.type === 'Literal' && !String(literal.value ?? '').trim())) {
          report('error', 'meo.runProgram 需要非空命令行');
        }
        const opts = node.arguments[1];
        const object = opts?.type === 'Identifier' ? scope.get(opts.name) : opts;
        if (object?.type === 'ObjectExpression' && object.properties.some(p => !p.computed && (p.key?.name || p.key?.value) === 'env')) {
          report('warn', 'meo.runProgram 不支持 env 参数。直接启动 powershell.exe 时引擎会自动调整子进程的 PSModulePath');
        }
      }
      if (fn.object?.object?.name === 'meo' && fn.object.property?.name === 'audio'
          && ['registerTemplate', 'templateMatch'].includes(fn.property?.name)) {
        const props = literal?.type === 'ObjectExpression' ? literal.properties : [];
        const key = props.find(p => ['templateKey', 'key'].includes(p.key?.name || p.key?.value));
        const value = key?.value?.type === 'Identifier' ? scope.get(key.value.name) : key?.value;
        const missing = !arg || (!key && literal?.type === 'ObjectExpression' && !props.some(p => p.computed || p.type === 'SpreadElement'));
        if (missing || (value?.type === 'Literal' && !/^.{1,128}$/s.test(String(value.value ?? '').trim()))) {
          report('error', 'meo.audio.' + fn.property.name + ' 的 templateKey 需要 1–128 字符');
        }
      }
      if (literal?.type === 'Literal' && typeof literal.value === 'string') {
        const value = literal.value.trim();
        if (fn.object?.object?.name === 'meo' && fn.object.property?.name === 'device' &&
            fn.property?.name === 'createBackend' && value.toLowerCase() === 'adb') {
          require('./adb-lint').lintAdbOptions(node.arguments[1], scope, report);
        }
        if (fn.object?.name === 'meo' && fn.property?.name === 'setInputMode' && !inputModes.includes(value)) {
          report('error', 'meo.setInputMode 未知输入模式「' + value + '」，使用 ' + inputModes.filter(Boolean).join(' / ') + ' 或空字符串');
        }
        if (fn.object?.object?.name === 'meo' && fn.object.property?.name === 'device' && fn.property?.name === 'createBackend'
            && value && value.toLowerCase() !== 'hdr' && !deviceBackends.includes(value.toLowerCase())) {
          report('error', 'meo.device.createBackend 未知设备后端「' + value + '」，支持 ' + deviceBackends.join(' / '));
        }
      }
    }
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
