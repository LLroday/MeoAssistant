'use strict';

const { newFlow, addNode, addEdge } = require('../shared/flow');
const { visualCue } = require('../shared/visual-cue');
const { PRACTICE_ID, practiceFlow } = require('./demo-practice');

// A proposed rule is data. Never accept caller-supplied actions, node expressions,
// executable conditions, or coordinates in place of a recorded event.
function recordedAction(demo, event) {
  const hold = event.hold_ms / 1000;
  if (!Number.isFinite(hold) || hold < 0.01 || hold > 5 || event.incomplete) {
    throw new Error('仅支持按下与松开记录完整、持续 10–5000 毫秒的操作');
  }
  if (/^mouse_(left|right|middle)$/.test(event.key)) {
    const { x, y } = event.point || {};
    if (![x, y].every(Number.isInteger) || x < 0 || x >= demo.reference_width || y < 0 || y >= demo.reference_height) {
      throw new Error('缺少有效的录制客户区坐标，请在目标前台、光标可见时重新示教');
    }
    return { type: 'input.click', values: { button: event.key.slice(6), x, y, hold, jitterPx: 0, focus: false } };
  }
  if (!/^(?:[a-z0-9]|space|shift|up|down|left|right|enter|tab|esc|f(?:[1-9]|1[0-2]))$/.test(event.key)) {
    throw new Error('仅支持独立按键与单次点击，无法转换 ' + event.key);
  }
  return { type: 'input.key', values: { key: event.key, mode: 'tap', times: 1, hold, focus: false } };
}

function assemble(demo, name, plan, evidence) {
  const flow = newFlow({
    name: name || ('示教草稿 · ' + demo.name),
    project: demo.project,
    folder: '示教草稿',
    window_title: demo.window_title,
    reference_width: demo.reference_width,
    reference_height: demo.reference_height,
    supports_child_session: false,
    tags: ['heuristic', '示教草稿'],
    options: [{ key: 'allow_input', label: '已复核条件，允许真实输入', type: 'boolean', default: false }],
    settings: { input_mode: 'foreground', occlusion_policy: 'skip_error' },
    description: '未验证的示教候选。默认只观察首个信号。人工核对目标、条件和动作后才开启真实输入。失焦、超时或输入失败立即结束，不重试。',
    spec: {
      user_goal: '按示教片段中的信号与操作顺序生成候选蓝图',
      priorities: ['accuracy', 'stability'],
      non_negotiables: ['仅在目标前台且本步条件命中后发送一次输入', '不重复提交或自动恢复'],
      acceptance_criteria: ['逐项核验触发画面、动作与结果，视觉变化不能单独证明业务成功'],
      acceptance_rules: [{ id: 'demo_review', type: 'manual', label: '核对目标、触发时机及每步操作的实际结果' }],
      strategy_notes: 'heuristic · 离线校准 ' + demo.id + '。' + evidence.map(e =>
        e.demo_id + ' ' + e.steps.map(s => '#' + s.event_idx + ' TP/FP/TN/FN ' +
          [s.tp, s.fp, s.tn, s.fn].join('/') + ' ' + s.receipt + ' 人工标注 ' + s.manual_frames + ' 帧，未知 ' + s.unknown_frames + ' 帧').join('，')).join('。'),
    },
  });
  const link = (a, port, b) => addEdge(flow, a.id, port, b.id, 'in');
  const node = (type, title, x, y, values) => addNode(flow, type, x, y, title, values);
  const wait = (x, title, when, reverse = false) => node('control.reactor', title, x, 220, {
    hz: Math.min(30, Math.max(4, Math.round(demo.fps || 12))),
    captureMode: 'auto', maxDuration: reverse ? 3 : 5,
    exitExpr: '!scan.guard.isForeground',
    rules: [
      { id: 'guard', name: '前台身份', when: { kind: 'cursor_state' }, action: { kind: 'none' } },
      { id: 'cue', name: reverse ? '等待信号消退' : '示教候选', when: { ...when, negate: reverse }, action: { kind: 'exit' } },
    ],
  });
  const entry = node('control.branch', '已允许真实输入？', 380, 220, { condition: '=opt.allow_input' });
  link(flow.nodes[0], 'out', entry);
  // Keep the guard ahead of every dispatch, including the first action.
  const observe = wait(700, '只观察第一步，不发送输入', plan[0].when);
  observe.y = -180;
  const stopped = node('control.end', '仅观察 · 结束', 1030, -180, { status: 'stopped' });
  link(entry, 'false', observe);
  for (const port of ['exit', 'done', 'failed']) link(observe, port, stopped);
  let prev = entry, port = 'true', x = 700;
  for (const [i, step] of plan.entries()) {
    const check = wait(x, (i + 1) + ' · 等待前台与信号', step.when);
    const fail = node('control.end', '失焦、超时或失败', x + 320, 605, { status: 'failed' });
    link(prev, port, check);
    link(check, 'done', fail);
    link(check, 'failed', fail);
    const send = node(step.action.type, '单次 ' + step.event.key, x + 320, 220, step.action.values);
    link(check, 'exit', send);
    link(send, 'failed', fail);
    x += 640;
    if (evidence[0].steps[i].receipt === 'signal_cleared') {
      prev = wait(x, '核验示教中的信号消退', step.when, true);
      link(send, 'then', prev);
      link(prev, 'done', fail);
      link(prev, 'failed', fail);
      port = 'exit';
    } else {
      prev = node('control.log', '待确认动作效果', x, 220, { level: 'warn', message: '示教未提供可复现的后置信号。仅记录已派发，实际效果待核验。' });
      link(send, 'then', prev);
      port = 'then';
    }
    x += 330;
  }
  const pending = evidence[0].steps.some(s => s.receipt !== 'signal_cleared');
  link(prev, port, node('control.end', pending ? '未取得全部回执' : '视觉核验完成', x, 220, { status: pending ? 'stopped' : 'success' }));
  return flow;
}

async function buildDemoDraft({ demoRecorder, storage, broadcast }, args = {}) {
  if (!demoRecorder || !storage) throw new Error('示教录制或任务流存储服务未启用');
  if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length > 12) throw new Error('请选择 1–12 个示教步骤');
  const demo = demoRecorder.getDemo(args.demo_id);
  if (!demo || demo.id !== args.demo_id || !demo.window_title?.trim()
    || ![demo.reference_width, demo.reference_height].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('示教缺少目标窗口或有效参考尺寸');
  }
  const sources = [demo];
  if (args.validation_demo_id) {
    if (demo.id === PRACTICE_ID || args.validation_demo_id === PRACTICE_ID) throw new Error('离线练习不能与实录示教混用');
    const other = demoRecorder.getDemo(args.validation_demo_id);
    if (!other || other.id !== args.validation_demo_id || other.id === demo.id || other.project !== demo.project
      || other.reference_width !== demo.reference_width || other.reference_height !== demo.reference_height) {
      throw new Error('验证片段需来自同一项目、相同尺寸的另一段示教');
    }
    sources.push(other);
  }
  let previous = -1;
  const plan = args.steps.map((step, i) => {
    if (!Number.isSafeInteger(step?.event_idx) || Object.keys(step).some(k => !['event_idx', 'sensor', 'frame_labels'].includes(k))) {
      throw new Error('每步仅接受 event_idx、sensor 和 frame_labels，输入由示教事件生成');
    }
    const event = demo.events.find(e => e.idx === step.event_idx);
    if (!event || !Number.isFinite(event.t_ms) || event.t_ms <= previous) throw new Error('请选择真实记录且按时间递增的独立操作');
    const action = demo.id === PRACTICE_ID ? null : recordedAction(demo, event);
    if (demo.events.some(e => e !== event && event.t_ms < e.t_ms + e.hold_ms && e.t_ms < event.t_ms + event.hold_ms)) {
      throw new Error('所选按键存在重叠，请录制独立操作');
    }
    previous = event.t_ms;
    if (step.frame_labels !== undefined && (!Array.isArray(step.frame_labels) || step.frame_labels.some(l => l?.sensor_id !== undefined))) {
      throw new Error('单步 frame_labels 只允许标注本步信号');
    }
    return { event, action, when: visualCue(step.sensor, 'demo_step_' + i, demo), id: 'step_' + i, labels: step.frame_labels || [] };
  });
  const evidence = [];
  const problems = [];
  for (const src of sources) {
    const report = await demoRecorder.evaluateSensors(src.id, {
      pre_window_ms: 450, post_window_ms: 0,
      sensors: plan.map(s => ({ ...s.when, id: s.id, positive_keys: [s.event.key] })),
      frame_labels: src === demo ? plan.flatMap(s => s.labels.map(l => ({ ...l, sensor_id: s.id }))) : [],
      eventChecks: src === demo ? plan.map(s => ({ id: s.id, event_idx: s.event.idx })) : [],
    });
    if (!report.ok || !report.evaluated_frames) return { ...report, ok: false, saved: false, error: report.error || '没有有效示教帧' };
    const steps = plan.map((s, i) => {
      const hit = report.event_checks?.[i];
      const c = report.sensors.find(r => r.id === s.id)?.classification;
      if (c?.manual_false_positives) problems.push(src.name + ' 第 ' + (i + 1) + ' 步命中了人工标注的禁止触发帧，请先校准阈值');
      if (!c?.tp || !c.tn || (src === demo && !hit?.before_match)) {
        problems.push(src.name + ' 第 ' + (i + 1) + ' 步需同时命中操作前信号，并明确排除至少一个负样本');
      }
      return { event_idx: s.event.idx, key: s.event.key, ...c,
        receipt: hit?.after_match === false && s.when.kind !== 'roi_diff' ? 'signal_cleared' : 'unverified' };
    });
    evidence.push({ demo_id: src.id, evaluated_frames: report.evaluated_frames, invalid_frames: report.invalid_frames, steps });
  }
  const out = { confidence: 'heuristic', evidence, saved: false };
  if (problems.length) return { ...out, ok: false, error: problems.join('，') };
  const name = String(args.name || '').trim().slice(0, 120);
  const flow = demo.id === PRACTICE_ID ? practiceFlow(name, plan[0].when, evidence[0].steps[0]) : assemble(demo, name, plan, evidence);
  const validation = await storage.validateFlow(flow);
  if (!validation.ok) return { ...out, ok: false, validation, error: validation.errors.join('，') };
  if (args.save !== true) return { ...out, ok: true, flow, validation };
  const saved = await storage.saveFlow(flow, { source: 'demo', reason: '从示教另存为草稿' });
  broadcast?.({ type: 'flow_created', flow_id: saved.id, source: 'demo' });
  broadcast?.({ type: 'library_updated', source: 'demo' });
  return { ...out, ok: true, saved: true, flow: saved, flow_id: saved.id, validation };
}

module.exports = { buildDemoDraft };
