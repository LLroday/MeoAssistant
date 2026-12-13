import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Sparkles, X, Send, Camera, Loader2, Check, AlertTriangle, Settings2,
  Trash2, Square, Wand2, RefreshCw, Copy, Layers, Terminal, Radio, Clock,
} from 'lucide-react';
import { api, streamAssistant } from '../../api.js';
import { formatAgo, uid } from '../../helpers.js';
import { Select } from '../common/Select.jsx';

const QUICK = [
  '结合附带素材与游戏画面，为当前项目创建一个支持策略配置项的自动刷本主流程',
  '帮我搭建一个 30Hz 高速战斗反应器节点：优先闪避、技能冷却就放、血量低吃药',
  '审查当前任务流，指出可能卡死或吞点击的地方并用 apply_ops 优化',
  '把当前流程里的固定次数改造成主流程配置项（options），校准坐标移到 params',
];

const STATUS_LABEL = {
  pending: '等待 Agent',
  dispatched: '已推送',
  in_progress: '处理中',
  completed: '已完成',
  cancelled: '已取消',
  error: '异常',
};

function toolArgs(args) {
  try {
    const s = JSON.stringify(args || {});
    return s.length > 72 ? `${s.slice(0, 72)}…` : s;
  } catch {
    return '';
  }
}

export default function AIChatDrawer({
  open,
  initialWizard = false,
  onClose,
  flow,
  projects,
  selectedProjectId,
  config,
  collectionsVersion = 0,
  agentTasksVersion = 0,
  onFlowUpdated,
  onLibraryRefresh,
  onOpenCollector,
  ensureSaved,
  aiStatus,
  onOpenSettings,
  toast,
}) {
  const defaultIsApi = config?.agent_bridge?.mode === 'builtin_api';
  const [drawerTab, setDrawerTab] = useState(defaultIsApi ? 'api' : 'bridge'); // 'bridge' | 'queue' | 'api'
  const [taskMode, setTaskMode] = useState(initialWizard || !flow ? 'create' : 'edit'); // 'create' | 'edit'

  // Local Agent Bridge state
  const [agents, setAgents] = useState([]);
  const [agentWindows, setAgentWindows] = useState([]);
  const [discovering, setDiscovering] = useState(false);
  const [delivery, setDelivery] = useState(config?.agent_bridge?.default_delivery || 'window_paste');
  const [selectedAgentId, setSelectedAgentId] = useState(config?.agent_bridge?.target_agent_id || '');
  const [autoSubmit, setAutoSubmit] = useState(Boolean(config?.agent_bridge?.auto_submit_window));

  // Push form state
  const [wizProj, setWizProj] = useState(selectedProjectId || 'global');
  const [wizFolder, setWizFolder] = useState('');
  const [wizKind, setWizKind] = useState('main');
  const [goal, setGoal] = useState('');
  const [attachShot, setAttachShot] = useState(false);
  const [collections, setCollections] = useState([]);
  const [attachColId, setAttachColId] = useState('');
  const [pushing, setPushing] = useState(false);

  // Handoff queue state
  const [handoffs, setHandoffs] = useState([]);
  const [loadingQueue, setLoadingQueue] = useState(false);

  // Legacy built-in API chat state
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const abortRef = useRef(null);
  const bottomRef = useRef(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  useEffect(() => {
    setWizProj(selectedProjectId || 'global');
  }, [selectedProjectId]);

  useEffect(() => {
    if (config?.agent_bridge) {
      setDelivery(config.agent_bridge.default_delivery || 'window_paste');
      if (config.agent_bridge.target_agent_id) setSelectedAgentId(config.agent_bridge.target_agent_id);
      setAutoSubmit(Boolean(config.agent_bridge.auto_submit_window));
    }
  }, [config?.agent_bridge]);

  useEffect(() => {
    if (open) {
      if (initialWizard) {
        setTaskMode('create');
        if (drawerTab === 'queue') setDrawerTab('bridge');
      } else if (flow) {
        setTaskMode('edit');
      }
      void refreshAgents(false);
      void loadHandoffs();
      void loadCollections();
    }
  }, [open, initialWizard]);

  useEffect(() => {
    if (open) void loadCollections();
  }, [collectionsVersion, open]);

  useEffect(() => {
    if (open) void loadHandoffs();
  }, [agentTasksVersion, open]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, sending]);

  const refreshAgents = useCallback(async (force = false) => {
    setDiscovering(true);
    try {
      const res = await api.discoverAgents(force);
      const list = res.agents || [];
      setAgents(list);
      setAgentWindows(res.windows || []);
      setSelectedAgentId((cur) => {
        if (cur && (list.some((a) => a.id === cur) || cur.startsWith('raw_hwnd_'))) return cur;
        const firstWin = list.find((a) => a.kind === 'window' && a.running);
        return firstWin?.id || list[0]?.id || '';
      });
    } catch { /* ignore */ }
    finally { setDiscovering(false); }
  }, []);

  const loadCollections = useCallback(async () => {
    try {
      const res = await api.collections();
      setCollections(res.collections || []);
    } catch { /* ignore */ }
  }, []);

  const loadHandoffs = useCallback(async () => {
    setLoadingQueue(true);
    try {
      const res = await api.agentHandoffs({ limit: 30 });
      setHandoffs(res.tasks || []);
    } catch { /* ignore */ }
    finally { setLoadingQueue(false); }
  }, []);

  const agentSelectOptions = useMemo(() => {
    const opts = [];
    for (const a of agents) {
      const tag = a.kind === 'cli' ? 'CLI' : (a.kind === 'webhook' ? 'Webhook' : (a.running ? '运行中' : '未启动'));
      opts.push({
        value: a.id,
        label: `[${tag}] ${a.name}${a.window_title && a.window_title !== a.name ? ` — ${a.window_title.slice(0, 32)}` : ''}`,
      });
    }
    for (const w of agentWindows) {
      if (agents.some((a) => a.kind === 'window' && Number(a.hwnd) === Number(w.hwnd))) continue;
      opts.push({
        value: `raw_hwnd_${w.hwnd}`,
        label: `[窗口] ${w.title.slice(0, 42)}`,
      });
    }
    return opts;
  }, [agents, agentWindows]);

  const resolveTargetPayload = () => {
    let hwnd = 0;
    let agentId = selectedAgentId;
    if (selectedAgentId.startsWith('raw_hwnd_')) {
      hwnd = Number(selectedAgentId.slice('raw_hwnd_'.length)) || 0;
      agentId = '';
    }
    return { delivery, agent_id: agentId, hwnd, auto_submit: autoSubmit };
  };

  const pushToLocalAgent = async (overrideGoal = null) => {
    const text = (overrideGoal ?? goal).trim();
    if (!text && !attachColId) {
      toast?.('请填写任务目标或选择要附带的素材收集袋', 'warn');
      return;
    }
    setPushing(true);
    try {
      if (flow) await ensureSaved?.();
      const isCreate = taskMode === 'create' || !flow;
      const res = await api.createAgentHandoff({
        kind: isCreate ? 'create_flow' : 'edit_flow',
        project: isCreate ? (wizProj || selectedProjectId || 'global') : (flow.project || selectedProjectId || 'global'),
        folder: isCreate ? wizFolder.trim() : (flow.folder || ''),
        flow_kind: isCreate ? wizKind : (flow.kind || 'main'),
        flow_id: isCreate ? '' : flow.id,
        collection_id: attachColId || '',
        attach_screenshot: attachShot,
        goal: text,
        ...resolveTargetPayload(),
      });
      toast?.(res.message || '已推送到本机 Agent', 'success');
      if (overrideGoal === null) setGoal('');
      await loadHandoffs();
      setDrawerTab('queue');
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setPushing(false);
    }
  };

  const redispatchTask = async (task) => {
    try {
      const res = await api.dispatchAgentHandoff(task.id, resolveTargetPayload());
      toast?.(res.message || '已重新推送到本机 Agent', 'success');
      await loadHandoffs();
    } catch (e) {
      toast?.(e.message, 'error');
    }
  };

  const copyPrompt = async (txt) => {
    try {
      await navigator.clipboard.writeText(txt || '');
      toast?.('已复制协作指令到剪贴板', 'success');
    } catch { toast?.('复制失败', 'warn'); }
  };

  const deleteHandoff = async (id) => {
    try {
      await api.deleteAgentHandoff(id);
      await loadHandoffs();
    } catch (e) { toast?.(e.message, 'error'); }
  };

  // Legacy Built-in API Chat
  const updateAssistant = (id, updater) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? updater(m) : m)));
  };

  const sendApiChat = async (textOverride) => {
    const content = (textOverride ?? input).trim();
    if (!content || sending) return;
    if (!aiStatus?.api_configured) {
      toast?.('内置 API 模式尚未配置模型，请切换回「本机 Agent 协作」或在设置中添加 API Key', 'warn');
      onOpenSettings?.();
      return;
    }
    setInput('');
    const userMsg = { id: uid('m'), role: 'user', content };
    const assistantId = uid('m');
    const placeholder = { id: assistantId, role: 'assistant', content: '', tools: [], pending: true };
    const history = [...messagesRef.current.filter((m) => m.content && !m.error).slice(-18), { role: 'user', content }];
    setMessages((prev) => [...prev, userMsg, placeholder]);
    setSending(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (flow) await ensureSaved?.();
      await streamAssistant({
        messages: history.map((m) => ({ role: m.role, content: m.content })),
        flow_id: flow?.id || null,
        project_id: selectedProjectId || 'global',
        attach_screenshot: attachShot,
      }, (ev) => {
        if (ev.type === 'step' && ev.content) {
          updateAssistant(assistantId, (m) => ({
            ...m,
            content: m.content ? `${m.content}\n${ev.content.trim()}` : ev.content.trim(),
          }));
        } else if (ev.type === 'tool_start') {
          updateAssistant(assistantId, (m) => ({
            ...m,
            tools: [...(m.tools || []), { id: uid('t'), name: ev.name, args: ev.args, status: 'running' }],
          }));
        } else if (ev.type === 'tool_result') {
          updateAssistant(assistantId, (m) => {
            const tools = [...(m.tools || [])];
            for (let i = tools.length - 1; i >= 0; i -= 1) {
              if (tools[i].name === ev.name && tools[i].status === 'running') {
                tools[i] = { ...tools[i], status: ev.ok ? 'ok' : 'fail', error: ev.error };
                break;
              }
            }
            return { ...m, tools };
          });
        } else if (ev.type === 'flow_updated' && ev.flow_id) {
          onFlowUpdated?.(ev.flow_id);
          onLibraryRefresh?.();
        } else if (ev.type === 'message') {
          updateAssistant(assistantId, (m) => ({
            ...m,
            content: m.content ? `${m.content}\n\n${ev.content}` : ev.content,
            pending: false,
          }));
        } else if (ev.type === 'error') {
          updateAssistant(assistantId, (m) => ({ ...m, error: ev.message, pending: false }));
        } else if (ev.type === 'done') {
          updateAssistant(assistantId, (m) => ({ ...m, pending: false }));
        }
      }, controller.signal);
      updateAssistant(assistantId, (m) => ({
        ...m,
        pending: false,
        content: m.content || m.error ? m.content : '已完成。',
      }));
    } catch (e) {
      if (e.name !== 'AbortError') {
        updateAssistant(assistantId, (m) => ({ ...m, pending: false, error: e.message }));
      }
    } finally {
      setSending(false);
      abortRef.current = null;
    }
  };

  const runningCount = agents.filter((a) => a.running).length;
  const pendingCount = handoffs.filter((h) => ['pending', 'dispatched', 'in_progress'].includes(h.status)).length;

  return (
    <aside className={`ai-drawer ${open ? 'open' : ''}`}>
      <div className="ai-head">
        <div className="ai-avatar"><Sparkles size={14} /></div>
        <div className="flex-1 min-w-0">
          <div className="ai-title">本机 Agent 协作台</div>
          <div className="ai-sub">免 API 配置 · 推送至本机 Agent 通过 MCP 完成建图与审查</div>
        </div>
        <button className="icon-btn tiny" onClick={() => refreshAgents(true)} title="重新探测本机运行中的 Agent">
          <RefreshCw size={13} className={discovering ? 'spin' : ''} />
        </button>
        <button className="icon-btn tiny" onClick={onOpenSettings} title="Agent 桥接与 MCP 设置">
          <Settings2 size={13} />
        </button>
        <button className="icon-btn tiny" onClick={onClose} title="关闭"><X size={15} /></button>
      </div>

      <div className="bridge-tabs">
        <button className={drawerTab === 'bridge' ? 'active' : ''} onClick={() => setDrawerTab('bridge')}>
          <Wand2 size={12} /> 推送任务
        </button>
        <button className={drawerTab === 'queue' ? 'active' : ''} onClick={() => setDrawerTab('queue')}>
          <Clock size={12} /> 协作队列 {pendingCount > 0 ? `(${pendingCount})` : ''}
        </button>
        <button className={drawerTab === 'api' ? 'active' : ''} onClick={() => setDrawerTab('api')}>
          <Terminal size={12} /> 内置 API
        </button>
      </div>

      {drawerTab !== 'api' && (
        <div className="bridge-target-bar">
          <div className="row justify-between mb-6">
            <span className="muted-sm">
              <Radio size={11} className={runningCount > 0 ? 'text-success' : ''} />
              已探测 {runningCount} 个可用本机 Agent
            </span>
            <Select style={{ width: 124 }} value={delivery} onChange={(e) => setDelivery(e.target.value)}>
              <option value="window_paste">窗口直推粘贴</option>
              <option value="cli_exec">CLI 后台直推</option>
              <option value="clipboard_mcp">复制 + MCP</option>
              <option value="mcp_queue">仅 MCP 队列</option>
            </Select>
          </div>
          <Select value={selectedAgentId} onChange={(e) => setSelectedAgentId(e.target.value)}>
            {agentSelectOptions.length === 0 && <option value="">未检测到窗口（将自动复制到剪贴板 + MCP）</option>}
            {agentSelectOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
          {delivery === 'window_paste' && (
            <label className="switch-inline mt-6">
              <input type="checkbox" checked={autoSubmit} onChange={(e) => setAutoSubmit(e.target.checked)} />
              <span>聚焦粘贴后自动按 Enter 发送</span>
            </label>
          )}
        </div>
      )}

      {drawerTab === 'bridge' && (
        <div className="ai-messages">
          <div className="wizard-box" style={{ margin: 0 }}>
            <div className="row gap-6">
              <button
                type="button"
                className={`btn small flex-1 ${taskMode === 'create' ? 'primary' : ''}`}
                onClick={() => setTaskMode('create')}
              >
                <Wand2 size={12} /> 创建新任务流
              </button>
              <button
                type="button"
                className={`btn small flex-1 ${taskMode === 'edit' ? 'primary' : ''}`}
                disabled={!flow}
                onClick={() => setTaskMode('edit')}
              >
                <Sparkles size={12} /> 改造当前流程
              </button>
            </div>

            {taskMode === 'create' ? (
              <>
                <div className="row gap-6">
                  <Select
                    className="flex-1"
                    value={wizProj}
                    onChange={(e) => setWizProj(e.target.value)}
                    options={projects.map((p) => ({ value: p.id, label: p.name, color: p.color || '#7c5cff', icon: p.icon || 'gamepad-2' }))}
                  />
                  <Select style={{ width: 96 }} value={wizKind} onChange={(e) => setWizKind(e.target.value)}>
                    <option value="main">主任务流</option>
                    <option value="sub">子流程</option>
                    <option value="tool">工具</option>
                  </Select>
                </div>
                <input
                  className="input"
                  value={wizFolder}
                  onChange={(e) => setWizFolder(e.target.value)}
                  placeholder="文件夹路径（可选，如 战斗 / 日常）"
                />
              </>
            ) : (
              <div className="alert info">
                当前目标任务流：<strong>{flow?.name}</strong>（{flow?.nodes?.length || 0} 个节点）
              </div>
            )}

            <div className="field">
              <label className="row justify-between">
                <span>附带素材收集袋（强烈推荐，大幅降低 Agent 理解成本）</span>
                <button type="button" className="link-btn" onClick={() => onOpenCollector?.(attachColId)}>
                  <Layers size={11} /> 去收集素材
                </button>
              </label>
              <Select value={attachColId} onChange={(e) => setAttachColId(e.target.value)}>
                <option value="">不附带素材集</option>
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}（{c.item_count} 张素材）</option>
                ))}
              </Select>
            </div>

            <textarea
              className="textarea"
              rows={4}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={taskMode === 'create'
                ? '描述游戏自动化目标、策略配置项、卡死自愈需求…'
                : `描述希望本机 Agent 如何改造/优化「${flow?.name || ''}」…`}
            />

            <div className="row justify-between">
              <label className="switch-inline">
                <input type="checkbox" checked={attachShot} onChange={(e) => setAttachShot(e.target.checked)} />
                <Camera size={12} /> 附实时窗口截图
              </label>
              <button className="btn small accent" disabled={pushing || (!goal.trim() && !attachColId)} onClick={() => pushToLocalAgent()}>
                {pushing ? <Loader2 size={12} className="spin" /> : <Send size={12} />} 推送给本机 Agent
              </button>
            </div>
          </div>

          <div className="ai-quick mt-8">
            <div className="muted-sm mb-6">快捷需求模板（点击填入）：</div>
            {QUICK.map((q) => (
              <button key={q} onClick={() => setGoal(q)}>{q}</button>
            ))}
          </div>
        </div>
      )}

      {drawerTab === 'queue' && (
        <div className="ai-messages">
          <div className="row justify-between mb-6">
            <span className="muted-sm">本机 Agent 可通过 MCP 自动读取并回写状态</span>
            <button className="btn tiny ghost" disabled={loadingQueue} onClick={loadHandoffs}>
              <RefreshCw size={11} className={loadingQueue ? 'spin' : ''} /> 刷新
            </button>
          </div>
          {handoffs.length === 0 ? (
            <div className="ai-empty">暂无协作任务。可在「推送任务」或「素材快速收集台」打包推送。</div>
          ) : (
            handoffs.map((t) => (
              <div key={t.id} className="handoff-card">
                <div className="row justify-between gap-6">
                  <strong className="text-sm" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</strong>
                  <span className={`tag ${t.status === 'completed' ? 'ok' : (t.status === 'error' ? 'danger' : 'warn')}`}>
                    {STATUS_LABEL[t.status] || t.status}
                  </span>
                </div>
                <div className="muted-sm mt-4">
                  <code>{t.id}</code> · {t.image_count || 0} 图 · {formatAgo(t.created_at)}
                </div>
                {t.dispatch_message && <div className="handoff-msg">{t.dispatch_message}</div>}
                {t.result_summary && <div className="handoff-summary">✓ {t.result_summary}</div>}
                {t.cli_output && <pre className="handoff-cli">{t.cli_output.slice(-600)}</pre>}
                <div className="row gap-4 mt-6">
                  <button className="btn tiny primary" onClick={() => redispatchTask(t)}>
                    <Send size={10} /> 推送
                  </button>
                  <button className="btn tiny" onClick={() => copyPrompt(t.prompt)}>
                    <Copy size={10} /> 复制指令
                  </button>
                  <button className="icon-btn micro danger" style={{ marginLeft: 'auto' }} onClick={() => deleteHandoff(t.id)} title="删除记录">
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {drawerTab === 'api' && (
        <>
          {!aiStatus?.api_configured && (
            <div className="alert warn mx-12 mt-8">
              旧版内置 API 模式需配置 API Key；推荐直接使用「推送任务」标签通过本机 Agent + MCP 协作。
              <button className="btn tiny ml-6" onClick={onOpenSettings}><Settings2 size={11} /> 设置</button>
            </div>
          )}
          <div className="ai-messages">
            {messages.length === 0 && (
              <div className="ai-empty">
                内置 API 直连模式（兼容旧配置）。如已运行 Antigravity / Codex / Cindy / DeepSeek Harness 等本机 Agent，建议切回「推送任务」。
              </div>
            )}
            {messages.map((m) => (
              <div key={m.id} className={`msg ${m.role}`}>
                {m.role === 'assistant' && m.tools?.length > 0 && (
                  <div className="tool-trace">
                    {m.tools.map((t) => (
                      <div key={t.id} className={`tool-chip ${t.status}`} title={t.error || toolArgs(t.args)}>
                        {t.status === 'running' ? <Loader2 size={11} className="spin" /> : t.status === 'ok' ? <Check size={11} /> : <AlertTriangle size={11} />}
                        <span className="tool-name">{t.name}</span>
                        <span className="tool-args">{toolArgs(t.args)}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="bubble">
                  {m.content}
                  {m.pending && <span className="typing"><i /><i /><i /></span>}
                  {!m.content && m.error && <span className="text-danger">✕ {m.error}</span>}
                </div>
                {m.error && m.content && <div className="msg-meta text-danger">✕ {m.error}</div>}
              </div>
            ))}
            <div ref={bottomRef} />
          </div>

          <div className="ai-input">
            <textarea
              value={input}
              placeholder={flow ? `内置 API：对「${flow.name}」提问或修改…` : '输入指令…'}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void sendApiChat();
                }
              }}
            />
            <div className="ai-input-bar">
              <button className="icon-btn tiny" onClick={() => !sending && setMessages([])} title="清空对话">
                <Trash2 size={12} />
              </button>
              {sending ? (
                <button className="btn small danger" onClick={() => abortRef.current?.abort()}>
                  <Square size={10} /> 停止
                </button>
              ) : (
                <button className="btn small primary" disabled={!input.trim()} onClick={() => sendApiChat()}>
                  <Send size={12} /> 发送
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </aside>
  );
}
