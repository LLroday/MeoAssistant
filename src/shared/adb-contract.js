'use strict';

// Shared by the device runtime, node editor, MCP and static analyser. Screen IDs
// have different domains. Never coerce a physical display ID through JS Number.
const required = ['serial', 'packageName', 'userId'];
const numberField = (maximum = 2147483647, minimum = 0) => ({ type: 'integer', minimum, maximum });
const fields = {
  serial: { type: 'string', pattern: '^[A-Za-z0-9_\\[][A-Za-z0-9._:\\[\\]%-]{0,255}$', description: 'adb devices 列出的唯一设备串号' },
  packageName: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)*$' },
  userId: { ...numberField(), description: 'Android 用户编号。必须显式指定' },
  activity: { type: 'string', pattern: '^\\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\\.[A-Za-z_$][A-Za-z0-9_$]*)*$', description: '完整活动类名或以点开头的短名' },
  taskId: numberField(),
  displayId: { ...numberField(), description: '逻辑输入屏编号' },
  physicalId: { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,19})$', description: '采集屏编号，十进制字符串' },
  transport: { type: 'string', enum: ['cli', 'server'], default: 'cli', description: '命令行或已运行的本机 ADB 服务' },
  timeoutMs: { ...numberField(60000, 100), default: 15000 },
  frameSource: { type: 'string', enum: ['adb', 'adapter'], default: 'adb', description: '通过 ADB 获取，或使用已登记的同项目本地服务' },
  adapterId: { type: 'string', pattern: '^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$', description: 'frameSource=adapter 时使用的项目服务 ID' },
  adbPath: { type: 'string', description: '仅 CLI 可选，本机 adb 可执行文件路径' },
};
const adbOptionsSchema = { type: 'object', required, additionalProperties: false, properties: fields };
const probeFields = ['transport', 'adbPath', 'cdpPort', 'cdpHost'];

function checkProbeField(key, value) {
  if (!probeFields.includes(key)) throw new Error('后端探测未知参数 ' + key);
  if (key === 'transport' || key === 'adbPath') checkField(key, value);
  if (key === 'cdpPort' && (!Number.isInteger(value) || value < 1 || value > 65535)) {
    throw new Error('cdpPort 需要 1–65535 的整数');
  }
  if (key === 'cdpHost' && (typeof value !== 'string' || !/^(?:[A-Za-z0-9._-]+|\[[a-fA-F0-9:.]+\])$/.test(value))) {
    throw new Error('cdpHost 需要主机名或 IP 地址，请分开填写端口');
  }
}

function checkField(key, value) {
  if (!Object.hasOwn(fields, key)) throw new Error('ADB 未知选项 ' + key);
  const field = fields[key];
  if (field.type === 'integer') {
    if (!Number.isInteger(value) || value < field.minimum || value > field.maximum) {
      throw new Error('ADB ' + key + ' 需要 ' + field.minimum + '–' + field.maximum + ' 的整数');
    }
    return;
  }
  if (typeof value !== 'string' || !value || value.length > 1024 || value !== value.trim() ||
      /[\0-\x1f]/.test(value) || (field.pattern && !new RegExp(field.pattern).test(value)) ||
      (field.enum && !field.enum.includes(value))) {
    throw new Error('ADB ' + key + ' 格式无效' + (field.enum ? '，允许 ' + field.enum.join(' / ') : '，请使用有效字符串'));
  }
  if (key === 'physicalId' && BigInt(value) > 18446744073709551615n) throw new Error('ADB physicalId 超出 64 位范围');
  if (key === 'adbPath' && !/(^|[\\/])adb(?:\.exe)?$/i.test(value)) throw new Error('adbPath 应指向 adb 或 adb.exe');
}

function normalizeAdbOptions(opts) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Error('ADB 需要目标选项对象');
  for (const k of required) if (!Object.hasOwn(opts, k)) throw new Error('ADB 缺少 ' + k);
  const result = { transport: 'cli', timeoutMs: 15000, frameSource: 'adb' };
  for (const [key, value] of Object.entries(opts)) {
    checkField(key, value);
    result[key] = value;
  }
  if (result.transport === 'server' && result.adbPath) throw new Error('ADB server 模式不使用 adbPath');
  if (result.frameSource !== 'adapter' && result.adapterId) throw new Error('adapterId 只适用于 frameSource=adapter');
  if (result.activity?.startsWith('.')) result.activity = result.packageName + result.activity;
  return result;
}

function validateDeviceTarget(opts) {
  const normalized = normalizeAdbOptions(opts);
  if (normalized.frameSource === 'adapter' && !normalized.adapterId) throw new Error('ADB 渲染适配器需要 adapterId');
  return normalized;
}

module.exports = { adbOptionsSchema, checkField, normalizeAdbOptions, validateDeviceTarget, probeFields, checkProbeField };
