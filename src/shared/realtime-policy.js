'use strict';

const { visualCue } = require('./visual-cue');
const { checkInputSteps } = require('./realtime-schema');

const BEGIN = '// <meo-realtime-v1>';
const END = '// </meo-realtime-v1>';
const DECLARE = '  const policy = ';
const cueKinds = ['pixels', 'color_ratio', 'hsv_ratio', 'roi_diff'];

function newCue(kind) {
  if (kind === 'pixels') return { kind, points: '', mode: 'all' };
  if (kind === 'color_ratio') return { kind, region: '', color: '#ffffff', tolerance: 25, minRatio: 0.05, minCount: 10 };
  if (kind === 'roi_diff') return { kind, region: '', minMeanDiff: 6, minChangedRatio: 0.06, warmupFrames: 2 };
  return { kind, region: '', hMin: 0, hMax: 360, sMin: 0, sMax: 100, vMin: 80, vMax: 100, minRatio: 0.02, maxRatio: 1 };
}

function newPolicyRule(id) {
  return {
    id, name: '规则 ' + id.slice(1), track: 'action', priority: 10, cooldownMs: 500,
    interrupt: 'off', interruptible: true, limit: 1, sustainTicks: 1,
    cue: newCue('pixels'), action: { type: 'key', key: '', holdMs: 40 },
    effect: null, verifyWindowMs: [100, 600], verifyMode: 'any',
  };
}

function newPolicy(target = {}) {
  return {
    window_title: target.window_title || '', reference_width: target.reference_width || '',
    reference_height: target.reference_height || '', hz: 20, maxDurationSec: 10,
    allowInput: false, rules: [newPolicyRule('r1')],
  };
}

function requiredKeys(object, shape) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error('策略需要对象');
  for (const field of Object.keys(object)) if (!Object.hasOwn(shape, field)) throw new Error('未知策略字段 ' + field);
  for (const field of Object.keys(shape)) if (!Object.hasOwn(object, field)) throw new Error('缺少策略字段 ' + field);
}

function range(label, value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(label + ' 需为 ' + min + '–' + max + ' 的整数');
}

function validatePolicy(spec) {
  requiredKeys(spec, newPolicy());
  const title = spec.window_title;
  if (typeof title !== 'string' || !title.trim() || /^[=\s]/.test(title) || title.length > 512) throw new Error('请填写目标窗口的完整标题');
  range('参考宽度', spec.reference_width, 1, 32768);
  range('参考高度', spec.reference_height, 1, 32768);
  range('采样频率', spec.hz, 1, 60);
  range('最长运行秒数', spec.maxDurationSec, 1, 120);
  if (typeof spec.allowInput !== 'boolean') throw new Error('允许输入需为布尔值');
  if (!Array.isArray(spec.rules)) throw new Error('缺少策略规则');
  range('规则数', spec.rules.length, 1, 12);
  const ids = new Set();
  const keyTracks = new Map();
  for (const [i, rule] of spec.rules.entries()) {
    try {
      requiredKeys(rule, newPolicyRule('r1'));
      const { id, name, track, action, cue, effect, verifyWindowMs: window } = rule;
      if (!/^r[1-9]\d{0,3}$/.test(id) || ids.has(id)) throw new Error('规则 ID 重复或无效');
      ids.add(id);
      if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new Error('名称需为 1–64 字');
      if (!['action', 'movement', 'camera'].includes(track)) throw new Error('未知轨道');
      if (!['off', 'self', 'all'].includes(rule.interrupt) || typeof rule.interruptible !== 'boolean') throw new Error('抢占设置无效');
      range('优先级', rule.priority, 0, 999);
      range('冷却毫秒', rule.cooldownMs, 0, 120000);
      range('次数上限', rule.limit, 1, 20);
      range('连续命中帧数', rule.sustainTicks, 1, 60);
      for (const sensor of [cue, ...(effect === null ? [] : [effect])]) {
        if (sensor?.id !== undefined) throw new Error('信号 ID 由编辑器分配');
        visualCue(sensor, id, spec);
      }
      if (cue.kind === 'roi_diff' && !effect) throw new Error('差分脉冲不能以自然消退验证，请配置独立效果信号');
      if (effect && JSON.stringify(cue) === JSON.stringify(effect)) throw new Error('效果信号需与触发信号不同');
      if (!['any', 'hold'].includes(rule.verifyMode) || !Array.isArray(window) || window.length !== 2) throw new Error('验证窗口或方式无效');
      range('验证起点', window[0], 0, 9999);
      range('验证终点', window[1], window[0] + 1, 10000);
      checkInputSteps([action], id);
      range('按住毫秒', action.holdMs, 15, action.type === 'click' ? 200 : 5000);
      if (window[1] + action.holdMs >= spec.maxDurationSec * 1000) throw new Error('按住加验证的时长需小于控制器时限');
      if (action.type === 'key') {
        if (typeof action.key !== 'string' || !/^(?:[a-z0-9]|space|shift|up|down|left|right|enter|tab|esc|f(?:[1-9]|1[0-2]))$/.test(action.key)) throw new Error('请填写单个有效按键，如 space、a 或 f1');
        if (keyTracks.has(action.key) && keyTracks.get(action.key) !== track) throw new Error('不同轨道不能共享同一按键');
        keyTracks.set(action.key, track);
      } else if (action.type === 'click') {
        range('点击 X', action.x, 0, spec.reference_width - 1);
        range('点击 Y', action.y, 0, spec.reference_height - 1);
        if (!['left', 'right'].includes(action.button) || action.jitterPx !== 0) throw new Error('点击仅支持左键或右键，禁止抖动');
      } else throw new Error('仅支持单键与点击');
    } catch (err) { throw new Error('第 ' + (i + 1) + ' 条 · ' + err.message); }
  }
}

// Keep the emitted script independent of the editor bundle and its minifier.
// All perception, arbitration, key release and receipt timing live in meo.rt.
const BODY = String.raw`  const observeOnly = meo.dryRun || !policy.allowInput;
  const sensors = [], signals = {}, observed = {}, receipts = [], pending = new Set();
  let failure = '', summary = null;
  const rules = policy.rules.map(r => {
    const id = r.id, cue = id + '_cue', effect = id + '_effect';
    sensors.push({ ...r.cue, id: cue });
    if (r.effect) sensors.push({ ...r.effect, id: effect });
    signals[cue] = { sustainTicks: r.sustainTicks };
    observed[id] = { name: r.name, matchedFrames: 0, eligibleFrames: 0 };
    return {
      id, name: r.name, track: r.track, priority: r.priority, cooldownMs: r.cooldownMs,
      interrupt: r.interrupt !== 'off', interruptTracks: r.interrupt === 'all' ? 'all' : 'self',
      interruptible: r.interruptible, confidence: 'heuristic',
      when: s => !observeOnly && !failure && !pending.has(id) && (s.ruleHits[id] || 0) < r.limit &&
        s.signals[cue].active && (!r.effect || s.scan[effect].matched === false),
      steps: [r.action], onTrigger: () => { pending.add(id); },
      verifyMode: r.verifyMode, verifyWindowMs: r.verifyWindowMs,
      verifyEffect: (before, after) => r.effect
        ? before.scan[effect].matched === false && after.scan[effect].matched === true
        : before.scan[cue].matched === true && after.scan[cue].matched === false,
      onReceipt: receipt => {
        pending.delete(id);
        receipts.push(receipt);
        if (receipt.status === 'timeout') failure = receipt.reason;
        meo.log(r.name + ' #' + receipt.attemptId + ' · ' + receipt.status + ' · ' + receipt.reason,
          receipt.status === 'confirmed' ? 'info' : 'warn');
      },
    };
  });
  try {
    if (meo.getInputMode() !== 'foreground') throw new Error('实时策略仅支持前台输入');
    const target = await meo.findWindow({ title: policy.window_title, exact_title: true });
    if (!target?.hwnd) throw new Error('无法按完整标题绑定策略目标，请复核窗口标题');
    const controller = meo.rt.createController({
      hz: policy.hz, maxDurationSec: policy.maxDurationSec, captureMode: 'fast_screen',
      ephemeral: true, requireForeground: true, autoRefocus: false, maxOccludedMs: 1500,
      sensors, signals, rules,
      onTick: state => {
        if (state.width !== policy.reference_width || state.height !== policy.reference_height) {
          throw new Error('采样参考尺寸与策略不一致，停止输入');
        }
        for (const r of policy.rules) {
          const cue = r.id + '_cue';
          if (state.scan[cue].matched) observed[r.id].matchedFrames++;
          if (state.signals[cue].active && (!r.effect || !state.scan[r.id + '_effect'].matched)) observed[r.id].eligibleFrames++;
        }
      },
      stopWhen: s => failure || (!observeOnly && !pending.size &&
        policy.rules.every(r => (s.ruleHits[r.id] || 0) >= r.limit) && 'limit_reached'),
    });
    summary = await controller.run();
    if (summary.reason === 'window_occluded' || !summary.ticks) failure = 'window_occluded';
    if (!observeOnly && !failure && !receipts.length) failure = 'no_dispatch';
    if (!failure && receipts.some(r => r.status !== 'confirmed')) failure = 'incomplete_receipts';
  } catch (error) {
    failure = String(error.message || error);
    throw error;
  } finally {
    await meo.emitArtifact({
      kind: 'realtime_policy', title: '实时策略回执', tags: ['heuristic'],
      summary: (observeOnly ? '仅观察' : '输入 ' + receipts.length + ' 次') + ' · ' + (failure || summary?.reason || 'controller_stopped'),
      data: { version: 1, observeOnly, dryRun: meo.dryRun, observed, receipts, failure,
        reason: summary?.reason, actualHz: summary?.actualHz, preemptions: summary?.preemptions,
        occludedTicks: summary?.occludedTicks, maturity: summary?.maturity, ruleEfficacy: summary?.ruleEfficacy },
    });
  }
  if (failure) throw new Error('实时策略未通过 · ' + failure);`;

function render(spec) {
  const json = JSON.stringify(spec).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  return [BEGIN, '{', DECLARE + json + ';', BODY, '}', END].join('\n');
}

function readPolicy(source) {
  const start = source.indexOf(BEGIN);
  const close = source.indexOf(END);
  if (start < 0 && close < 0) return null;
  if (start < 0 || close < start || source.lastIndexOf(BEGIN) !== start || source.lastIndexOf(END) !== close) {
    throw new Error('实时策略标记重复或不完整，已保留原脚本');
  }
  const end = close + END.length;
  const block = source.slice(start, end).replaceAll('\r\n', '\n');
  let spec;
  try { spec = JSON.parse(block.split('\n')[2].slice(DECLARE.length, -1)); }
  catch { throw new Error('实时策略配置无法读取，已保留原脚本'); }
  if (render(spec) !== block) throw new Error('策略代码已手动修改，已保留原脚本。请先另存或恢复原策略块');
  validatePolicy(spec);
  return { spec, start, end };
}

function compilePolicy(spec, source = '') {
  validatePolicy(spec);
  const old = readPolicy(source);
  const block = render(spec);
  return old ? source.slice(0, old.start) + block + source.slice(old.end) : block + '\n' + source;
}

module.exports = { cueKinds, newCue, newPolicy, newPolicyRule, readPolicy, compilePolicy, validatePolicy };
