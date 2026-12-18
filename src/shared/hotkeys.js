'use strict';

const DEFAULT_HOTKEYS = {
  enabled: true,
  toggle_pause: 'F9',
  stop_active: 'F10',
  stop_all: 'Ctrl+F10',
  capture_target: 'Ctrl+Alt+1',
  capture_focused: 'Ctrl+Alt+2',
  capture_focused_add: 'Ctrl+Alt+3',
  toggle_demo_record: 'F8',
  toggle_uigraph_record: 'F6',
  uigraph_capture_screen: 'F7',
  uigraph_capture_standalone: 'Shift+F7',
  uigraph_undo_step: 'Shift+F6',
};

const HOTKEY_ACTION_META = [
  { key: 'toggle_pause', group: 'runtime', label: '暂停 / 继续当前任务', desc: '运行中一键挂起或恢复当前活动任务' },
  { key: 'stop_active', group: 'runtime', label: '停止当前活动任务', desc: '立即中止当前任务并安全松开所有键鼠' },
  { key: 'stop_all', group: 'runtime', label: '紧急停止全部并行任务', desc: '紧急刹停全部正在执行的任务与队列' },
  { key: 'toggle_uigraph_record', group: 'uigraph', label: '开始 / 停止界面路由录图', desc: '启停录图并在停止时自动聚类合成界面网络' },
  { key: 'uigraph_capture_screen', group: 'uigraph', label: '手动打点当前界面并连边', desc: '捕获当前界面并与上一节点自动建立跳转边' },
  { key: 'uigraph_capture_standalone', group: 'uigraph', label: '打点独立界面节点（不连边）', desc: '记录独立界面起点或新开分支' },
  { key: 'uigraph_undo_step', group: 'uigraph', label: '撤销上一步已录节点 / 边', desc: '回退录图中最近一次误打点记录' },
  { key: 'toggle_demo_record', group: 'demo', label: '开始 / 停止多模态示教录制', desc: '同步录制游戏画面 + WASAPI 独占音频 + 键鼠时间线' },
  { key: 'capture_target', group: 'collector', label: '截取收集台目标画面 → 画布', desc: '抓取收集台已锁定目标窗口并载入标注画布' },
  { key: 'capture_focused', group: 'collector', label: '截取当前焦点窗口 → 画布', desc: '抓取当前前台活动窗口并载入标注画布' },
  { key: 'capture_focused_add', group: 'collector', label: '截取当前焦点窗口 → 直入素材袋', desc: '免切屏将当前前台画面直接追加进素材收集袋' },
];

const HOTKEY_LABEL_MAP = Object.fromEntries(HOTKEY_ACTION_META.map((m) => [m.key, m.label]));

const LEGACY_CAPTURE_DEFAULTS = {
  capture_target: 'F6',
  capture_focused: 'F7',
  capture_focused_add: 'F8',
};

function normalizeHotkeyCombo(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const parts = s.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return '';
  let ctrl = false;
  let alt = false;
  let shift = false;
  let main = '';
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low === 'ctrl' || low === 'control') ctrl = true;
    else if (low === 'alt') alt = true;
    else if (low === 'shift') shift = true;
    else if (low === 'space' || p === ' ') main = 'Space';
    else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(p)) main = p.toUpperCase();
    else if (p.length === 1) main = p.toUpperCase();
    else main = p[0].toUpperCase() + p.slice(1);
  }
  if (!main) return '';
  const out = [];
  if (ctrl) out.push('Ctrl');
  if (alt) out.push('Alt');
  if (shift) out.push('Shift');
  out.push(main);
  return out.join('+');
}

function findHotkeyConflicts(hotkeys = {}) {
  const byNorm = new Map();
  for (const meta of HOTKEY_ACTION_META) {
    const raw = hotkeys?.[meta.key];
    const norm = normalizeHotkeyCombo(raw);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (!byNorm.has(key)) byNorm.set(key, { combo: norm, items: [] });
    byNorm.get(key).items.push({ action: meta.key, label: meta.label, combo: norm });
  }
  const conflictsByAction = {};
  const groups = [];
  for (const g of byNorm.values()) {
    if (g.items.length < 2) continue;
    groups.push(g);
    for (const item of g.items) {
      conflictsByAction[item.action] = g.items.filter((o) => o.action !== item.action);
    }
  }
  return {
    hasConflicts: groups.length > 0,
    conflictCount: groups.length,
    conflictsByAction,
    groups,
  };
}

/**
 * Automatically heals legacy config.json collisions where old Collector defaults
 * (capture_target=F6, capture_focused=F7, capture_focused_add=F8) collide with
 * newer UI Graph Recorder (F6/F7) and Demo Recorder (F8) defaults.
 */
function migrateLegacyHotkeyConflicts(hotkeys = {}) {
  const next = { ...hotkeys };
  const migrated = [];
  const conflicts = findHotkeyConflicts(next);
  if (!conflicts.hasConflicts) return { hotkeys: next, migrated };

  for (const [legacyKey, oldCombo] of Object.entries(LEGACY_CAPTURE_DEFAULTS)) {
    const curNorm = normalizeHotkeyCombo(next[legacyKey]);
    if (!curNorm || curNorm.toLowerCase() !== oldCombo.toLowerCase()) continue;
    const peers = conflicts.conflictsByAction[legacyKey];
    if (!peers || peers.length === 0) continue;
    const replacement = DEFAULT_HOTKEYS[legacyKey];
    const usedElsewhere = HOTKEY_ACTION_META.some(
      (m) => m.key !== legacyKey && normalizeHotkeyCombo(next[m.key]).toLowerCase() === replacement.toLowerCase(),
    );
    if (!usedElsewhere) {
      next[legacyKey] = replacement;
      migrated.push({ key: legacyKey, from: curNorm, to: replacement });
    }
  }
  return { hotkeys: next, migrated };
}

module.exports = {
  DEFAULT_HOTKEYS,
  HOTKEY_ACTION_META,
  HOTKEY_LABEL_MAP,
  normalizeHotkeyCombo,
  findHotkeyConflicts,
  migrateLegacyHotkeyConflicts,
};
