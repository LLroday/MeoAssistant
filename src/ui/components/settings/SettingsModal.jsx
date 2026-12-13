import React, { useEffect, useMemo, useState } from 'react';
import {
  Settings, Cpu, ShieldAlert, Gauge, PlugZap, Plus, Trash2, Eye, EyeOff,
  Loader2, Check, ClipboardCopy, Play, Keyboard, RotateCcw, Radio, RefreshCw, Server, Bell, Download,
} from 'lucide-react';
import Modal from '../common/Modal.jsx';
import { Select, WindowSelectInput } from '../common/Select.jsx';
import SidecarsTab from './SidecarsTab.jsx';
import EngineBackendsTab from './EngineBackendsTab.jsx';
import UpdatesAboutTab from './UpdatesAboutTab.jsx';
import { api } from '../../api.js';

const DEFAULT_HOTKEYS = {
  enabled: true,
  toggle_pause: 'F9',
  stop_active: 'F10',
  stop_all: 'Ctrl+F10',
  capture_target: 'Ctrl+Alt+1',
  capture_focused: 'Ctrl+Alt+2',
  capture_focused_add: 'Ctrl+Alt+3',
  toggle_demo_record: 'F8',
};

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

function HotkeyInput({ value = '', onChange, placeholder = '点击后按键录制…' }) {
  const [recording, setRecording] = useState(false);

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
      onChange?.(combo);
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
    <div className="hotkey-recorder">
      <button
        type="button"
        className={`hotkey-capture-btn ${recording ? 'recording' : ''}`}
        onClick={() => setRecording((v) => !v)}
        title="点击后直接按下想要绑定的快捷键组合（Esc 取消，Backspace 清空）"
      >
        {recording ? '请按下快捷键组合… (Esc 取消)' : (value || placeholder)}
      </button>
      {value && !recording && (
        <button type="button" className="btn tiny ghost" onClick={() => onChange?.('')} title="清空此快捷键">
          清空
        </button>
      )}
    </div>
  );
}

const KIND_OPTIONS = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic Claude' },
  { value: 'gemini', label: 'Google Gemini' },
];
const BASE_DEFAULT = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};
const MODEL_DEFAULT = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.0-flash',
};

function newProvider() {
  return {
    id: `prov_${Math.random().toString(16).slice(2, 10)}`,
    name: '新的 AI 配置',
    kind: 'openai',
    base_url: BASE_DEFAULT.openai,
    model: MODEL_DEFAULT.openai,
    api_key: '',
    temperature: 0.2,
    max_tokens: 2048,
    _hasKey: false,
    _keyMask: '',
    _clearKey: false,
  };
}

function initDraft(config) {
  const providers = (config?.providers || []).map((p) => ({
    ...p,
    api_key: '',
    _hasKey: Boolean(p.has_key),
    _keyMask: p.api_key || '',
    _clearKey: false,
  }));
  return {
    providers,
    active_provider: config?.active_provider || providers[0]?.id || '',
    assistant: {
      provider_id: config?.assistant?.provider_id || '',
      temperature: config?.assistant?.temperature ?? 0.2,
      max_tool_rounds: config?.assistant?.max_tool_rounds ?? 30,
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

export default function SettingsModal({ config, health, windows = [], onClose, onSave, toast }) {
  const [tab, setTab] = useState('agent');
  const [draft, setDraft] = useState(() => initDraft(config));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState('');
  const [testResults, setTestResults] = useState({});
  const [showKeys, setShowKeys] = useState({});
  const [benchWin, setBenchWin] = useState('');
  const [benching, setBenching] = useState(false);
  const [benchResult, setBenchResult] = useState(null);
  const [detectedAgents, setDetectedAgents] = useState([]);
  const [discoveringAgents, setDiscoveringAgents] = useState(false);
  const [visionStatus, setVisionStatus] = useState(null);
  const [ocrStatus, setOcrStatus] = useState(null);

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

  const updateProvider = (idx, patch) => setDraft((d) => ({
    ...d,
    providers: d.providers.map((p, i) => (i === idx ? { ...p, ...patch } : p)),
  }));

  const removeProvider = (idx) => setDraft((d) => {
    const providers = d.providers.filter((_, i) => i !== idx);
    return {
      ...d,
      providers,
      active_provider: providers.some((p) => p.id === d.active_provider) ? d.active_provider : (providers[0]?.id || ''),
    };
  });

  const addProvider = () => setDraft((d) => {
    const p = newProvider();
    return { ...d, providers: [...d.providers, p], active_provider: d.active_provider || p.id };
  });

  const providerPayload = (p) => ({
    id: p.id, name: p.name, kind: p.kind, base_url: p.base_url, model: p.model,
    temperature: p.temperature, max_tokens: p.max_tokens,
    api_key: p._clearKey ? '' : (p.api_key?.trim() ? p.api_key : (p._hasKey ? '__KEEP__' : '')),
    _clear_key: Boolean(p._clearKey),
  });

  const test = async (p) => {
    setTesting(p.id);
    try {
      const res = await api.testAI({ provider: providerPayload(p) });
      setTestResults((prev) => ({ ...prev, [p.id]: res }));
    } catch (e) {
      setTestResults((prev) => ({ ...prev, [p.id]: { ok: false, error: e.message } }));
    } finally {
      setTesting('');
    }
  };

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

  const save = async () => {
    setSaving(true);
    try {
      await onSave({
        providers: draft.providers.map(providerPayload),
        active_provider: draft.active_provider,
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

  const projectRoot = health?.project_root || '';
  const apiPort = health?.port || 8737;
  const mcpServerEntry = health?.mcp_config;
  const mcpJson = useMemo(() => {
    const entry = mcpServerEntry
      ? {
          command: mcpServerEntry.command,
          args: mcpServerEntry.args,
          ...(mcpServerEntry.env && Object.keys(mcpServerEntry.env).length ? { env: mcpServerEntry.env } : {}),
        }
      : {
          command: 'node',
          args: [
            projectRoot ? `${projectRoot}\\bin\\mcp-server.js` : 'bin/mcp-server.js',
            '--api',
            `http://127.0.0.1:${apiPort}`,
          ],
        };
    return JSON.stringify({
      mcpServers: {
        'meo-assistant': entry,
      },
    }, null, 2);
  }, [mcpServerEntry, projectRoot, apiPort]);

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
          <button className={tab === 'controls' ? 'active' : ''} onClick={() => setTab('controls')}><Keyboard size={14} /> 快捷键与拟人</button>
          <button className={tab === 'supervisor' ? 'active' : ''} onClick={() => setTab('supervisor')}><ShieldAlert size={14} /> AI 监督默认</button>
          <button className={tab === 'perf' ? 'active' : ''} onClick={() => setTab('perf')}><Gauge size={14} /> 性能与基准</button>
          <button className={tab === 'backends' ? 'active' : ''} onClick={() => setTab('backends')}><Bell size={14} /> 通知与后端</button>
          <button className={tab === 'sidecars' ? 'active' : ''} onClick={() => setTab('sidecars')}><Server size={14} /> 本地服务</button>
          <button className={tab === 'mcp' ? 'active' : ''} onClick={() => setTab('mcp')}><PlugZap size={14} /> MCP 配置接入</button>
          <button className={tab === 'ai' ? 'active' : ''} onClick={() => setTab('ai')}><Cpu size={14} /> 内置 API（可选）</button>
          <button className={tab === 'about' ? 'active' : ''} onClick={() => setTab('about')}><Download size={14} /> 更新与关于</button>
        </div>

        <div className="settings-content">
          {tab === 'agent' && (
            <div className="form-grid">
              <h3>本机 Agent 协作模式（推荐 · 免 API Key 配置）</h3>
              <p className="muted-sm">
                将「素材快速收集包」「创建/优化任务流」「AI 运行审查」直接打包推送至本机运行的 Antigravity / Codex / DeepSeek Harness / Cindy / Claude / Cursor 等桌面或 CLI Agent，由其通过 MCP 读写任务流、审查现场并回写结果。
              </p>

              <div className="grid-2 gap-8">
                <div className="field">
                  <label>默认 AI 协作引擎</label>
                  <Select
                    value={draft.agent_bridge.mode}
                    onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, mode: e.target.value } }))}
                  >
                    <option value="local_agent">本机 Agent 协作（MCP + 一键推送，推荐）</option>
                    <option value="builtin_api">内置 API 直连（旧版兼容）</option>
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

              <div className="row gap-12">
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.agent_bridge.auto_submit_window)}
                    onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, auto_submit_window: e.target.checked } }))}
                  />
                  <span>窗口直推粘贴后自动按 Enter 提交</span>
                </label>
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={draft.agent_bridge.notify_on_review !== false}
                    onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, notify_on_review: e.target.checked } }))}
                  />
                  <span>运行审查触发时蜂鸣提醒</span>
                </label>
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.agent_bridge.auto_dispatch_review)}
                    onChange={(e) => setDraft((d) => ({ ...d, agent_bridge: { ...d.agent_bridge, auto_dispatch_review: e.target.checked } }))}
                  />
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
                      <label>显示名称（如 Cindy / DeepSeek Harness）</label>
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
                      <input className="input" value={ca.window_match || ''} placeholder="例如：Antigravity / Cindy / DeepSeek" onChange={(e) => updateCustomAgent(idx, { window_match: e.target.value })} />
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
            <div className="form-grid">
              <div className="row justify-between">
                <h3>模型服务商 ({draft.providers.length})</h3>
                <button className="btn small primary" onClick={addProvider}><Plus size={12} /> 添加服务商</button>
              </div>
              {draft.providers.map((p, idx) => (
                <div key={p.id} className="provider-card">
                  <div className="row justify-between mb-8">
                    <label className="switch-inline">
                      <input type="radio" name="active_prov" checked={draft.active_provider === p.id} onChange={() => setDraft((d) => ({ ...d, active_provider: p.id }))} />
                      <strong>{p.name}</strong>
                    </label>
                    <div className="row gap-6">
                      <button className="btn tiny" disabled={testing === p.id} onClick={() => test(p)}>
                        {testing === p.id ? <Loader2 size={11} className="spin" /> : '测试连接'}
                      </button>
                      <button className="icon-btn micro danger" onClick={() => removeProvider(idx)}><Trash2 size={12} /></button>
                    </div>
                  </div>
                  <div className="grid-2 gap-8">
                    <div className="field">
                      <label>配置名称</label>
                      <input className="input" value={p.name} onChange={(e) => updateProvider(idx, { name: e.target.value })} />
                    </div>
                    <div className="field">
                      <label>协议类型</label>
                      <Select value={p.kind} onChange={(e) => {
                        const kind = e.target.value;
                        updateProvider(idx, { kind, base_url: BASE_DEFAULT[kind], model: MODEL_DEFAULT[kind] });
                      }}>
                        {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </Select>
                    </div>
                    <div className="field">
                      <label>API Base URL</label>
                      <input className="input mono" value={p.base_url} onChange={(e) => updateProvider(idx, { base_url: e.target.value })} />
                    </div>
                    <div className="field">
                      <label>模型名</label>
                      <input className="input mono" value={p.model} onChange={(e) => updateProvider(idx, { model: e.target.value })} />
                    </div>
                  </div>
                  <div className="field mt-8">
                    <label>API Key {p._hasKey && !p._clearKey ? `(已保存: ${p._keyMask})` : ''}</label>
                    <div className="row gap-4">
                      <input
                        className="input mono flex-1"
                        type={showKeys[p.id] ? 'text' : 'password'}
                        value={p.api_key}
                        placeholder={p._hasKey ? '留空保持已保存的 Key 不变' : '输入 API Key'}
                        onChange={(e) => updateProvider(idx, { api_key: e.target.value, _clearKey: false })}
                      />
                      <button type="button" className="icon-btn tiny" onClick={() => setShowKeys((s) => ({ ...s, [p.id]: !s[p.id] }))}>
                        {showKeys[p.id] ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                    </div>
                  </div>
                  {testResults[p.id] && (
                    <div className={`alert mt-8 ${testResults[p.id].ok ? 'success' : 'error'}`}>
                      {testResults[p.id].ok ? `✓ 连接成功（${testResults[p.id].latency_ms || 0}ms）` : `✕ ${testResults[p.id].error}`}
                    </div>
                  )}
                </div>
              ))}

              <div className="grid-2 gap-8 mt-8">
                <div className="field">
                  <label>AI 助手最大工具轮次 (1–60)</label>
                  <input
                    type="number"
                    className="input"
                    min="1"
                    max="60"
                    value={draft.assistant.max_tool_rounds}
                    onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, max_tool_rounds: Number(e.target.value) || 30 } }))}
                  />
                </div>
                <div className="field">
                  <label>AI 助手温度</label>
                  <input
                    type="number"
                    className="input"
                    step="0.1"
                    min="0"
                    max="2"
                    value={draft.assistant.temperature}
                    onChange={(e) => setDraft((d) => ({ ...d, assistant: { ...d.assistant, temperature: Number(e.target.value) } }))}
                  />
                </div>
              </div>
            </div>
          )}

          {tab === 'controls' && (
            <div className="form-grid">
              <h3>系统托盘与开机自启（桌面常驻）</h3>
              <div className="row gap-12" style={{ flexWrap: 'wrap' }}>
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={draft.settings.close_to_tray !== false}
                    onChange={(e) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, close_to_tray: e.target.checked },
                    }))}
                  />
                  <span>点击关闭按钮时最小化到系统托盘（定时任务与子会话持续运行）</span>
                </label>
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.settings.auto_start)}
                    onChange={(e) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, auto_start: e.target.checked },
                    }))}
                  />
                  <span>开机自动启动妙妙助手</span>
                </label>
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={draft.settings.start_minimized !== false}
                    disabled={!draft.settings.auto_start}
                    onChange={(e) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, start_minimized: e.target.checked },
                    }))}
                  />
                  <span>开机自启时静默驻留托盘（不弹出主窗口）</span>
                </label>
              </div>

              <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '8px 0' }} />

              <div className="row justify-between">
                <h3>全局紧急控制快捷键</h3>
                <button
                  type="button"
                  className="btn tiny ghost"
                  onClick={() => setDraft((d) => ({
                    ...d,
                    settings: { ...d.settings, hotkeys: { ...DEFAULT_HOTKEYS } },
                  }))}
                >
                  <RotateCcw size={11} /> 恢复默认
                </button>
              </div>
              <label className="switch-inline">
                <input
                  type="checkbox"
                  checked={draft.settings.hotkeys?.enabled !== false}
                  onChange={(e) => setDraft((d) => ({
                    ...d,
                    settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, enabled: e.target.checked } },
                  }))}
                />
                <span>启用 OS 级全局热键（即使游戏窗口在前台或键鼠被高频占用，按键也能立即生效并中止当前输入轨迹）</span>
              </label>

              <div className="grid-2 gap-8">
                <div className="field">
                  <label>暂停 / 继续当前任务</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.toggle_pause || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, toggle_pause: v } },
                    }))}
                  />
                </div>
                <div className="field">
                  <label>停止当前活动任务</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.stop_active || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, stop_active: v } },
                    }))}
                  />
                </div>
                <div className="field">
                  <label>紧急停止全部并行任务</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.stop_all || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, stop_all: v } },
                    }))}
                  />
                </div>
              </div>

              <h3 className="mt-8">素材快速收集全局快捷键（任意游戏窗口内直接生效）</h3>
              <div className="grid-2 gap-8">
                <div className="field">
                  <label>截取收集台当前目标画面 → 载入画布</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.capture_target || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, capture_target: v } },
                    }))}
                  />
                </div>
                <div className="field">
                  <label>截取当前焦点窗口画面 → 载入画布</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.capture_focused || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, capture_focused: v } },
                    }))}
                  />
                </div>
                <div className="field">
                  <label>截取当前焦点窗口 → 直接加入素材袋</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.capture_focused_add || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, capture_focused_add: v } },
                    }))}
                  />
                </div>
                <div className="field">
                  <label>开始 / 停止多模态示教录制（画面 + 游戏音频 + 键鼠）</label>
                  <HotkeyInput
                    value={draft.settings.hotkeys?.toggle_demo_record || ''}
                    onChange={(v) => setDraft((d) => ({
                      ...d,
                      settings: { ...d.settings, hotkeys: { ...d.settings.hotkeys, toggle_demo_record: v } },
                    }))}
                  />
                </div>
              </div>

              <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '8px 0' }} />

              <h3>全局拟人化输入防检测</h3>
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
                <div className="grid-2 gap-8">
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
                  <div className="row gap-12 align-end" style={{ paddingBottom: 6 }}>
                    <label className="switch-inline">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.settings.humanize.curveMove)}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, curveMove: e.target.checked } },
                        }))}
                      />
                      <span>启用贝塞尔轨迹</span>
                    </label>
                    <label className="switch-inline">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.settings.humanize.hoverApproach)}
                        onChange={(e) => setDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, humanize: { ...d.settings.humanize, hoverApproach: e.target.checked } },
                        }))}
                      />
                      <span>启用后台逼近</span>
                    </label>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'supervisor' && (
            <div className="form-grid">
              <h3>全局 AI 监督默认策略</h3>
              <label className="switch-inline">
                <input
                  type="checkbox"
                  checked={Boolean(draft.supervisor.enabled)}
                  onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, enabled: e.target.checked } }))}
                />
                <span>默认启用运行监督看门狗（单个任务流可在流程配置中单独覆写）</span>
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

              <div className="row gap-12">
                <label className="switch-inline">
                  <input type="checkbox" checked={draft.supervisor.on_failure !== false} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, on_failure: e.target.checked } }))} />
                  <span>任务失败时自动审查</span>
                </label>
                <label className="switch-inline">
                  <input type="checkbox" checked={draft.supervisor.pause_during_review !== false} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, pause_during_review: e.target.checked } }))} />
                  <span>审查期间暂停任务</span>
                </label>
                <label className="switch-inline">
                  <input type="checkbox" checked={Boolean(draft.supervisor.restart_after_fix)} onChange={(e) => setDraft((d) => ({ ...d, supervisor: { ...d.supervisor, restart_after_fix: e.target.checked } }))} />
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
                    <option value="bitblt">BitBlt（低延迟高速）</option>
                    <option value="printwindow">PrintWindow（支持遮挡）</option>
                    <option value="screen">屏幕区域截取</option>
                  </Select>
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
              <p className="muted-sm">将以下配置粘贴到 Claude Desktop / Cursor / Antigravity 等 MCP 客户端，即可直接调用妙妙助手全部工具（含 build_flow / apply_ops / AI 监督）。</p>
              <pre className="code-block">{mcpJson}</pre>
              <div>
                <button className="btn small" onClick={() => copy(mcpJson)}>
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
