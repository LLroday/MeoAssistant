'use strict';

const { checkField, adbOptionsSchema, validateDeviceTarget, probeFields, checkProbeField } = require('./adb-contract');

function lintAdbOptions(arg, scope, report, probe = false) {
  if (probe && !arg) return;
  const resolve = v => v?.type === 'Identifier' ? scope.get(v.name) || v : v;
  const fail = reason => report('error', 'meo.device.' + (probe ? 'probeBackends ' : 'createBackend ') + reason);
  const obj = resolve(arg);
  if (!obj || ['Literal','ArrayExpression'].includes(obj.type)) return fail('需要配置对象');
  if (obj.type !== 'ObjectExpression') return;
  const known = Object.create(null);
  const seen = new Set();
  let spread = false;
  for (const p of obj.properties) {
    if (p.type === 'SpreadElement' || (p.computed && p.key.type !== 'Literal')) { spread = true; continue; }
    const key = p.key.name ?? String(p.key.value);
    if (probe ? !probeFields.includes(key) : !Object.hasOwn(adbOptionsSchema.properties, key)) fail('未知选项 ' + key);
    else if (seen.has(key)) fail('ADB 重复选项 ' + key);
    else {
      const val = resolve(p.value);
      if (val.type === 'Literal' || (val.type === 'UnaryExpression' && val.operator === '-' && val.argument.type === 'Literal')) {
        known[key] = val.type === 'Literal' ? val.value : -val.argument.value;
        try { (probe ? checkProbeField : checkField)(key, known[key]); } catch (e) { fail(e.message); return; }
      }
      seen.add(key);
    }
  }
  if (spread) return;
  if (probe) {
    if (known.transport === 'server' && seen.has('adbPath')) fail('server 不使用 adbPath');
    return;
  }
  if (Object.keys(known).length === seen.size) {
    try { validateDeviceTarget(known); } catch (e) { fail(e.message); }
  } else {
    for (const k of adbOptionsSchema.required) if (!seen.has(k)) fail('ADB 缺少 ' + k);
    if (known.frameSource === 'adapter' && !seen.has('adapterId')) fail('适配器需要 adapterId');
    if (known.transport === 'server' && seen.has('adbPath')) fail('server 不使用 adbPath');
  }
}

module.exports = { lintAdbOptions };
