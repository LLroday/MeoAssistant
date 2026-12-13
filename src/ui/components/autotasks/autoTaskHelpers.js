import {
  Play, Clock, Calendar, Repeat, Power, Bell, Lock, Moon, LogOut,
  ArrowRightCircle, Sparkles, Timer, PauseCircle,
} from 'lucide-react';

export const TASK_COLORS = ['#6d4aff', '#0891b2', '#16a34a', '#d97706', '#e11d48', '#2563eb', '#9333ea', '#0f766e'];

export const WEEKDAY_LABELS = [
  { val: 1, short: '一' },
  { val: 2, short: '二' },
  { val: 3, short: '三' },
  { val: 4, short: '四' },
  { val: 5, short: '五' },
  { val: 6, short: '六' },
  { val: 0, short: '日' },
];

export const TRIGGER_OPTIONS = [
  { id: 'manual', label: '手动触发', desc: '随时手动运行或被父任务调用', icon: Play },
  { id: 'on_startup', label: '启动即运行', desc: '打开妙妙助手后立即执行', icon: Sparkles },
  { id: 'after_startup', label: '启动后延迟', desc: '打开助手后等待指定分钟运行', icon: Timer },
  { id: 'delay_once', label: '单次倒计时', desc: '开启后延迟指定分钟执行一次', icon: Clock },
  { id: 'interval', label: '间隔循环', desc: '每隔一段时间运行 1 / N / 无限次', icon: Repeat },
  { id: 'daily', label: '每天定时', desc: '每天/指定星期固定时刻运行', icon: Calendar },
  { id: 'once_at', label: '指定日期时间', desc: '在某个具体时间点运行一次', icon: Calendar },
];

export const POST_ACTIONS = [
  { id: 'none', label: '无动作', desc: '执行完毕后保持当前状态', icon: PauseCircle },
  { id: 'notify', label: '发送通知', desc: '弹窗并推送外部通知消息', icon: Bell },
  { id: 'lock', label: '锁定屏幕', desc: '完成后锁定 Windows 桌面', icon: Lock },
  { id: 'sleep', label: '系统睡眠', desc: '完成后进入低功耗睡眠', icon: Moon },
  { id: 'hibernate', label: '系统休眠', desc: '保存内存状态并完全休眠', icon: Moon },
  { id: 'shutdown', label: '自动关机', desc: '倒计时结束后关闭计算机', icon: Power, danger: true },
  { id: 'close_app', label: '退出助手', desc: '完成后自动关闭妙妙助手', icon: LogOut },
  { id: 'run_auto_task', label: '衔接自动任务', desc: '完成后启动另一个自动任务', icon: ArrowRightCircle },
];

export const STARTER_TEMPLATES = [
  {
    title: '每日定时一条龙',
    desc: '每天固定时间按顺序跑完多个项目的日常任务流，完成后自动通知或关机',
    color: '#6d4aff',
    payload: {
      name: '每日例行巡检队列',
      description: '每天定时依次运行多项目日常任务流',
      kind: 'main',
      color: '#6d4aff',
      enabled: false,
      trigger: { type: 'daily', time: '04:05', weekdays: [0, 1, 2, 3, 4, 5, 6], max_runs: 0 },
      steps: [],
      post_action: { type: 'notify', only_on_success: false, countdown_sec: 60 },
    },
  },
  {
    title: '启动后自动执行',
    desc: '打开妙妙助手后等待 1 分钟自动拉起任务队列，适合开机自启挂机',
    color: '#0891b2',
    payload: {
      name: '启动自动任务队列',
      description: '应用启动后自动开始执行队列',
      kind: 'main',
      color: '#0891b2',
      enabled: false,
      trigger: { type: 'after_startup', delay_minutes: 1 },
      steps: [],
      post_action: { type: 'none', only_on_success: false },
    },
  },
  {
    title: '周期循环巡检',
    desc: '每隔固定时长自动执行 1 次、N 次或无限次循环',
    color: '#16a34a',
    payload: {
      name: '定时循环巡检',
      description: '按固定间隔循环执行指定任务流',
      kind: 'main',
      color: '#16a34a',
      enabled: false,
      trigger: { type: 'interval', interval_minutes: 60, max_runs: 0 },
      steps: [],
      post_action: { type: 'none', only_on_success: false },
    },
  },
];

export function summarizeTrigger(tr = {}) {
  switch (tr.type) {
    case 'on_startup': return '启动即运行';
    case 'after_startup': return `启动后 ${tr.delay_minutes || 10} 分钟`;
    case 'delay_once': return `${tr.delay_minutes || 10} 分钟后单次`;
    case 'interval': {
      const m = Number(tr.interval_minutes) || 60;
      const span = m >= 60 && m % 60 === 0 ? `${m / 60} 小时` : `${m} 分钟`;
      const lim = Number(tr.max_runs) > 0 ? ` · 共 ${tr.max_runs} 次` : ' · 循环';
      return `每 ${span}${lim}`;
    }
    case 'daily': {
      const days = Array.isArray(tr.weekdays) ? tr.weekdays : [0, 1, 2, 3, 4, 5, 6];
      const dayTag = days.length === 7 ? '每天' : (
        days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d)) ? '工作日'
          : days.length === 2 && days.includes(0) && days.includes(6) ? '周末'
            : `每周${days.length}天`
      );
      return `${dayTag} ${tr.time || '08:00'}`;
    }
    case 'once_at': {
      if (!tr.run_at_iso) return '指定时间（未设）';
      const d = new Date(tr.run_at_iso);
      if (Number.isNaN(d.getTime())) return '指定时间';
      return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    }
    default: return '手动运行';
  }
}

export function summarizePostAction(pa = {}, taskMap = new Map()) {
  switch (pa.type) {
    case 'notify': return '发送通知';
    case 'lock': return '锁定屏幕';
    case 'sleep': return '系统睡眠';
    case 'hibernate': return '系统休眠';
    case 'shutdown': return `${pa.countdown_sec || 60}s 后关机`;
    case 'close_app': return '退出助手';
    case 'run_auto_task': {
      const next = taskMap.get(pa.next_auto_task_id);
      return next ? `衔接：${next.name}` : '衔接自动任务';
    }
    default: return '无结束动作';
  }
}

export function toDatetimeLocalValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function statusBadgeMeta(status) {
  switch (status) {
    case 'running': return { label: '运行中', cls: 'running' };
    case 'success': return { label: '成功', cls: 'success' };
    case 'partial': return { label: '部分成功', cls: 'warn' };
    case 'error': return { label: '失败', cls: 'error' };
    case 'stopped': return { label: '已停止', cls: 'muted' };
    case 'skipped': return { label: '已跳过', cls: 'muted' };
    default: return { label: '等待', cls: 'muted' };
  }
}

export function sourceLabel(src) {
  switch (src) {
    case 'schedule': return '定时触发';
    case 'startup': return '启动触发';
    case 'parent_task': return '父任务调用';
    case 'post_action': return '衔接触发';
    default: return '手动运行';
  }
}

export function computeTaskExecPlan(task, flowMap, taskMap, overrideMode = '', visited = new Set()) {
  const rawTaskMode = ['local', 'child_session', 'follow_flow'].includes(overrideMode)
    ? overrideMode
    : (['local', 'child_session', 'follow_flow'].includes(task?.execution_mode) ? task.execution_mode : 'local');
  if (!task || visited.has(task.id)) {
    return {
      supported: true,
      unsupportedFlows: [],
      invalidSteps: [],
      effectiveMode: rawTaskMode === 'child_session' ? 'child_session' : 'local',
      usesLocal: rawTaskMode !== 'child_session',
      usesChild: rawTaskMode === 'child_session',
      stepModes: [],
    };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(task.id);
  const badAll = [];
  const badResolved = [];
  const stepModes = [];
  let usesLocal = false;
  let usesChild = false;

  for (const s of task.steps || []) {
    if (s.enabled === false) {
      stepModes.push('skipped');
      continue;
    }
    if (s.type === 'flow' && s.flow_id) {
      const f = flowMap.get(s.flow_id);
      const sup = f ? f.supports_child_session !== false : true;
      const flowDefault = (sup && f?.execution_mode === 'child_session') ? 'child_session' : 'local';
      const sm = s.execution_mode || 'inherit';
      let eff = 'local';
      if (sm === 'local') eff = 'local';
      else if (sm === 'child_session') eff = 'child_session';
      else if (sm === 'flow' || rawTaskMode === 'follow_flow') eff = flowDefault;
      else eff = rawTaskMode === 'child_session' ? 'child_session' : 'local';
      stepModes.push(eff);
      if (eff === 'child_session') usesChild = true;
      else usesLocal = true;
      if (!sup) {
        const nm = f?.name || s.flow_name || s.flow_id;
        badAll.push(nm);
        if (eff === 'child_session') badResolved.push(nm);
      }
    } else if (s.type === 'auto_task' && s.auto_task_id) {
      const sub = taskMap.get(s.auto_task_id);
      const sm = s.execution_mode || 'inherit';
      const subOverride = sm === 'local'
        ? 'local'
        : (sm === 'child_session' ? 'child_session' : (overrideMode || (rawTaskMode === 'follow_flow' ? '' : rawTaskMode)));
      if (sub) {
        const subRes = computeTaskExecPlan(sub, flowMap, taskMap, subOverride, nextVisited);
        stepModes.push(subRes.effectiveMode);
        if (subRes.usesLocal) usesLocal = true;
        if (subRes.usesChild) usesChild = true;
        for (const n of subRes.unsupportedFlows) badAll.push(n);
        for (const n of subRes.invalidSteps) badResolved.push(n);
      } else {
        const fb = subOverride === 'child_session' ? 'child_session' : 'local';
        stepModes.push(fb);
        if (fb === 'child_session') usesChild = true;
        else usesLocal = true;
      }
    } else {
      stepModes.push('delay');
    }
  }

  if (badAll.length === 0 && task.supports_child_session === false && Array.isArray(task.child_session_unsupported_flows) && task.child_session_unsupported_flows.length > 0) {
    for (const n of task.child_session_unsupported_flows) badAll.push(n);
  }

  let effectiveMode = rawTaskMode === 'child_session' ? 'child_session' : 'local';
  if (usesLocal && usesChild) effectiveMode = 'mixed';
  else if (usesChild) effectiveMode = 'child_session';
  else if (usesLocal) effectiveMode = 'local';

  const uniqBad = [...new Set(badAll)];
  const uniqInvalid = [...new Set(badResolved)];
  return {
    supported: uniqBad.length === 0,
    unsupportedFlows: uniqBad,
    invalidSteps: uniqInvalid,
    effectiveMode,
    usesLocal,
    usesChild,
    stepModes,
  };
}

export function formatExecModeMeta(effectiveMode, taskMode = 'local', { childOnline = false, childAutoConnect = true } = {}) {
  if (effectiveMode === 'mixed') {
    return {
      label: '混合（本机+子会话）',
      short: '混合模式',
      cls: 'cs-ready',
      tip: '队列中同时包含本机步骤与子会话步骤，引擎将按步骤自动切换并按需连接子会话',
    };
  }
  if (effectiveMode === 'child_session') {
    return {
      label: taskMode === 'follow_flow' ? '子会话（按流程）' : '子会话运行',
      short: '子会话',
      cls: 'cs-active',
      tip: childOnline
        ? '将在独立 Windows 子会话中真后台运行（手动与定时均生效）'
        : (childAutoConnect ? '将在 Windows 子会话中运行（未连接时自动连接）' : '将在 Windows 子会话中运行（请先连接或开启自动连接）'),
    };
  }
  return {
    label: taskMode === 'follow_flow' ? '本机（按流程）' : '本机运行',
    short: '本机',
    cls: '',
    tip: '将在本机主桌面以前台穿透模式运行（手动与定时均生效）',
  };
}
