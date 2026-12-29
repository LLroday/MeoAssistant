'use strict';

const { validateDeviceTarget } = require('./adb-contract');
const { inspectChecks } = require('./scan-contract');

const params = Object.freeze({
  inspect: [], scan: ['checks'], click: ['x', 'y'],
  drag: ['x1', 'y1', 'x2', 'y2', 'durationMs'], key: ['keyCode'], text: ['text'],
});
const writes = new Set(['click', 'drag', 'key', 'text']);
function decode(value, field) {
  const obj = typeof value === 'string' ? JSON.parse(value) : value;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(field + ' 应为 JSON 对象');
  return obj;
}
function parseDeviceAction({ action = 'inspect', target = '{}', args = '{}' }) {
  if (!Object.hasOwn(params, action)) throw new Error('未知设备操作 ' + action);
  const options = validateDeviceTarget(decode(target, 'target'));
  const fields = params[action];
  const payload = decode(args, 'args');
  for (const k of Object.keys(payload)) if (!fields.includes(k)) throw new Error(action + ' 不支持参数 ' + k);
  const values = fields.map(k => {
    const v = payload[k];
    if (k === 'checks') {
      if (!Array.isArray(v) || !v.length || v.length > 512) throw new Error('scan 需要1–512 项的 checks 数组');
      const errors = inspectChecks(v, { still: true, requireId: true });
      if (errors.length) throw new Error(errors.join('，'));
    } else if (k === 'text') {
      if (typeof v !== 'string' || !/^[ -~]{1,512}$/.test(v) || v.includes('%s')) throw new Error('text 需要 1–512 个可打印 ASCII 字符且不含 %s');
    } else if (k === 'durationMs') {
      if (v === undefined) return 300;
      if (!Number.isSafeInteger(v) || v < 50 || v > 60000) throw new Error('durationMs 需要 50–60000 的整数');
    } else if (k === 'keyCode') {
      if (!(Number.isInteger(v) && v >= 0 && v <= 65535) && !(typeof v === 'string' && (/^KEYCODE_[A-Z0-9_]{1,64}$/.test(v) || (/^(?:0|[1-9][0-9]{0,4})$/.test(v) && Number(v) <= 65535)))) throw new Error('keyCode 需要 0–65535 或 KEYCODE_ 名称');
    } else if (!Number.isSafeInteger(v) || v < 0) throw new Error(k + ' 需要非负整数');
    return v;
  });
  return { action, options, values, write: writes.has(action) };
}
module.exports = { params, writes, parseDeviceAction };
