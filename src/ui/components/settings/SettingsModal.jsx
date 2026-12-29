import React, { useEffect, useMemo, useState } from 'react';
import {
  Settings, Cpu, ShieldAlert, Gauge, PlugZap, Plus, Trash2,
  Loader2, Check, ClipboardCopy, Play, Keyboard, RotateCcw, Radio, RefreshCw, Server, Bell, Download,
  AlertTriangle, X,
} from 'lucide-react';
import Modal from '../common/Modal.jsx';
import { Select, WindowSelectInput } from '../common/Select.jsx';
import SidecarsTab from './SidecarsTab.jsx';
import EngineBackendsTab from './EngineBackendsTab.jsx';
import UpdatesAboutTab from './UpdatesAboutTab.jsx';
import ProvidersManager from '../ai/ProvidersManager.jsx';
import { api, request } from '../../api.js';
import { installMessage, mcpConfigJson } from '../../help/mcp.mjs';
import {
  DEFAULT_HOTKEYS,
  HOTKEY_ACTION_META,
  findHotkeyConflicts,
  normalizeHotkeyCombo,
} from '../../../shared/hotkeys.js';

const HUMANIZE_PRESET_SUMMARY = {
  off: '关闭拟人：严格按节点指定坐标与间隔执行，适合需要精确像素校准的流程。',
  light: '轻度拟人：落点高斯偏移 ±3px、间隔波动 ±12%、按住时长波动 ±15%、前延时 12–40ms、轻贝塞尔轨迹。',
  medium: '标准拟人：落点高斯偏移 ±6px、间隔波动 ±22%、按住时长波动 ±25%、前延时 25–85ms、贝塞尔轨迹 + 2 步后台逼近。',
  heavy: '强拟人：落点高斯偏移 ±10px、间隔波动 ±35%、按住时长波动 ±35%、前延时 45–160ms、慢速贝塞尔 + 3 步后台逼近。',
  custom: '自定义模式：按下方精细参数控制随机偏移、时间波动、贝塞尔曲线与后台逼近步数。',
};

function formatKeyEventCombo(e) {
  const k = e.key;
  if (!k || ['Control', 'Shift', 'Alt', 'Meta'].includes(k)) return null;
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  let main = k;
  if (main === ' ') main = 'Space';
  else if (main.length === 1) main = main.toUpperCase();
  else if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(main)) main = main.toUpperCase();
  else if (main === 'Escape') return '__CANCEL__';
  else if (main === 'Backspace' || main === 'Delete') return '';
  parts.push(main);
  return parts.join('+');
}

function HotkeyInput({ value = '', onChange, placeholder = '点击后按键录制…', conflicts = [] }) {
  const [recording, setRecording] = useState(false);
  const hasConflict = Array.isArray(conflicts) && conflicts.length > 0;

  useEffect(() => {
    if (!recording) return undefined;
    window.__meoRecordingHotkey = true;
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const combo = formatKeyEventCombo(e);
      if (combo === null) return;
      if (combo === '__CANCEL__') {
        setRecording(false);
        return;
      }
      onChange?.(combo ? normalizeHotkeyCombo(combo) : '');
      setRecording(false);
    };
    const onBlur = () => setRecording(false);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.__meoRecordingHotkey = false;
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [recording, onChange]);

  return (
    <div className="hotkey-field-wrap">
      <div className="hotkey-recorder">
        <button
          type="button"
          className={`hotkey-capture-btn ${recording ? 'recording' : ''} ${hasConflict && !recording ? 'conflict' : ''} ${!value && !recording ? 'empty' : ''}`}
          onClick={() => setRecording((v) => !v)}
          title="点击后直接按下想要绑定的快捷键组合（Esc 取消，Backspace 清空）"
        >
          {recording ? '请按下快捷键组合… (Esc 取消)' : (value || placeholder)}
        </button>
        {value && !recording && (
          <button type="button" className="icon-btn tiny hotkey-clear-btn" onClick={() => onChange?.('')} title="清空此快捷键">
            <X size={12} />
          </button>
        )}
      </div>
      {hasConflict && (
        <div className="hotkey-conflict-msg">
          <AlertTriangle size={11} /> 与「{conflicts.map((c) => c.label).join('、')}」冲突
        </div>
      )}
    </div>
  );
}

function initDraft(config) {
  return {
    assistant: {
      provider_id: config?.assistant?.provider_id || '',
      model_id: config?.assistant?.model_id || '',
      default_mode: config?.assistant?.default_mode || 'act',
      approval_policy: config?.assistant?.approval_policy || 'auto_read_confirm_exec',
      max_inline_images: config?.assistant?.max_inline_images ?? 3,
      auto_compact_ratio: config?.assistant?.auto_compact_ratio ?? 0.75,
      enable_web_fetch: Boolean(config?.assistant?.enable_web_fetch),
    },
    agent_bridge: {
      mode: 'local_agent',
      default_delivery: 'window_paste',
      target_agent_id: '',
      target_window_title: '',
      auto_submit_window: false,
      notify_on_review: true,
      auto_dispatch_review: false,
      custom_agents: [],
      ...(config?.agent_bridge || {}),
    },
    supervisor: {
      enabled: false,
      mode: 'suggest',
      backend: 'auto',
      stall_seconds: 90,
      no_progress_seconds: 0,
      error_burst_count: 5,
      error_burst_window: 60,
      periodic_minutes: 0,
      on_failure: true,
      pause_during_review: true,
      restart_after_fix: false,
      max_reviews_per_run: 5,
      cooldown_seconds: 120,
      ...(config?.supervisor || {}),
    },
    settings: {
      step_delay_ms: 0,
      capture_mode: 'auto',
      vision_backend: 'auto',
      vision_pro_path: '',
      ocr_backend: 'auto',
      ocr_model_dir: '',
      close_to_tray: true,
      auto_start: false,
      start_minimized: true,
      auto_check_updates: true,
      update_mirror_url: '',
      data_cache_ms: 120,
      node_timeout: 300,
      use_scancode: true,
      focus_before_input: false,
      ...(config?.settings || {}),
      hotkeys: {
        ...DEFAULT_HOTKEYS,
        ...(config?.settings?.hotkeys || {}),
      },
      humanize: {
        mode: 'off',
        jitterPx: 0,
        timingPct: 0,
        holdJitterPct: 0,
        preDelayMinMs: 0,
        preDelayMaxMs: 0,
        curveMove: false,
        curveDurationMs: 0,
        hoverApproach: false,
        hoverSteps: 0,
        ...(config?.settings?.humanize || {}),
      },
    },
  };
}

export default function SettingsModal({ config, health, windows = [], initialTab = 'agent', onClose, onSave, toast }) {
  const [tab, setTab] = useState(initialTab || 'agent');
  const [draft, setDraft] = useState(() => initDraft(config));
  const [liveAiConfig, setLiveAiConfig] = useState(config);
  const [saving, setSaving] = useState(false);
  const [benchWin, setBenchWin] = useState('');
  const [benching, setBenching] = useState(false);
  const [benchResult, setBenchResult] = useState(null);
  const [detectedAgents, setDetectedAgents] = useState([]);
  const [discoveringAgents, setDiscoveringAgents] = useState(false);
  const [visionStatus, setVisionStatus] = useState(null);
  const [ocrStatus, setOcrStatus] = useState(null);

  useEffect(() => {
    setLiveAiConfig(config);
  }, [config]);

  useEffect(() => {
    if (tab === 'perf') {
      api.visionStatus().then(setVisionStatus).catch(() => {});
      api.ocrStatus(true).then(setOcrStatus).catch(() => {});
    }
  }, [tab]);

  useEffect(() => {
    if (window.meoDesktop?.getDesktopPrefs) {
      window.meoDesktop.getDesktopPrefs().then((prefs) => {
        if (!prefs) return;
        setDraft((d) => ({
          ...d,
          settings: {
            ...d.settings,
            close_to_tray: prefs.closeToTray !== false,
            auto_start: Boolean(prefs.autoStart),
            start_minimized: prefs.startMinimized !== false,
          },
        }));
      }).catch(() => {});
    }
  }, []);

  const refreshDetectedAgents = async (force = false) => {
    setDiscoveringAgents(true);
    try {
      const res = await api.discoverAgents(force);
      setDetectedAgents(res.agents || []);
    } catch { /* ignore */ }
    finally { setDiscoveringAgents(false); }
  };

  useEffect(() => {
    void refreshDetectedAgents(false);
  }, []);

  const addCustomAgent = () => setDraft((d) => ({
    ...d,
    agent_bridge: {
      ...d.agent_bridge,
      custom_agents: [
        ...(d.agent_bridge.custom_agents || []),
        {
          id: `agent_${Math.random().toString(16).slice(2, 8)}`,
          name: '自定义 Agent',
          kind: 'window',
          window_match: '',
          command: 'codex exec "请阅读 {{brief_path}} 并结合 meo-assistant MCP 工具完成任务"',
          webhook_url: 'http://127.0.0.1:8787/inbox',
          cwd: '',
          auto_submit: false,
        },
      ],
    },
  }));

  const updateCustomAgent = (idx, patch) => setDraft((d) => ({
    ...d,
    agent_bridge: {
      ...d.agent_bridge,
      custom_agents: (d.agent_bridge.custom_agents || []).map((a, i) => (i === idx ? { ...a, ...patch } : a)),
    },
  }));

  const removeCustomAgent = (idx) => setDraft((d) => ({
    ...d,
    agent_bridge: {
      ...d.agent_bridge,
      custom_agents: (d.agent_bridge.custom_agents || []).filter((_, i) => i !== idx),
    },
  }));

  const runBench = async () => {
    setBenching(true);
    setBenchResult(null);
    try {
      const res = await api.benchCapture({ window_title: benchWin.trim(), count: 10 });
      setBenchResult(res);
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setBenching(false);
    }
  };

  const hotkeyConflicts = useMemo(
    () => findHotkeyConflicts(draft.settings.hotkeys || {}),
    [draft.settings.hotkeys],
  );

  const save = async () => {
    if (draft.settings.hotkeys?.enabled !== false && hotkeyConflicts.hasConflicts) {
      setTab('controls');
      const summary = hotkeyConflicts.groups.map((g) => g.combo).join(' / ');
      toast?.(`存在 ${hotkeyConflicts.conflictCount} 组全局快捷键冲突（${summary}），请先调整或点击「一键修复冲突」`, 'error');
      return;
    }
    setSaving(true);
    try {
      await onSave({
        assistant: draft.assistant,
        agent_bridge: draft.agent_bridge,
        supervisor: draft.supervisor,
        settings: draft.settings,
      });
      if (window.meoDesktop?.setDesktopPrefs) {
        await window.meoDesktop.setDesktopPrefs({
          closeToTray: draft.settings.close_to_tray !== false,
          autoStart: Boolean(draft.settings.auto_start),
          startMinimized: draft.settings.start_minimized !== false,
        }).catch(() => {});
      }
      toast?.('设置已保存', 'success');
      onClose();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const [mcpCheck, setMcpCheck] = useState(null);
  const [mcpPending, setMcpPending] = useState(false);
  const connection = mcpCheck || health?.mcp_check;
  async function verifyMcp() {
    setMcpPending(true);
    try { setMcpCheck(await request('/api/mcp/check', { method: 'POST' })); }
    catch (e) { setMcpCheck({ ok: false, checked_at: Date.now(), error: e.message }); }
    finally { setMcpPending(false); }
  }
  const mcpJson = mcpConfigJson(health?.mcp_config);

  const copy = async (txt) => {
    try {
      await navigator.clipboard.writeText(txt);
      toast?.('已复制到剪贴板', 'success');
    } catch { toast?.('复制失败', 'warn'); }
  };

  return (
    <Modal
      title="全局设置与系统诊断"
      subtitle="配置大模型服务商、AI 监督默认策略、引擎截图性能与外部 MCP 接入"
      icon={<Settings size={18} />}
      xl
      className="settings-modal"
      onClose={onClose}
      footer={(
        <>
          <span className="foot-left">
            数据目录：<code>{health?.data_dir || 'data'}</code>
          </span>
          <button className="btn ghost" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={saving} onClick={save}>
            {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />} 保存设置
          </button>
        </>
      )}
    >
      <div className="settings-layout">
        <div className="settings-nav">
          <button className={tab === 'agent' ? 'active' : ''} onClick={() => setTab('agent')}><Radio size={14} /> 本机 Agent 协作</button>
          <button className={tab === 'controls' ? 'active' : ''} onClick={() => setTab('controls')}>
            <Keyboard size={14} /> 快捷键与拟人
            {hotkeyConflicts.hasConflicts && (
              <span className="settings-nav-badge" title={`存在 ${hotkeyConflicts.conflictCount} 组快捷键冲突`}>
                {hotkeyConflicts.conflictCount}
              </span>
            )}
          </button>
          <button className={tab === 'supervisor' ? 'active' : ''} onClick={() => setTab('supervisor')}><ShieldAlert size={14} /> AI 监督默认</button>
          <button className={tab === 'perf' ? 'active' : ''} onClick={() => setTab('perf')}><Gauge size={14} /> 性能与基准</button>
          <button className={tab === 'backends' ? 'active' : ''} onClick={() => setTab('backends')}><Bell size={14} /> 通知与后端</button>
          <button className={tab === 'sidecars' ? 'active' : ''} onClick={() => setTab('sidecars')}><Server size={14} /> 本地服务</button>
          <button className={tab === 'mcp' ? 'active' : ''} onClick={() => setTab('mcp')}><PlugZap size={14} /> MCP 配置接入</button>
          <button className={tab === 'ai' ? 'active' : ''} onClick={() => setTab('ai')}><Cpu size={14} /> 模型与内置 Agent</button>
          <button className={tab === 'about' ? 'active' : ''} onClick={() => setTab('about')}><Download size={14} /> 更新与关于</button>
        </div>

        <div className="settings-content">
          {tab === 'agent' && (
            <div className="form-grid">
              <h3>本机 Agent 协作模式（推荐 · 免 API Key 配置）</h3>
              <p className="muted-sm">
                将「素材快速收集包」「创建/优化任务流」「AI 运行审查」直接打包推送至本机运行的 Antigravity / Codex / Claude / Cursor 等外部桌面或 CLI Agent，由其通过 MCP 读写任务流、审查现场并回写结果。
              </p>

              <div className="grid-2 gap-8">
                <div className="field">
                  <label>默认 AI 协作引擎</label>
                  <Select
                    value={draft.agent_bridge.mode}
                    onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, mode: e.target.value } }))}
                  >
                    <option value="local_agent">本机 Agent 协作（MCP + 一键推送，推荐）</option>
                    <option value="builtin_api">内置妙妙 Agent（自配 API / 本地 Ollama）</option>
                  </Select>
                </div>
                <div className="field">
                  <label>默认推送方式</label>
                  <Select
                    value={draft.agent_bridge.default_delivery}
                    onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, default_delivery: e.target.value } }))}
                  >
                    <option value="window_paste">窗口直推粘贴（聚焦目标 Agent 窗口并 Ctrl+V）</option>
                    <option value="cli_exec">CLI Agent 后台直推（如 codex / claude / 自定义命令）</option>
                    <option value="clipboard_mcp">仅复制指令 + MCP 队列（零窗口切换干扰）</option>
                    <option value="mcp_queue">仅写入 MCP 待办队列</option>
                    <option value="webhook">本地 HTTP Webhook 推送</option>
                  </Select>
                </div>
              </div>

              <div className="settings-toggle-grid">
                <label className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.agent_bridge.auto_submit_window)}
                      onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, auto_submit_window: e.target.checked } }))}
                    />
                    <span className="meo-switch-track" />
                  </span>
                  <span>窗口直推粘贴后自动按 Enter 提交</span>
                </label>
                <label className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input
                      type="checkbox"
                      checked={draft.agent_bridge.notify_on_review !== false}
                      onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, notify_on_review: e.target.checked } }))}
                    />
                    <span className="meo-switch-track" />
                  </span>
                  <span>运行审查触发时蜂鸣提醒</span>
                </label>
                <label className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.agent_bridge.auto_dispatch_review)}
                      onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, auto_dispatch_review: e.target.checked } }))}
                    />
                    <span className="meo-switch-track" />
                  </span>
                  <span>看门狗触发审查时自动推送默认 Agent</span>
                </label>
              </div>

              <div className="bench-box mt-6">
                <div className="row justify-between mb-8">
                  <strong>已探测到的本机 Agent（{detectedAgents.length}）</strong>
                  <button type="button" className="btn tiny" disabled={discoveringAgents} onClick={() => refreshDetectedAgents(true)}>
                    <RefreshCw size={11} className={discoveringAgents ? 'spin' : ''} /> 重新探测
                  </button>
                </div>
                {detectedAgents.length === 0 ? (
                  <div className="muted-sm">暂未检测到运行中的常见 Agent 窗口或 CLI；你仍可使用任意桌面窗口选择或下方自定义适配。</div>
                ) : (
                  <div className="detected-agent-list">
                    {detectedAgents.map((a) => (
                      <div key={a.id} className="detected-agent-row">
                        <div className="min-w-0 flex-1">
                          <strong className="text-sm">{a.name}</strong>
                          <span className="tag ml-6">{a.kind === 'cli' ? 'CLI' : (a.kind === 'webhook' ? 'Webhook' : (a.running ? '运行中窗口' : '未启动'))}</span>
                          {a.window_title && <div className="muted-sm" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.window_title}</div>}
                          {a.bin_path && <div className="muted-sm mono">{a.bin_path}</div>}
                        </div>
                        <button
                          type="button"
                          className={`btn tiny ${draft.agent_bridge.target_agent_id === a.id ? 'primary' : ''}`}
                          onClick={() => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, target_agent_id: a.id } }))}
                        >
                          {draft.agent_bridge.target_agent_id === a.id ? '默认目标' : '设为默认'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="row justify-between mt-8">
                <h3>自定义本机 Agent 适配器（{(draft.agent_bridge.custom_agents || []).length}）</h3>
                <button type="button" className="btn small primary" onClick={addCustomAgent}><Plus size={12} /> 添加适配器</button>
              </div>
              {(draft.agent_bridge.custom_agents || []).map((ca, idx) => (
                <div key={ca.id} className="provider-card">
                  <div className="row justify-between mb-8">
                    <strong>{ca.name || '未命名适配器'}</strong>
                    <button type="button" className="icon-btn micro danger" onClick={() => removeCustomAgent(idx)}><Trash2 size={12} /></button>
                  </div>
                  <div className="grid-2 gap-8">
                    <div className="field">
                      <label>显示名称（如自定义桌面 / CLI Agent）</label>
                      <input className="input" value={ca.name} onChange={(e) => updateCustomAgent(idx, { name: e.target.value })} />
                    </div>
                    <div className="field">
                      <label>适配类型</label>
                      <Select value={ca.kind} onChange={(e) => updateCustomAgent(idx, { kind: e.target.value })}>
                        <option value="window">桌面窗口标题匹配</option>
                        <option value="cli">本机 CLI 命令模板</option>
                        <option value="webhook">本地 HTTP Webhook</option>
                      </Select>
                    </div>
                  </div>
                  {ca.kind === 'window' && (
                    <div className="field mt-8">
                      <label>窗口标题关键词（部分匹配）</label>
                      <input className="input" value={ca.window_match || ''} placeholder="例如：Antigravity / Cursor / Claude" onChange={(e) => updateCustomAgent(idx, { window_match: e.target.value })} />
                    </div>
                  )}
                  {ca.kind === 'cli' && (
                    <div className="field mt-8">
                      <label>CLI 命令模板（支持 {'{{brief_path}}'} / {'{{task_id}}'} / {'{{prompt}}'}）</label>
                      <input className="input mono" value={ca.command || ''} onChange={(e) => updateCustomAgent(idx, { command: e.target.value })} />
                    </div>
                  )}
                  {ca.kind === 'webhook' && (
                    <div className="field mt-8">
                      <label>本地 Webhook POST 地址</label>
                      <input className="input mono" value={ca.webhook_url || ''} placeholder="http://127.0.0.1:8787/inbox" onChange={(e) => updateCustomAgent(idx, { webhook_url: e.target.value })} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {tab === 'ai' && (
            <div className="form-grid" style={{ gap: 14 }}>
              <ProvidersManager
                config={liveAiConfig || config}
                compact
                onConfigSaved={(saved) => {
                  const next = saved?.config || saved;
                  if (next) setLiveAiConfig(next);
                }}
                toast={toast}
              />

              <div className="settings-card">
                <h3 style={{ marginBottom: 10 }}>内置 Agent 默认策略</h3>
                <div className="grid-2 gap-8">
                  <div className="field">
                    <label>默认启动模式</label>
                    <Select
                      value={draft.assistant.default_mode || 'act'}
                      onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, default_mode: e.target.value } }))}
                    >
                      <option value="act">Act 执行模式（250 步极端保险丝 + 死循环熔断）</option>
                      <option value="goal">Goal 持久自主模式（无轮次上限，持续推进直至达标）</option>
                      <option value="plan">Plan 规划模式（仅只读调研出方案，确认后再动手）</option>
                    </Select>
                  </div>
                  <div className="field">
                    <label>默认工具审批策略</label>
                    <Select
                      value={draft.assistant.approval_policy || 'auto_read_confirm_exec'}
                      onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, approval_policy: e.target.value } }))}
                    >
                      <option value="auto_read_confirm_exec">智能放行（读/改自动，实机与删除确认）</option>
                      <option value="confirm_all_writes">严格确认（所有写入与实机均需确认）</option>
                      <option value="auto_all">高效托管（除删除外自动放行）</option>
                      <option value="full_auto">完全自由（含实机与删除全放行 · 无人值守推荐配 Goal）</option>
                    </Select>
                  </div>
                  <div className="field">
                    <label>上下文最多保留原图张数 (1–8 · 防止视觉 Token 爆炸)</label>
                    <input
                      type="number"
                      className="input"
                      min="1"
                      max="8"
                      value={draft.assistant.max_inline_images ?? 3}
                      onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, max_inline_images: Number(e.target.value) || 3 } }))}
                    />
                  </div>
                  <div className="field">
                    <label>自动折叠压缩触发阈值 (0.40–0.92)</label>
                    <input
                      type="number"
                      className="input"
                      step="0.05"
                      min="0.4"
                      max="0.92"
                      value={draft.assistant.auto_compact_ratio ?? 0.75}
                      onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, auto_compact_ratio: Number(e.target.value) || 0.75 } }))}
                    />
                  </div>
                  <div className="field">
                    <label>只读网页抓取（可选扩展）</label>
                    <label className="settings-toggle-pill" style={{ marginTop: 2 }}>
                      <span className="meo-switch sm">
                        <input
                          type="checkbox"
                          checked={Boolean(draft.assistant.enable_web_fetch)}
                          onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, enable_web_fetch: e.target.checked } }))}
                        />
                        <span className="meo-switch-track" />
                      </span>
                      <span>允许调用 web_fetch 查阅公开网页</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === 'controls' && (
            <div className="form-grid settings-stack">
              <div className="settings-card">
                <div className="settings-card-head">
                  <h3>系统托盘与开机自启（桌面常驻）</h3>
                </div>
                <div className="settings-toggle-list">
                  <label className="settings-toggle-row">
                    <span className="meo-switch sm">
                      <input
                        type="checkbox"
                        checked={draft.settings.close_to_tray !== false}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, close_to_tray: e.target.checked },
                        }))}
                      />
                      <span className="meo-switch-track" />
                    </span>
                    <span className="settings-toggle-text">
                      <strong>点击关闭按钮时最小化到系统托盘</strong>
                      <span className="settings-toggle-desc">保持定时任务与子会话后台运行，双击托盘图标随时恢复主界面</span>
                    </span>
                  </label>
                  <label className="settings-toggle-row">
                    <span className="meo-switch sm">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.settings.auto_start)}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, auto_start: e.target.checked },
                        }))}
                      />
                      <span className="meo-switch-track" />
                    </span>
                    <span className="settings-toggle-text">
                      <strong>开机自动启动妙妙助手</strong>
                      <span className="settings-toggle-desc">登录 Windows 后自动拉起引擎，配合定时自动任务实现无人值守</span>
                    </span>
                  </label>
                  <label className={`settings-toggle-row ${!draft.settings.auto_start ? 'disabled' : ''}`}>
                    <span className="meo-switch sm">
                      <input
                        type="checkbox"
                        checked={draft.settings.start_minimized !== false}
                        disabled={!draft.settings.auto_start}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, start_minimized: e.target.checked },
                        }))}
                      />
                      <span className="meo-switch-track" />
                    </span>
                    <span className="settings-toggle-text">
                      <strong>开机自启时静默驻留托盘</strong>
                      <span className="settings-toggle-desc">不弹出主窗口打扰桌面（需先开启「开机自动启动」）</span>
                    </span>
                  </label>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <h3>全局 OS 级快捷键（任意游戏窗口内直接生效）</h3>
                    <div className="settings-toggle-desc">即使游戏在前台或键鼠被高频占用，按键仍可即时触发；所有组别自动检测冲突</div>
                  </div>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      setDraft((d) => ({
                        ...d,
                        settings: { ...d.settings, hotkeys: { ...DEFAULT_HOTKEYS } },
                      }));
                      toast?.('已恢复全部无冲突默认快捷键（点击「保存设置」生效）', 'info');
                    }}
                  >
                    <RotateCcw size={12} /> 恢复默认
                  </button>
                </div>

                <label className="settings-toggle-row mb-8">
                  <span className="meo-switch sm">
                    <input
                      type="checkbox"
                      checked={draft.settings.hotkeys?.enabled !== false}
                      onChange={(e) => setDraft((d) => ({
                        ...d,
                        settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, enabled: e.target.checked } },
                      }))}
                    />
                    <span className="meo-switch-track" />
                  </span>
                  <span className="settings-toggle-text">
                    <strong>启用 OS 级全局热键监听</strong>
                  </span>
                </label>

                {hotkeyConflicts.hasConflicts && (
                  <div className="settings-conflict-banner">
                    <div className="row gap-8 flex-1 min-w-0">
                      <AlertTriangle size={15} className="shrink-0" />
                      <div className="min-w-0">
                        <strong>检测到 {hotkeyConflicts.conflictCount} 组快捷键冲突</strong>
                        <div className="settings-conflict-detail">
                          {hotkeyConflicts.groups.map((g) => (
                            `${g.combo}（${g.items.map((x) => x.label).join(' / ')}）`
                          )).join('；')}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn tiny primary"
                      onClick={() => {
                        setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, hotkeys: { ...DEFAULT_HOTKEYS } },
                        }));
                        toast?.('已一键重置为无冲突方案，请点击右下角「保存设置」生效', 'success');
                      }}
                    >
                      一键修复冲突
                    </button>
                  </div>
                )}

                {[
                  { id: 'runtime', title: '任务紧急控制' },
                  { id: 'uigraph', title: '界面路由录图' },
                  { id: 'demo', title: '多模态示教录制' },
                  { id: 'collector', title: '素材快速收集' },
                ].map((grp) => {
                  const items = HOTKEY_ACTION_META.filter((m) => m.group === grp.id);
                  return (
                    <div key={grp.id} className="settings-hk-group">
                      <div className="settings-hk-group-title">{grp.title}</div>
                      <div className="grid-2 gap-10">
                        {items.map((meta) => (
                          <div key={meta.key} className="field">
                            <label title={meta.desc}>{meta.label}</label>
                            <HotkeyInput
                              value={draft.settings.hotkeys?.[meta.key] || ''}
                              conflicts={hotkeyConflicts.conflictsByAction[meta.key] || []}
                              onChange={(v) => setDraft((d) => ({
                                ...d,
                                settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, [meta.key]: v } },
                              }))}
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <h3>全局拟人化输入防检测</h3>
                </div>
                <div className="field">
                  <label>默认拟人化档位（单个任务流可在流程设置中单独覆写）</label>
                  <Select
                    value={draft.settings.humanize?.mode || 'off'}
                    onChange={(e) => {
                      const mode = e.target.value;
                      setDraft((d) => ({
                        ...d,
                        settings: {
                          ...d.settings,
                          humanize: mode === 'custom'
                            ? {
                              jitterPx: 5,
                              timingPct: 20,
                              holdJitterPct: 20,
                              preDelayMinMs: 20,
                              preDelayMaxMs: 70,
                              curveMove: true,
                              curveDurationMs: 160,
                              hoverApproach: true,
                              hoverSteps: 2,
                              ...(d.settings.humanize || {}),
                              mode: 'custom',
                            }
                            : { ...(d.settings.humanize || {}), mode },
                        },
                      }));
                    }}
                  >
                    <option value="off">关闭（精准像素坐标与固定间隔）</option>
                    <option value="light">轻度拟人（±3px · 12% 间隔波动 · 轻贝塞尔轨迹）</option>
                    <option value="medium">标准拟人（±6px · 22% 波动 · 贝塞尔 + 后台逼近）</option>
                    <option value="heavy">强拟人（±10px · 35% 波动 · 明显反应延时）</option>
                    <option value="custom">自定义精细参数…</option>
                  </Select>
                  <div className="field-help">{HUMANIZE_PRESET_SUMMARY[draft.settings.humanize?.mode || 'off']}</div>
                </div>

                {draft.settings.humanize?.mode === 'custom' && (
                  <div className="grid-2 gap-8 mt-8">
                    <div className="field">
                      <label>落点高斯偏移最大半径 (px, 0–60)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="60"
                        value={draft.settings.humanize.jitterPx ?? 5}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, jitterPx: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="field">
                      <label>等待/重试间隔波动比例 (%, 0–80)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="80"
                        value={draft.settings.humanize.timingPct ?? 20}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, timingPct: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="field">
                      <label>按键/点击按住时长波动 (%, 0–80)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="80"
                        value={draft.settings.humanize.holdJitterPct ?? 20}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, holdJitterPct: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="field">
                      <label>前台贝塞尔移动基准耗时 (ms)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="1500"
                        value={draft.settings.humanize.curveDurationMs ?? 160}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, curveDurationMs: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="field">
                      <label>操作前反应延时最小 (ms)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="2000"
                        value={draft.settings.humanize.preDelayMinMs ?? 20}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, preDelayMinMs: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="field">
                      <label>操作前反应延时最大 (ms)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="3000"
                        value={draft.settings.humanize.preDelayMaxMs ?? 70}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, preDelayMaxMs: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="field">
                      <label>后台逼近 hover 步数 (0–6)</label>
                      <input
                        type="number"
                        className="input"
                        min="0"
                        max="6"
                        value={draft.settings.humanize.hoverSteps ?? 2}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, hoverSteps: Number(e.target.value) || 0 } },
                        }))}
                      />
                    </div>
                    <div className="settings-toggle-grid align-end">
                      <label className="settings-toggle-pill">
                        <span className="meo-switch sm">
                          <input
                            type="checkbox"
                            checked={Boolean(draft.settings.humanize.curveMove)}
                            onChange={(e) => setDraft((d) => ({
                              ...d,
                              settings: { ...d.settings, humanize: { ...d.settings.humanize, curveMove: e.target.checked } },
                            }))}
                          />
                          <span className="meo-switch-track" />
                        </span>
                        <span>启用贝塞尔轨迹</span>
                      </label>
                      <label className="settings-toggle-pill">
                        <span className="meo-switch sm">
                          <input
                            type="checkbox"
                            checked={Boolean(draft.settings.humanize.hoverApproach)}
                            onChange={(e) => setDraft((d) => ({
                              ...d,
                              settings: { ...d.settings, humanize: { ...d.settings.humanize, hoverApproach: e.target.checked } },
                            }))}
                          />
                          <span className="meo-switch-track" />
                        </span>
                        <span>启用后台逼近</span>
                      </label>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'supervisor' && (
            <div className="form-grid">
              <h3>全局 AI 监督默认策略</h3>
              <label className="settings-toggle-row">
                <span className="meo-switch sm">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.supervisor.enabled)}
                    onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, enabled: e.target.checked } }))}
                  />
                  <span className="meo-switch-track" />
                </span>
                <span className="settings-toggle-text">
                  <strong>默认启用运行监督看门狗</strong>
                  <span className="settings-toggle-desc">单个任务流可在流程配置中单独覆写是否启用</span>
                </span>
              </label>

              <div className="grid-2 gap-8">
                <div className="field">
                  <label>审查执行后端</label>
                  <Select value={draft.supervisor.backend || 'auto'} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, backend: e.target.value } }))}>
                    <option value="auto">自动（优先跟随本机 Agent 协作）</option>
                    <option value="agent">强制本机 Agent（MCP 审查回写）</option>
                    <option value="api">内置 API 模型直连</option>
                  </Select>
                </div>
                <div className="field">
                  <label>默认介入模式</label>
                  <Select value={draft.supervisor.mode} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, mode: e.target.value } }))}>
                    <option value="observe">仅观察报告 (observe)</option>
                    <option value="suggest">生成建议待确认 (suggest)</option>
                    <option value="auto">自动应用修复 (auto)</option>
                  </Select>
                </div>
                <div className="field">
                  <label>卡死超时触发 (秒, 0=关闭)</label>
                  <input type="number" className="input" min="0" value={draft.supervisor.stall_seconds} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, stall_seconds: Number(e.target.value) || 0 } }))} />
                </div>
                <div className="field">
                  <label>异常爆发次数阈值</label>
                  <input type="number" className="input" min="0" value={draft.supervisor.error_burst_count} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, error_burst_count: Number(e.target.value) || 0 } }))} />
                </div>
                <div className="field">
                  <label>定时巡检间隔 (分钟, 0=关闭)</label>
                  <input type="number" className="input" min="0" value={draft.supervisor.periodic_minutes} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, periodic_minutes: Number(e.target.value) || 0 } }))} />
                </div>
                <div className="field">
                  <label>单次运行最多审查次数</label>
                  <input type="number" className="input" min="1" value={draft.supervisor.max_reviews_per_run} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, max_reviews_per_run: Number(e.target.value) || 5 } }))} />
                </div>
                <div className="field">
                  <label>两次审查冷却 (秒)</label>
                  <input type="number" className="input" min="5" value={draft.supervisor.cooldown_seconds} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, cooldown_seconds: Number(e.target.value) || 120 } }))} />
                </div>
              </div>

              <div className="settings-toggle-grid">
                <label className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input type="checkbox" checked={draft.supervisor.on_failure !== false} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, on_failure: e.target.checked } }))} />
                    <span className="meo-switch-track" />
                  </span>
                  <span>任务失败时自动审查</span>
                </label>
                <label className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input type="checkbox" checked={draft.supervisor.pause_during_review !== false} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, pause_during_review: e.target.checked } }))} />
                    <span className="meo-switch-track" />
                  </span>
                  <span>审查期间暂停任务</span>
                </label>
                <label className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input type="checkbox" checked={Boolean(draft.supervisor.restart_after_fix)} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, restart_after_fix: e.target.checked } }))} />
                    <span className="meo-switch-track" />
                  </span>
                  <span>自动修复后重启任务流</span>
                </label>
              </div>
            </div>
          )}

          {tab === 'perf' && (
            <div className="form-grid">
              <h3>执行引擎与截图性能</h3>
              <div className="grid-2 gap-8">
                <div className="field">
                  <label>全局截图模式</label>
                  <Select value={draft.settings.capture_mode} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, capture_mode: e.target.value } }))}>
                    <option value="auto">自动 (PrintWindow → Screen)</option>
                    <option value="fast_screen">极速前台 (DXGI / Pinned DIB)</option>
                    <option value="wgc">WGC 遮挡后台高帧率 (Win10+)</option>
                    <option value="wgc_hdr">WGC 遮挡后台 (HDR)</option>
                    <option value="screencast">CDP Screencast 网页高频流</option>
                    <option value="bitblt">BitBlt（低延迟高速）</option>
                    <option value="printwindow">PrintWindow（支持遮挡）</option>
                    <option value="screen">屏幕区域截取</option>
                  </Select>
                  {health?.readiness?.adb && (
                    <div className="muted-sm mt-4">
                      最近一次设备操作 {health.readiness.adb.action} · {health.readiness.adb.effective_backend}
                      {health.readiness.adb.timing && <> · {Math.round(health.readiness.adb.timing.totalMs)} ms</>}
                      {health.readiness.adb.timing?.importMs != null && (
                        <> · 取图 {health.readiness.adb.capture_backend} · 导入 {health.readiness.adb.import_backend} {Math.round(health.readiness.adb.timing.importMs)} ms</>
                      )}
                      {health.readiness.adb.readiness?.degradations?.map(msg => <div key={msg} className="alert warn">{msg}</div>)}
                    </div>
                  )}
                  {health?.readiness?.capture && (
                    <div className="muted-sm mt-4">
                      最近一次本机采集 {health.readiness.capture.requested_backend} → {health.readiness.capture.effective_backend}
                      {health.readiness.capture.hdr_to_sdr ? '（已应用 HDR 转换）' : ''}
                      {health.readiness.capture.source_frame && (
                        <> · 第 {health.readiness.capture.source_frame.seq} 帧
                          {health.readiness.capture.source_frame.reused ? '（复用）' : health.readiness.capture.source_frame.cold_start ? '（首帧）' : ''}
                          · 采样时帧龄 {Math.round(health.readiness.capture.source_frame.age_ms)} ms</>
                      )}
                      {health.readiness.capture.fallback_reason && <div className="alert warn">{health.readiness.capture.fallback_reason}</div>}
                    </div>
                  )}
                </div>
                <div className="field">
                  <label>默认步间延时 (ms)</label>
                  <input type="number" className="input" min="0" value={draft.settings.step_delay_ms} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, step_delay_ms: Number(e.target.value) || 0 } }))} />
                </div>
                <div className="field">
                  <label>截图帧缓存 TTL (ms)</label>
                  <input type="number" className="input" min="0" value={draft.settings.data_cache_ms} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, data_cache_ms: Number(e.target.value) || 0 } }))} />
                </div>
                <div className="field">
                  <label>单节点超时 (秒)</label>
                  <input type="number" className="input" min="5" value={draft.settings.node_timeout} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, node_timeout: Number(e.target.value) || 300 } }))} />
                </div>
                <div className="field">
                  <label>视觉计算内核 (Tier 0 / Tier 1)</label>
                  <Select value={draft.settings.vision_backend || 'auto'} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, vision_backend: e.target.value } }))}>
                    <option value="auto">自动分级（有 Pro 内核优先加速，否则无缝回退内置 FFT）</option>
                    <option value="builtin">仅 Tier 0 内置零依赖内核（winhelper 2D FFT / Sobel）</option>
                    <option value="pro">强制 Tier 1 Pro 视觉内核（OpenCV + ONNX Runtime）</option>
                  </Select>
                </div>
                <div className="field">
                  <label>Tier 1 Pro 视觉内核路径（留空=自动发现）</label>
                  <input className="input mono" value={draft.settings.vision_pro_path || ''} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, vision_pro_path: e.target.value } }))} placeholder="默认 native/visionpro/meo-vision-pro.exe" />
                </div>
                <div className="field">
                  <label>OCR 识别引擎（本地 ONNX / WinRT）</label>
                  <Select value={draft.settings.ocr_backend || 'auto'} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, ocr_backend: e.target.value } }))}>
                    <option value="auto">自动（已安装 ONNX 模型则优先本地 ONNX，否则无缝回退 WinRT）</option>
                    <option value="onnx">强制本地 ONNX OCR（PP-OCRv4 / RapidOCR，支持艺术字/数字）</option>
                    <option value="winrt">仅 Windows WinRT 内置 OCR（零模型依赖）</option>
                  </Select>
                </div>
                <div className="field">
                  <label>ONNX OCR 模型目录（留空=自动探测）</label>
                  <input className="input mono" value={draft.settings.ocr_model_dir || ''} onChange={(e) => setDraft((d) => ({ ...d, settings: { ...d.settings, ocr_model_dir: e.target.value } }))} placeholder="默认 native/visionpro/models/ocr (det.onnx / rec.onnx / keys.txt)" />
                </div>
              </div>

              {ocrStatus && (
                <div className="bench-box mt-8">
                  <div className="row justify-between mb-6">
                    <strong>OCR 引擎就绪状态</strong>
                    <span className={`pill ${ocrStatus.effective_backend === 'onnx' ? 'ok' : ''}`}>
                      当前生效：{ocrStatus.engine}
                    </span>
                  </div>
                  <div className="muted-sm">
                    <div>
                      本地 ONNX OCR：
                      {ocrStatus.onnx?.ready
                        ? <span>就绪（目录 <code>{ocrStatus.onnx.modelDir}</code> · 词典 {ocrStatus.onnx.dictSize || 0} 字）</span>
                        : <span>未放模型文件（将 <code>det.onnx</code>、<code>rec.onnx</code>、<code>ppocr_keys_v1.txt</code> 放入 <code>{ocrStatus.onnx?.modelDir || 'native/visionpro/models/ocr'}</code> 即可零重启启用）</span>}
                    </div>
                    <div>Windows WinRT OCR：{ocrStatus.winrt?.ready ? '就绪（系统内置中英文回退引擎）' : '不可用'}</div>
                  </div>
                </div>
              )}

              {visionStatus && (
                <div className="bench-box mt-8">
                  <div className="row justify-between mb-6">
                    <strong>视觉引擎就绪状态</strong>
                    <span className={`pill ${visionStatus.effective_backend === 'pro' ? 'ok' : ''}`}>
                      当前生效：{visionStatus.effective_backend === 'pro' ? 'Tier 1 Pro (OpenCV + ONNX)' : 'Tier 0 内置 (FFT + Sobel)'}
                    </span>
                  </div>
                  <div className="muted-sm">
                    <div>Tier 0 内置内核：<code>winhelper.exe</code>（{visionStatus.tier0?.ok ? '就绪 · 多线程 2D FFT 掩膜 NCC + Sobel 梯度 + 自动掩膜 + HSV PCA' : '异常'}）</div>
                    <div>
                      Tier 1 加速内核：
                      {visionStatus.tier1?.available
                        ? <span><code>OpenCV {visionStatus.tier1?.info?.opencv || ''}</code> + <code>ONNX Runtime</code>（就绪 · 支持 ORB/AKAZE 旋转匹配 &amp; YOLO 目标检测）</span>
                        : <span>未安装（可选运行 <code>npm run build:visionpro</code> 安装官方加速包）</span>}
                    </div>
                  </div>
                </div>
              )}

              <div className="bench-box mt-10">
                <div className="row justify-between mb-8">
                  <strong>截图模式性能基准测试</strong>
                  <span className="muted-sm">对比 printwindow / bitblt / screen 单帧耗时</span>
                </div>
                <div className="row gap-6">
                  <WindowSelectInput
                    className="flex-1"
                    value={benchWin}
                    options={windows}
                    onChange={(e) => setBenchWin(e.target.value)}
                    placeholder="选择或输入窗口标题（留空=前台窗口）"
                  />
                  <button className="btn primary small" disabled={benching} onClick={runBench}>
                    {benching ? <Loader2 size={12} className="spin" /> : <Play size={12} />} 开始测试
                  </button>
                </div>

                {benchResult?.bench?.modes && (
                  <table className="mini-table mt-10">
                    <thead>
                      <tr>
                        <th>模式</th>
                        <th>平均耗时</th>
                        <th>最小</th>
                        <th>最大</th>
                        <th>黑屏帧</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(benchResult.bench.modes).map(([mode, m]) => (
                        <tr key={mode}>
                          <td className="mono">{mode}</td>
                          <td className="mono">{m.ok ? `${m.avg_ms} ms` : '失败'}</td>
                          <td className="mono">{m.ok ? `${m.min_ms} ms` : '-'}</td>
                          <td className="mono">{m.ok ? `${m.max_ms} ms` : '-'}</td>
                          <td>{m.blank_count ?? 0}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {tab === 'backends' && (
            <EngineBackendsTab toast={toast} />
          )}

          {tab === 'sidecars' && (
            <SidecarsTab toast={toast} />
          )}

          {tab === 'mcp' && (
            <div className="form-grid">
              <h3>独立 stdio MCP 服务接入</h3>
              <div>
                <button type="button" className="btn small" disabled={mcpPending} onClick={verifyMcp}>
                  <PlugZap size={13} />{mcpPending ? '连接验证中…' : '自检本机 MCP'}
                </button>
                <p className="muted-sm">按本机配置启动短时连接，核对实例、工具清单与认证。外部客户端中的旧配置需单独更新。</p>
                {connection && <div role="status">
                  <b>{connection.ok ? '本机连接正常' : '验证未通过'}</b> · {new Date(connection.checked_at).toLocaleString()}
                  {connection.port && <p>端口 {connection.port} · 实例 {connection.instance_id?.slice(0, 8) || '未确认'} · v{connection.version || '未知'} · {connection.tool_count ?? '未知'} 个工具</p>}
                  {connection.missing?.length > 0 && <p>缺少 {connection.missing.join('、')}</p>}
                  {connection.error && <p role="alert">{connection.error}</p>}
                </div>}
              </div>
              <p className="muted-sm">要让外部 Agent 帮你安装，复制安装请求和配置，粘贴到可信的本机 Agent 对话框。手动配置时可单独复制 JSON。内容包含本机路径，请勿公开。</p>
              {mcpJson ? <pre className="code-block">{mcpJson}</pre> : (
                <div role="alert">未能读取完整的本机 MCP 配置。请确认妙妙助手已启动，重新打开设置再试。</div>
              )}
              <div className="row gap-8">
                <button type="button" className="btn small primary" disabled={!mcpJson} onClick={() => copy(installMessage(mcpJson))}>
                  <ClipboardCopy size={12} /> 复制安装请求和配置
                </button>
                <button type="button" className="btn small" disabled={!mcpJson} onClick={() => copy(mcpJson)}>
                  <ClipboardCopy size={12} /> 复制 MCP 配置 JSON
                </button>
              </div>
            </div>
          )}

          {tab === 'about' && (
            <UpdatesAboutTab
              health={health}
              settings={draft.settings}
              onChangeSetting={(k, v) => setDraft((d) => ({ ...d, settings: { ...d.settings, [k]: v } }))}
              toast={toast}
            />
          )}
        </div>
      </div>
    </Modal>
  );
}
