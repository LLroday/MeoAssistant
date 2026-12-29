'use strict';

const TRIGGER_TYPES = new Set(['manual', 'on_startup', 'after_startup', 'delay_once', 'interval', 'daily', 'once_at']);
const STEP_TYPES = new Set(['flow', 'auto_task', 'delay']);
const TASK_EXECUTION_MODES = new Set(['local', 'child_session', 'follow_flow']);
const STEP_EXECUTION_MODES = new Set(['inherit', 'flow', 'local', 'child_session']);
const ERROR_POLICIES = new Set(['continue', 'stop', 'retry']);
const POST_ACTION_TYPES = new Set(['none', 'notify', 'lock', 'sleep', 'hibernate', 'shutdown', 'close_app', 'run_auto_task']);
const choice = set => ({ type: 'string', enum: [...set] });
const conflictFields = {
  conflict_policy: { ...choice(['fail', 'skip', 'wait']), description: '定时派发时资源被占用，fail 记录失败、skip 跳过当次、wait 限时等待过期跳过。fail 时子会话被占用例外，会按子会话设置 busyWaitMinutes 等待。' },
  wait_limit_sec: { type: 'integer', minimum: 1, maximum: 86400, description: 'wait 策略针对每次派发的最大等待秒数，默认 60 秒。' },
};
function conflictSettings(src) {
  const { conflict_policy = 'fail', wait_limit_sec = 60 } = src;
  if (!conflictFields.conflict_policy.enum.includes(conflict_policy)) throw new Error('无效的 conflict_policy');
  if (!Number.isInteger(wait_limit_sec) || wait_limit_sec < 1 || wait_limit_sec > 86400) throw new Error('无效的 wait_limit_sec，需要 1 至 86400 的整数');
  return { conflict_policy, wait_limit_sec };
}
const tableFields = {
  action: { ...choice(['preview', 'create', 'export_results', 'export_failed']), description: 'preview 验证映射，create 用同一输入和 preview_id 建手动队列，export_results 导出逐行结果，export_failed 仅导出已知失败行供人工修正。' },
  flow_id: { type: 'string', description: '预览与创建使用的任务流 ID。' },
  format: { ...choice(['csv', 'json']), description: '输入或导出格式，导出默认 JSON。' },
  content: { type: 'string', description: 'UTF-8 CSV 含表头或 JSON 对象数组原文，不接受文件路径。上限 1 MiB、500 行。' },
  key_column: { type: 'string', description: '唯一且非空的行标识列。' },
  mapping: { type: 'object', additionalProperties: { type: 'string' }, description: '键为现有标量参数或选项名，值为列名。未映射的列不保存。' },
  name: { type: 'string', description: '生成的手动队列名称。' },
  execution_mode: choice(['local', 'child_session']),
  preview_id: { type: 'string', description: '创建时必填，来自同一输入、映射和流程修订的有效预览。' },
  task_id: { type: 'string', description: '导出时指定表格队列 ID。' },
};
const taskRunFields = {
  execution_mode: choice(TASK_EXECUTION_MODES),
  profile: { type: 'string', description: '可选：本次运行或预演使用的命名配置预设（Profile）ID 或名称，留空使用任务当前激活预设。' },
  wait: { type: 'boolean', description: '等待队列完成并返回记录。' },
  dry_run: { type: 'boolean', description: '运行模拟流程，会生成历史。只看计划请用 plan_only。' },
  ignore_checkpoint: { type: 'boolean', description: '本次完整重跑，不使用每日断点。' },
  plan_only: { type: 'boolean', description: '只读展开队列，查看会话、窗口、参数、断点、收尾和待核实项。不运行流程。' },
  resume_plan_id: { type: 'string', description: '同周期最新只读预演返回的 plan_id。只补漏项，不触发收尾。' },
  decisions: {
    type: 'array', description: '逐条核实 error / unknown。确认未完成且可以重做选 retry，确认已完成选 skip。未核实请勿提交。',
    items: { type: 'object', required: ['item_id', 'action'], additionalProperties: false,
      properties: { item_id: { type: 'string' }, action: { type: 'string', enum: ['retry', 'skip'] } } },
  },
};

// Reject ambiguous requests before choosing a live execution path. Never coerce flags.
function parseTaskRunOptions(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('自动任务运行参数必须为对象');
  const aliases = { executionMode: 'execution_mode', profileId: 'profile', profile_id: 'profile', dryRun: 'dry_run', ignoreCheckpoint: 'ignore_checkpoint', planOnly: 'plan_only', resumePlanId: 'resume_plan_id' };
  const values = Object.create(null);
  for (const [key, value] of Object.entries(body)) {
    if (key === 'task_id') continue;
    const name = Object.hasOwn(aliases, key) ? aliases[key] : key;
    if (!Object.hasOwn(taskRunFields, name)) throw new Error('未知运行参数 ' + key);
    if (Object.hasOwn(values, name)) throw new Error('重复运行参数 ' + name);
    const field = taskRunFields[name];
    if ((field.type === 'array' ? !Array.isArray(value) : typeof value !== field.type)
        || (field.enum && !field.enum.includes(value))) throw new Error('无效的 ' + name);
    values[name] = value;
  }
  if (values.plan_only && (values.dry_run || values.resume_plan_id || values.ignore_checkpoint)) {
    throw new Error('plan_only 仅用于只读预演，不可与试运行、补跑或忽略断点混用');
  }
  if (values.resume_plan_id !== undefined && (!values.resume_plan_id.trim() || values.dry_run || values.ignore_checkpoint)) {
    throw new Error('补跑需有效的 resume_plan_id，且不可使用试运行或忽略断点');
  }
  if (values.decisions && !values.resume_plan_id) throw new Error('decisions 必须配合 resume_plan_id');
  const seen = new Set();
  for (const entry of values.decisions || []) {
    if (!entry || typeof entry.item_id !== 'string' || !entry.item_id.trim() || !['retry', 'skip'].includes(entry.action)
        || Object.keys(entry).length !== 2 || seen.has(entry.item_id)) throw new Error('decisions 存在无效或重复的核实项');
    seen.add(entry.item_id);
  }
  return values;
}
const taskFields = {
  ...conflictFields,
  name: { type: 'string', description: '自动任务名称' },
  description: { type: 'string' },
  project: { type: 'string', description: '所属项目' },
  kind: { type: 'string', enum: ['main', 'sub'] },
  parent_id: { type: 'string' },
  color: { type: 'string' },
  execution_mode: { ...choice(TASK_EXECUTION_MODES), description: '队列运行环境，工具创建时默认 child_session' },
  enabled: { type: 'boolean', description: '是否启用调度，默认关闭' },
  trigger: {
    type: 'object', description: 'weekly 必须指定 weekdays，保存为 daily 加星期限制。0 为周日。时间按本机时区。',
    properties: {
      type: choice([...TRIGGER_TYPES, 'weekly']),
      time: { type: 'string', description: 'HH:mm' },
      weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } },
      interval_minutes: { type: 'number' }, delay_minutes: { type: 'number' },
      max_runs: { type: 'integer' }, run_at_iso: { type: 'string' },
    },
  },
  checkpoint: {
    type: 'object', description: '每日断点只记录实跑成功的非等待步骤，reset_hour 默认 4。',
    properties: { enabled: { type: 'boolean' }, reset_hour: { type: 'integer', minimum: 0, maximum: 23 } },
  },
  steps: {
    type: 'array', description: '按顺序执行，flow 需 flow_id，auto_task 需 auto_task_id。主动停止始终终止整个队列。',
    items: { type: 'object', properties: {
      id: { type: 'string' }, type: choice(STEP_TYPES), enabled: { type: 'boolean' }, label: { type: 'string' },
      flow_id: { type: 'string' }, auto_task_id: { type: 'string' }, execution_mode: choice(STEP_EXECUTION_MODES),
      input_mode: { type: 'string', enum: require('./input-contract').inputModes },
      use_custom_options: { type: 'boolean' }, options: { type: 'object' }, repeat_count: { type: 'integer' },
      on_error: choice(ERROR_POLICIES), retry_count: { type: 'integer' }, delay_seconds: { type: 'number' },
      delay_before_sec: { type: 'number' }, delay_after_sec: { type: 'number' },
    } },
  },
  post_action: { type: 'object', description: '试运行仅预演，不调用系统、外发通知或串联实跑。', properties: {
    type: choice(POST_ACTION_TYPES), only_on_success: { type: 'boolean' }, countdown_sec: { type: 'integer' },
    notify_message: { type: 'string' }, next_auto_task_id: { type: 'string' },
  } },
  active_profile: { type: 'string', description: '当前激活的配置预设 ID（留空使用基础配置）' },
  profiles: {
    type: 'array',
    description: '任务级命名配置预设（Profile）列表：每套预设可覆写队列运行环境与各步骤开关/参数/重复次数，无需复制整条队列。',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        execution_mode: { type: 'string', enum: ['', ...TASK_EXECUTION_MODES] },
        step_overrides: { type: 'object' },
      },
    },
  },
};

function pickTaskFields(value) {
  return Object.fromEntries(Object.keys(taskFields).filter(k => value[k] !== undefined).map(k => [k, value[k]]));
}

function validateTaskFields(value) {
  function check(obj, fields, prefix) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(prefix + ' 需要对象');
    for (const [name, spec] of Object.entries(fields)) {
      const v = obj[name];
      if (v === undefined) continue;
      const key = prefix + name;
      const invalid = () => { throw new Error('无效的 ' + key + (spec.enum ? '，可选 ' + spec.enum.join(' / ') : '')); };
      if (spec.enum && !spec.enum.includes(v)) invalid();
      if (spec.type === 'array') {
        if (!Array.isArray(v)) invalid();
        if (name === 'steps') v.forEach((s, i) => check(s, spec.items.properties, 'steps[' + i + '].'));
        if (name === 'profiles') v.forEach((p, i) => check(p, spec.items.properties, 'profiles[' + i + '].'));
        if (name === 'weekdays' && (!v.length || v.some(n => !Number.isInteger(n) || n < 0 || n > 6))) invalid();
      } else if (spec.type === 'object') {
        check(v, spec.properties || {}, key + '.');
      } else if (spec.type === 'integer') {
        if (!Number.isInteger(v) || v < spec.minimum || v > spec.maximum) invalid();
      } else if (typeof v !== spec.type || (spec.type === 'number' && !Number.isFinite(v))) invalid();
    }
  }
  check(value, taskFields, '');
  const trigger = value.trigger;
  if (trigger?.type === 'weekly' && !trigger.weekdays?.length) throw new Error('weekly 必须指定 weekdays');
  if (trigger?.time !== undefined && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(trigger.time)) throw new Error('无效的 trigger.time，需要 HH:mm');
  if (trigger?.type === 'once_at' && !Number.isFinite(Date.parse(trigger.run_at_iso))) throw new Error('无效的 trigger.run_at_iso');
  const ids = new Set();
  for (const [index, s] of (value.steps || []).entries()) {
    if (s.id && ids.has(s.id)) throw new Error('步骤 ID 重复: ' + s.id);
    if (s.id) ids.add(s.id);
    if (s.enabled === false) continue;
    if ((!s.type || s.type === 'flow') && !s.flow_id?.trim()) throw new Error('steps[' + index + '] 缺少 flow_id');
    if (s.type === 'auto_task' && !s.auto_task_id?.trim()) throw new Error('steps[' + index + '] 缺少 auto_task_id');
  }
  const profIds = new Set();
  for (const [index, p] of (value.profiles || []).entries()) {
    if (!String(p.name || '').trim()) throw new Error('profiles[' + index + '] 缺少 name');
    if (p.id) {
      if (profIds.has(p.id)) throw new Error('配置预设 ID 重复: ' + p.id);
      profIds.add(p.id);
    }
    if (p.step_overrides && typeof p.step_overrides === 'object') {
      for (const [sid, ov] of Object.entries(p.step_overrides)) {
        if (!ov || typeof ov !== 'object' || Array.isArray(ov)) {
          throw new Error(`profiles[${index}].step_overrides.${sid} 需要对象`);
        }
        if (ov.execution_mode !== undefined && !STEP_EXECUTION_MODES.has(ov.execution_mode)) {
          throw new Error(`profiles[${index}].step_overrides.${sid}.execution_mode 无效`);
        }
        if (ov.options !== undefined && (!ov.options || typeof ov.options !== 'object' || Array.isArray(ov.options))) {
          throw new Error(`profiles[${index}].step_overrides.${sid}.options 需要对象`);
        }
      }
    }
  }
}

module.exports = {
  TRIGGER_TYPES, STEP_TYPES, TASK_EXECUTION_MODES, STEP_EXECUTION_MODES, ERROR_POLICIES, POST_ACTION_TYPES,
  taskFields, pickTaskFields, validateTaskFields, taskRunFields, parseTaskRunOptions, conflictFields, conflictSettings, tableFields,
};
