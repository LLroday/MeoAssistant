'use strict';

// Android's logical input display and physical capture display are different
// namespaces. Never infer either ID from the other, or from list order.
const { checkField } = require('../../shared/adb-contract');

function number(key, digits) {
  if (!/^(0|[1-9]\d*)$/.test(digits)) throw new Error('ADB 无效的 ' + key);
  const n = Number(digits);
  checkField(key, n);
  return n;
}

function activities(lines) {
  let current;
  const seen = new Set();
  const records = [];
  for (const line of lines) {
    if (/^\s*Display\s+#/.test(line)) {
      const header = line.match(/^\s*Display\s+#(\d+)\s+\(activities from top to bottom\):\s*$/);
      if (!header) throw new Error('ADB 无法核实活动所在屏');
      current = number('displayId', header[1]);
      if (seen.has(current)) throw new Error('ADB 活动屏编号重复');
      seen.add(current);
      continue;
    }
    if (!/^\s*topResumedActivity\s*=/.test(line)) continue;
    if (current === undefined) throw new Error('ADB 活动缺少显示屏上下文');
    const record = line.match(/^\s*topResumedActivity\s*=\s*ActivityRecord\{([0-9a-f]+)\s+u(\d+)\s+([^/\s]+)\/([^\s]+)\s+t(\d+)\}\s*$/i);
    if (!record) {
      if (!/=\s*null\s*$/.test(line)) throw new Error('ADB 活动记录格式无法核实');
      records.push({ displayId: current });
      continue;
    }
    const [, activityToken, user, packageName, name, task] = record;
    checkField('packageName', packageName);
    checkField('activity', name);
    records.push({
      displayId: current, packageName, activityToken,
      activity: name.startsWith('.') ? packageName + name : name,
      userId: number('userId', user), taskId: number('taskId', task),
    });
  }
  return records;
}

function viewport(lines, displayId) {
  // The same viewport may be printed by several input readers. Accept only
  // identical duplicate evidence, and reject a physical screen shared by IDs.
  const owners = new Map();
  const selected = new Set();
  for (const line of lines) {
    if (!/^\s*Viewport\s+\w+\s*:/.test(line)) continue;
    // Input drivers also report standalone viewport dimensions in this dump.
    if (/^\s*Viewport\s+(?:Width|Height)\s*:\s*\d+\s*$/i.test(line)) continue;
    if (/\d\s+\d/.test(line)) throw new Error('ADB 视口数字格式不明确');
    const text = line.replace(/\s+/g, '');
    const logical = text.match(/:displayId=(\d+),/);
    const local = text.match(/,uniqueId=local:(\d+),/);
    if (!logical) throw new Error('ADB 视口缺少逻辑屏编号');
    const id = number('displayId', logical[1]);
    if (local) {
      checkField('physicalId', local[1]);
      if (owners.has(local[1]) && owners.get(local[1]) !== id) throw new Error('ADB 物理屏映射冲突');
      owners.set(local[1], id);
    }
    if (id === displayId) selected.add(text);
  }
  if (selected.size !== 1) throw new Error('ADB 目标视口缺失或冲突');
  const row = [...selected][0];
  const m = row.match(/^Viewport\w+:displayId=\d+,uniqueId=local:(\d+),(?:port=(?:\d+|<none>),)?orientation=([0-3]),logicalFrame=\[0,0,(\d+),(\d+)\],physicalFrame=\[0,0,\3,\4\],deviceSize=\[\3,\4\],isActive=(?:\[1\]|true|1)$/);
  if (!m) throw new Error('ADB 视口非活动、非本地或采集与输入尺寸不一致');
  const width = Number(m[3]), height = Number(m[4]);
  if (!width || !height || width > 16384 || height > 16384 || width * height > 32 * 1024 * 1024) {
    throw new Error('ADB 显示屏尺寸超出范围');
  }
  return { physicalId: m[1], orientation: Number(m[2]), width, height };
}

function resolveAdbTarget(snapshot, options, transportId = null) {
  const lines = snapshot.split(/\r?\n/);
  const records = activities(lines);
  const matches = records.filter(r => ['userId', 'packageName', 'activity', 'taskId', 'displayId']
    .every(key => options[key] === undefined || r[key] === options[key]));
  if (matches.length !== 1) throw new Error('ADB 目标活动不存在或不唯一，请检查用户、包、任务与逻辑屏');
  const record = matches[0];
  if (records.some(r => r !== record && (r.displayId === record.displayId || r.taskId === record.taskId))) {
    throw new Error('ADB 目标屏或任务存在冲突');
  }
  const screen = viewport(lines, record.displayId);
  if (options.physicalId !== undefined && options.physicalId !== screen.physicalId) throw new Error('ADB 目标物理屏不符');
  return Object.freeze({ serial: options.serial, transportId, ...record, ...screen });
}

function assertAdbSource(expected, actual) {
  for (const [key, value] of Object.entries(expected)) {
    if (!actual || !Object.hasOwn(actual, key) || actual[key] !== value) {
      throw new Error('ADB 目标来源已变化或未核实 ' + key + '，请重新绑定');
    }
  }
}

module.exports = { resolveAdbTarget, assertAdbSource };
