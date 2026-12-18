import React, { useEffect, useState } from 'react';
import {
  ChevronDown, ChevronRight, Plus, Trash2, RefreshCw, History, RotateCcw,
  AlertTriangle, CheckCircle2, ShieldAlert, Eye, Sliders, Variable, Settings2, Info, Wrench,
  BookMarked, ExternalLink, Lock,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatAgo, uid, windowLabel } from '../../helpers.js';
import OptionSchemaEditor from './OptionSchemaEditor.jsx';
import { ConditionFields } from './ReactorRulesEditor.jsx';
import { Select, WindowSelectInput } from '../common/Select.jsx';

function Section({ id, title, icon: Icon, badge, openMap, toggle, children }) {
  const open = openMap[id] !== false;
  return (
    <div className="acc-sec">
      <div className="acc-head" onClick={() => toggle(id)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {Icon && <Icon size={13} className="muted-icon" />}
        <span className="acc-title">{title}</span>
        {badge !== undefined && badge !== null && <span className="tree-count">{badge}</span>}
      </div>
      {open && <div className="acc-body">{children}</div>}
    </div>
  );
}

export default function FlowInspector({
  flow,
  projects,
  flows,
  windows,
  assets,
  validation,
  onUpdateFlow,
  onRefreshWindows,
  onRestoredFlow,
  onFocusNode,
  onPickRegion,
  onOpenKnowledge,
  toast,
}) {
  const [openMap, setOpenMap] = useState({
    basic: true,
    options: true,
    params: false,
    vars: false,
    settings: false,
    supervisor: false,
    watchers: false,
    knowledge: true,
    history: false,
    validation: true,
  });
  const [linkedKnowledge, setLinkedKnowledge] = useState([]);
  const [loadingKnowledge, setLoadingKnowledge] = useState(false);
  const [history, setHistory] = useState([]);
  const [loadingHist, setLoadingHist] = useState(false);
  const [newVar, setNewVar] = useState({ name: '', type: 'number', initial: '0' });
  const [probeRes, setProbeRes] = useState(null);
  const [probing, setProbing] = useState(false);
  const [cdpPages, setCdpPages] = useState(null);
  const [loadingCdp, setLoadingCdp] = useState(false);
  const [legacyChannelOpen, setLegacyChannelOpen] = useState(false);

  const toggle = (id) => setOpenMap((p) => ({ ...p, [id]: p[id] === false ? true : false }));

  const loadHistory = async () => {
    if (!flow?.id) return;
    setLoadingHist(true);
    try {
      const res = await api.flowHistory(flow.id);
      setHistory(res.history || []);
    } catch {
      setHistory([]);
    } finally {
      setLoadingHist(false);
    }
  };

  useEffect(() => {
    if (openMap.history && flow?.id) void loadHistory();
  }, [openMap.history, flow?.id]);

  useEffect(() => {
    if (!flow?.id) { setLinkedKnowledge([]); return; }
    let alive = true;
    setLoadingKnowledge(true);
    api.projectKnowledge(flow.project || 'global', { linked_flow: flow.id })
      .then((res) => {
        if (alive) setLinkedKnowledge(Array.isArray(res?.knowledge) ? res.knowledge : []);
      })
      .catch(() => { if (alive) setLinkedKnowledge([]); })
      .finally(() => { if (alive) setLoadingKnowledge(false); });
    return () => { alive = false; };
  }, [flow?.id, flow?.project]);

  if (!flow) {
    return <div className="empty-hint p-16">请先在左侧任务库打开一个任务流。</div>;
  }

  const sup = flow.supervisor || {};
  const watchers = Array.isArray(flow.watchers) ? flow.watchers : [];
  const settings = flow.settings || {};

  const updateSettings = (patch) => onUpdateFlow((f) => ({ ...f, settings: { ...(f.settings || {}), ...patch } }));
  const updateSup = (patch) => onUpdateFlow((f) => ({ ...f, supervisor: { ...(f.supervisor || {}), ...patch } }));

  const rewriteRefDeep = (val, rx, toPrefix) => {
    if (typeof val === 'string') return val.replace(rx, `${toPrefix}.$1`);
    if (Array.isArray(val)) return val.map((item) => rewriteRefDeep(item, rx, toPrefix));
    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = rewriteRefDeep(v, rx, toPrefix);
      return out;
    }
    return val;
  };

  const moveConfigItem = (fromTier, idx) => {
    const srcList = fromTier === 'option' ? (flow.options || []) : (flow.params || []);
    const item = srcList[idx];
    if (!item?.key) return;
    const key = String(item.key).trim();
    const fromPrefix = fromTier === 'option' ? 'opt' : 'param';
    const toPrefix = fromTier === 'option' ? 'param' : 'opt';
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`(?<![A-Za-z0-9_$\\u4e00-\\u9fa5.])${fromPrefix}\\.(${escaped})(?![A-Za-z0-9_$\\u4e00-\\u9fa5])`, 'gu');

    onUpdateFlow((f) => {
      const next = {
        ...f,
        options: [...(f.options || [])],
        params: [...(f.params || [])],
        option_values: { ...(f.option_values || {}) },
        param_values: { ...(f.param_values || {}) },
      };
      if (fromTier === 'option') {
        next.options = next.options.filter((_, i) => i !== idx);
        next.params = [...next.params.filter((p) => p?.key !== key), item];
        if (Object.prototype.hasOwnProperty.call(next.option_values, key)) {
          next.param_values[key] = next.option_values[key];
          delete next.option_values[key];
        }
      } else {
        next.params = next.params.filter((_, i) => i !== idx);
        next.options = [...next.options.filter((o) => o?.key !== key), item];
        if (Object.prototype.hasOwnProperty.call(next.param_values, key)) {
          next.option_values[key] = next.param_values[key];
          delete next.param_values[key];
        }
      }
      if (Array.isArray(next.nodes)) {
        next.nodes = next.nodes.map((n) => {
          const nv = n.values ? rewriteRefDeep(n.values, rx, toPrefix) : n.values;
          let nt = n.type;
          if (fromTier === 'option' && nt === 'var.option' && String(nv?.key || '').trim() === key) nt = 'var.param';
          else if (fromTier === 'param' && nt === 'var.param' && String(nv?.key || '').trim() === key) nt = 'var.option';
          return { ...n, type: nt, values: nv };
        });
      }
      if (next.target?.window_title) {
        next.target = { ...next.target, window_title: next.target.window_title.replace(rx, `${toPrefix}.$1`) };
      }
      if (typeof next.script === 'string') {
        next.script = next.script.replace(rx, `${toPrefix}.$1`);
      }
      if (Array.isArray(next.watchers)) {
        next.watchers = next.watchers.map((w) => (w?.when ? { ...w, when: rewriteRefDeep(w.when, rx, toPrefix) } : w));
      }
      return next;
    });
    toast?.(
      fromTier === 'option'
        ? `已将「${item.label || key}」移至流程参数，并同步更新引用为 param.${key}`
        : `已将「${item.label || key}」提升为运行策略，并同步更新引用为 opt.${key}`,
      'success',
    );
  };

  const addVar = () => {
    const name = newVar.name.trim();
    if (!name) return;
    if ((flow.variables || []).some((v) => v.name === name)) {
      toast?.(`变量「${name}」已存在`, 'warn');
      return;
    }
    let initial = newVar.initial;
    if (newVar.type === 'number') initial = Number(initial) || 0;
    else if (newVar.type === 'boolean') initial = initial === 'true';
    onUpdateFlow((f) => ({ ...f, variables: [...(f.variables || []), { name, type: newVar.type, initial }] }));
    setNewVar({ name: '', type: 'number', initial: '0' });
  };

  const addWatcher = () => {
    const w = {
      id: uid('w'),
      name: `监视器 ${watchers.length + 1}`,
      enabled: true,
      interval_ms: 1000,
      cooldown_ms: 5000,
      when: { kind: 'pixels', points: '', mode: 'all' },
      handler_flow_id: '',
      then: 'resume',
    };
    onUpdateFlow((f) => ({ ...f, watchers: [...(f.watchers || []), w] }));
  };

  const updateWatcher = (idx, patch) => {
    onUpdateFlow((f) => ({
      ...f,
      watchers: (f.watchers || []).map((w, i) => (i === idx ? { ...w, ...patch } : w)),
    }));
  };

  const restoreVersion = async (ts) => {
    if (!window.confirm(`确定恢复到历史快照 ${ts}？当前状态会自动备份为新快照。`)) return;
    try {
      const res = await api.restoreFlowHistory(flow.id, ts);
      toast?.('已恢复历史版本', 'success');
      onRestoredFlow?.(res.flow, res.validation);
      void loadHistory();
    } catch (e) {
      toast?.(e.message, 'error');
    }
  };

  return (
    <div className="insp-scroll">
      <Section id="basic" title="基本信息" icon={Info} openMap={openMap} toggle={toggle}>
        <div className="field">
          <label>任务流名称</label>
          <input className="input" value={flow.name || ''} onChange={(e) => onUpdateFlow({ name: e.target.value })} />
        </div>
        <div className="field">
          <label>说明</label>
          <textarea className="textarea" rows={2} value={flow.description || ''} onChange={(e) => onUpdateFlow({ description: e.target.value })} />
        </div>
        <div className="row gap-6">
          <div className="field flex-1">
            <label>所属项目</label>
            <Select
              value={flow.project || 'global'}
              onChange={(e) => onUpdateFlow({ project: e.target.value })}
              options={projects.map((p) => ({ value: p.id, label: p.name, color: p.color || '#7c5cff', icon: p.icon || 'gamepad-2' }))}
            />
          </div>
          <div className="field flex-1">
            <label>类型</label>
            <Select value={flow.kind || 'sub'} onChange={(e) => onUpdateFlow({ kind: e.target.value })}>
              <option value="main">主任务流</option>
              <option value="sub">子流程</option>
              <option value="tool">工具</option>
            </Select>
          </div>
        </div>
        <div className="field">
          <label>执行模式</label>
          <Select
            value={flow.mode || 'blueprint'}
            onChange={(e) => {
              const nextMode = e.target.value;
              onUpdateFlow((f) => ({
                ...f,
                mode: nextMode,
                script: (nextMode === 'script' && !f.script)
                  ? '// MeoScript 脚本任务流：可自由使用 async/await 调用 meo.* SDK\nmeo.log("开始执行脚本任务流");\n'
                  : (f.script || ''),
              }));
            }}
          >
            <option value="blueprint">可视化蓝图 (Blueprint)</option>
            <option value="script">MeoScript 代码脚本 (Script)</option>
          </Select>
        </div>
        <div className="field">
          <label>文件夹路径</label>
          <input className="input" value={flow.folder || ''} placeholder="如 导航 或 副本/每日" onChange={(e) => onUpdateFlow({ folder: e.target.value })} />
        </div>
        <div className="field">
          <div className="field-head">
            <label>目标窗口标题</label>
            <button type="button" className="icon-btn micro" onClick={onRefreshWindows} title="刷新窗口列表">
              <RefreshCw size={11} />
            </button>
          </div>
          <WindowSelectInput
            value={flow.target?.window_title || ''}
            options={(windows || []).map((w) => ({ value: w.title, label: w.title, meta: windowLabel(w) }))}
            placeholder="留空=跟随前台，支持 =param.window_title"
            onChange={(e) => onUpdateFlow((f) => ({ ...f, target: { ...(f.target || {}), window_title: e.target.value } }))}
          />
        </div>
        <div className="field">
          <label>随包导出数据文件 (bundle_files，每行一条路径或 glob)</label>
          <textarea
            className="textarea mono"
            rows={2}
            value={Array.isArray(flow.bundle_files) ? flow.bundle_files.join('\n') : ''}
            placeholder={'如 ap_sweep/routes/*\nap_sweep/teleports.json\nap_sweep/maps/*_d8.png'}
            onChange={(e) => {
              const list = e.target.value
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean);
              onUpdateFlow({ bundle_files: list });
            }}
          />
        </div>
      </Section>

      <Section id="options" title="运行策略 (opt)" icon={Sliders} badge={(flow.options || []).length} openMap={openMap} toggle={toggle}>
        <OptionSchemaEditor
          variant="options"
          options={flow.options || []}
          presets={flow.option_presets || []}
          onChangeOptions={(options) => onUpdateFlow({ options })}
          onChangePresets={(option_presets) => onUpdateFlow({ option_presets })}
          onMoveItem={(idx) => moveConfigItem('option', idx)}
        />
      </Section>

      <Section id="params" title="流程参数 (param)" icon={Wrench} badge={(flow.params || []).length} openMap={openMap} toggle={toggle}>
        <OptionSchemaEditor
          variant="params"
          options={flow.params || []}
          presets={flow.param_presets || []}
          onChangeOptions={(params) => onUpdateFlow({ params })}
          onChangePresets={(param_presets) => onUpdateFlow({ param_presets })}
          onMoveItem={(idx) => moveConfigItem('param', idx)}
        />
      </Section>

      <Section id="vars" title="状态变量 (vars)" icon={Variable} badge={(flow.variables || []).length} openMap={openMap} toggle={toggle}>
        <div className="muted-sm mb-8">运行过程中由节点动态读写的计数器与布尔状态（非启动配置）。</div>
        {(flow.variables || []).map((v, idx) => (
          <div key={`${v.name}_${idx}`} className="row gap-4 mb-6">
            <code className="flex-1">{v.name}</code>
            <span className="muted-sm">{v.type}</span>
            <code className="muted-code">{String(v.initial ?? '')}</code>
            <button
              type="button"
              className="icon-btn micro danger"
              onClick={() => onUpdateFlow((f) => ({ ...f, variables: f.variables.filter((_, i) => i !== idx) }))}
            >
              <Trash2 size={11} />
            </button>
          </div>
        ))}
        <div className="row gap-4 mt-6">
          <input className="input flex-1" value={newVar.name} placeholder="变量名" onChange={(e) => setNewVar((p) => ({ ...p, name: e.target.value }))} />
          <Select style={{ width: 82 }} value={newVar.type} onChange={(e) => setNewVar((p) => ({ ...p, type: e.target.value }))}>
            <option value="number">数字</option>
            <option value="string">文本</option>
            <option value="boolean">布尔</option>
          </Select>
          <input className="input" style={{ width: 64 }} value={newVar.initial} placeholder="初值" onChange={(e) => setNewVar((p) => ({ ...p, initial: e.target.value }))} />
          <button type="button" className="btn tiny" onClick={addVar}><Plus size={11} /></button>
        </div>
      </Section>

      <Section id="settings" title="运行模式、前台穿透与高级通道" icon={Settings2} openMap={openMap} toggle={toggle}>
        <div className="cs-toggle-card mb-8">
          <label className="switch-inline" style={{ width: '100%', justifyContent: 'space-between' }}>
            <span><strong>支持 Windows 子会话后台运行</strong></span>
            <input
              type="checkbox"
              checked={flow.supports_child_session !== false}
              onChange={(e) => {
                const checked = e.target.checked;
                onUpdateFlow((f) => ({
                  ...f,
                  supports_child_session: checked,
                  settings: {
                    ...(f.settings || {}),
                    ...(!checked && f.settings?.execution_mode === 'child_session' ? { execution_mode: 'local' } : {}),
                  },
                }));
              }}
            />
          </label>
          <div className="muted-sm mt-4" style={{ display: 'block', lineHeight: 1.45 }}>
            开启后，该任务流及包含它的自动任务可在启动时选择「子会话模式」，在独立虚拟桌面中实现真正的后台无感运行。
          </div>
        </div>

        <div className="field">
          <label>默认运行模式</label>
          <Select
            value={flow.supports_child_session === false ? 'local' : (settings.execution_mode || 'local')}
            onChange={(e) => updateSettings({ execution_mode: e.target.value })}
          >
            <option value="local">本机运行模式（默认 · 前台点击穿透）</option>
            <option value="child_session" disabled={flow.supports_child_session === false}>
              子会话模式（独立虚拟桌面 · 真后台无感）
            </option>
          </Select>
        </div>

        {(settings.input_mode || 'foreground') === 'foreground' && (
          <div className="field">
            <label>本机前台点击穿透策略</label>
            <Select
              value={settings.occlusion_policy || 'penetrate_msg'}
              onChange={(e) => updateSettings({ occlusion_policy: e.target.value })}
            >
              <option value="penetrate_msg">前台点击穿透（默认推荐 · 遇遮挡自动穿透不误点）</option>
              <option value="topmost_raise">遮挡时瞬时置顶穿透（适合 3D RawInput 游戏）</option>
              <option value="skip_error">遮挡时安全拦截并报错</option>
              <option value="ignore">关闭遮挡检测（直接点击屏幕坐标）</option>
            </Select>
          </div>
        )}

        <div className="legacy-channel-box mt-6 mb-8">
          <button
            type="button"
            className="legacy-channel-toggle"
            onClick={() => setLegacyChannelOpen((v) => !v)}
          >
            <span className="row gap-4">
              {legacyChannelOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>高级 / 兼容底层输入通道</span>
            </span>
            <span className="muted-sm">
              {settings.input_mode === 'background_msg' ? '传统后台消息' : (settings.input_mode === 'cdp' ? 'CDP' : '默认前台穿透')}
            </span>
          </button>

          {legacyChannelOpen && (
            <div className="legacy-channel-body">
              <div className="muted-sm mb-6" style={{ display: 'block', lineHeight: 1.45 }}>
                通常无需修改。推荐使用「本机前台点击穿透」或「子会话模式」实现稳定真后台；仅在特殊窗口/网页需要兼容时调整下方底层通道。
              </div>
              <div className="field">
                <label>底层输入通道（仅本机模式生效）</label>
                <Select
                  value={settings.input_mode || 'foreground'}
                  onChange={(e) => updateSettings({ input_mode: e.target.value })}
                >
                  <option value="foreground">前台点击穿透（SendInput · 默认推荐）</option>
                  <option value="background_msg">传统后台窗口消息（PostMessage · 仅部分 2D/常规窗口兼容）</option>
                  <option value="cdp">浏览器/云游戏后台（CDP 协议）</option>
                </Select>
              </div>

              {settings.input_mode === 'background_msg' && (
                <div className="field">
                  <button
                    type="button"
                    className="btn small w-full"
                    disabled={probing}
                    onClick={async () => {
                      setProbing(true);
                      setProbeRes(null);
                      try {
                        const res = await api.probeWindow({ window_title: flow.target?.window_title || '' });
                        setProbeRes(res);
                      } catch (e) {
                        setProbeRes({ ok: false, error: e.message });
                      } finally {
                        setProbing(false);
                      }
                    }}
                  >
                    {probing ? '检测中…' : '实测目标窗口传统后台兼容性'}
                  </button>
                  {probeRes && (
                    <div className={`alert mt-6 ${probeRes.ok && probeRes.print_window_ok ? 'success' : 'warn'}`}>
                      {probeRes.ok ? (
                        <>
                          <div><b>{probeRes.window?.title}</b>（子句柄: <code>{probeRes.child_class}</code>）</div>
                          <div>PrintWindow 截屏：{probeRes.print_window_ok ? '✓ 正常' : '✕ 黑帧/失败'} · 推荐：<code>{probeRes.recommended_mode}</code></div>
                          <div className="muted-sm mt-4">{probeRes.note}</div>
                        </>
                      ) : (
                        <div>检测失败：{probeRes.error}</div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {settings.input_mode === 'cdp' && (
                <div className="field">
                  <div className="row gap-6">
                    <div className="field flex-1">
                      <label>CDP 调试地址</label>
                      <input
                        className="input mono"
                        value={settings.cdp_endpoint || 'http://127.0.0.1:9222'}
                        placeholder="http://127.0.0.1:9222"
                        onChange={(e) => updateSettings({ cdp_endpoint: e.target.value })}
                      />
                    </div>
                    <div className="field flex-1">
                      <label>目标页面匹配词</label>
                      <input
                        className="input"
                        value={settings.cdp_target || ''}
                        placeholder="留空=使用目标窗口标题"
                        onChange={(e) => updateSettings({ cdp_target: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="muted-sm mb-6">
                    启动 Edge/Chrome 时附带 <code>--remote-debugging-port=9222</code> 即可使用 CDP 后台通道。
                  </div>
                  <button
                    type="button"
                    className="btn small w-full"
                    disabled={loadingCdp}
                    onClick={async () => {
                      setLoadingCdp(true);
                      setCdpPages(null);
                      try {
                        const res = await api.cdpTargets(settings.cdp_endpoint || 'http://127.0.0.1:9222');
                        setCdpPages({ ok: true, targets: res.targets || [] });
                      } catch (e) {
                        setCdpPages({ ok: false, error: e.message });
                      } finally {
                        setLoadingCdp(false);
                      }
                    }}
                  >
                    {loadingCdp ? '探测中…' : '探测可用浏览器标签页'}
                  </button>
                  {cdpPages && (
                    <div className={`alert mt-6 ${cdpPages.ok ? 'success' : 'warn'}`}>
                      {cdpPages.ok ? (
                        cdpPages.targets.length ? (
                          <div>
                            <div>发现 {cdpPages.targets.length} 个标签页（点击填入匹配词）：</div>
                            {cdpPages.targets.slice(0, 6).map((t) => (
                              <button
                                key={t.id}
                                type="button"
                                className="link-btn"
                                style={{ display: 'block', textAlign: 'left', marginTop: 3 }}
                                onClick={() => updateSettings({ cdp_target: t.title })}
                              >
                                • {t.title || t.url}
                              </button>
                            ))}
                          </div>
                        ) : '已连接 CDP，但未发现网页标签页'
                      ) : (
                        <div>{cdpPages.error}</div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="row gap-6 mt-6">
          <div className="field flex-1">
            <label>步间延时 (ms)</label>
            <input type="number" className="input" min="0" value={settings.step_delay_ms ?? 0} onChange={(e) => updateSettings({ step_delay_ms: Number(e.target.value) || 0 })} />
          </div>
          <div className="field flex-1">
            <label>单节点超时 (s)</label>
            <input type="number" className="input" min="5" value={settings.node_timeout ?? 300} onChange={(e) => updateSettings({ node_timeout: Number(e.target.value) || 300 })} />
          </div>
        </div>
        <div className="field">
          <label>截图模式覆写</label>
          <Select value={settings.capture_mode || ''} onChange={(e) => updateSettings({ capture_mode: e.target.value || undefined })}>
            <option value="">跟随全局设置</option>
            <option value="auto">自动 (PrintWindow → Screen)</option>
            <option value="background">纯后台 (PrintWindow → BitBlt，绝不截遮挡层)</option>
            <option value="bitblt">BitBlt（高速）</option>
            <option value="printwindow">PrintWindow</option>
            <option value="screen">屏幕区域 (Screen)</option>
          </Select>
        </div>

        <div className="field mt-6">
          <label>拟人化防检测策略（随机落点 / 间隔波动 / 贝塞尔轨迹）</label>
          <Select
            value={settings.humanize?.mode || 'inherit'}
            onChange={(e) => {
              const mode = e.target.value;
              if (mode === 'inherit') {
                updateSettings({ humanize: { mode: 'inherit' } });
              } else if (mode === 'custom') {
                updateSettings({
                  humanize: {
                    jitterPx: 5,
                    timingPct: 20,
                    holdJitterPct: 20,
                    preDelayMinMs: 20,
                    preDelayMaxMs: 70,
                    curveMove: true,
                    curveDurationMs: 160,
                    hoverApproach: true,
                    hoverSteps: 2,
                    ...(settings.humanize || {}),
                    mode: 'custom',
                  },
                });
              } else {
                updateSettings({ humanize: { mode } });
              }
            }}
          >
            <option value="inherit">跟随全局设置</option>
            <option value="off">关闭（精准像素坐标与固定间隔）</option>
            <option value="light">轻度拟人（±3px · 12% 间隔波动 · 轻曲线）</option>
            <option value="medium">标准拟人（±6px · 22% 波动 · 贝塞尔 + 后台逼近）</option>
            <option value="heavy">强拟人（±10px · 35% 波动 · 明显反应延时）</option>
            <option value="custom">自定义参数…</option>
          </Select>
        </div>

        {settings.humanize?.mode === 'custom' && (
          <div className="rule-card mt-6">
            <div className="rule-body">
              <div className="row gap-6">
                <div className="field flex-1">
                  <label>落点偏移半径 (px)</label>
                  <input type="number" className="input" min="0" max="60" value={settings.humanize.jitterPx ?? 5} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, jitterPx: Number(e.target.value) || 0 } })} />
                </div>
                <div className="field flex-1">
                  <label>间隔波动 (%)</label>
                  <input type="number" className="input" min="0" max="80" value={settings.humanize.timingPct ?? 20} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, timingPct: Number(e.target.value) || 0 } })} />
                </div>
              </div>
              <div className="row gap-6">
                <div className="field flex-1">
                  <label>按住波动 (%)</label>
                  <input type="number" className="input" min="0" max="80" value={settings.humanize.holdJitterPct ?? 20} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, holdJitterPct: Number(e.target.value) || 0 } })} />
                </div>
                <div className="field flex-1">
                  <label>曲线耗时 (ms)</label>
                  <input type="number" className="input" min="0" max="1500" value={settings.humanize.curveDurationMs ?? 160} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, curveDurationMs: Number(e.target.value) || 0 } })} />
                </div>
              </div>
              <div className="row gap-6">
                <div className="field flex-1">
                  <label>前延时最小 (ms)</label>
                  <input type="number" className="input" min="0" max="2000" value={settings.humanize.preDelayMinMs ?? 20} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, preDelayMinMs: Number(e.target.value) || 0 } })} />
                </div>
                <div className="field flex-1">
                  <label>前延时最大 (ms)</label>
                  <input type="number" className="input" min="0" max="3000" value={settings.humanize.preDelayMaxMs ?? 70} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, preDelayMaxMs: Number(e.target.value) || 0 } })} />
                </div>
              </div>
              <div className="row gap-10 mt-4">
                <label className="switch-inline">
                  <input type="checkbox" checked={Boolean(settings.humanize.curveMove)} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, curveMove: e.target.checked } })} />
                  <span>贝塞尔轨迹</span>
                </label>
                <label className="switch-inline">
                  <input type="checkbox" checked={Boolean(settings.humanize.hoverApproach)} onChange={(e) => updateSettings({ humanize: { ...settings.humanize, hoverApproach: e.target.checked } })} />
                  <span>后台逼近步</span>
                </label>
              </div>
            </div>
          </div>
        )}
      </Section>

      <Section id="supervisor" title="AI 运行监督" icon={ShieldAlert} openMap={openMap} toggle={toggle}>
        <label className="switch-inline mb-8">
          <input type="checkbox" checked={Boolean(sup.enabled)} onChange={(e) => updateSup({ enabled: e.target.checked })} />
          <span>为此任务流启用 AI 自动监督</span>
        </label>
        <div className="row gap-6">
          <div className="field flex-1">
            <label>介入模式</label>
            <Select value={sup.mode || 'suggest'} onChange={(e) => updateSup({ mode: e.target.value })}>
              <option value="observe">仅观察报告</option>
              <option value="suggest">生成修复建议（人工确认）</option>
              <option value="auto">自动应用修复</option>
            </Select>
          </div>
          <div className="field flex-1">
            <label>卡死阈值 (秒)</label>
            <input type="number" className="input" min="0" value={sup.stall_seconds ?? 90} onChange={(e) => updateSup({ stall_seconds: Number(e.target.value) || 0 })} />
          </div>
        </div>
        <div className="row gap-6">
          <div className="field flex-1">
            <label>异常爆发次数</label>
            <input type="number" className="input" min="0" value={sup.error_burst_count ?? 5} onChange={(e) => updateSup({ error_burst_count: Number(e.target.value) || 0 })} />
          </div>
          <div className="field flex-1">
            <label>定时巡检 (分钟)</label>
            <input type="number" className="input" min="0" value={sup.periodic_minutes ?? 0} onChange={(e) => updateSup({ periodic_minutes: Number(e.target.value) || 0 })} />
          </div>
        </div>
        <div className="row gap-10 mt-6">
          <label className="switch-inline">
            <input type="checkbox" checked={sup.on_failure !== false} onChange={(e) => updateSup({ on_failure: e.target.checked })} />
            <span>失败时审查</span>
          </label>
          <label className="switch-inline">
            <input type="checkbox" checked={sup.pause_during_review !== false} onChange={(e) => updateSup({ pause_during_review: e.target.checked })} />
            <span>审查时暂停</span>
          </label>
        </div>
      </Section>

      <Section id="watchers" title="中断监视器" icon={Eye} badge={watchers.length} openMap={openMap} toggle={toggle}>
        {watchers.map((w, idx) => (
          <div key={w.id || idx} className="rule-card">
            <div className="rule-head">
              <input type="checkbox" checked={w.enabled !== false} onChange={(e) => updateWatcher(idx, { enabled: e.target.checked })} />
              <input className="input tiny flex-1" value={w.name || ''} onChange={(e) => updateWatcher(idx, { name: e.target.value })} />
              <button
                type="button"
                className="icon-btn micro danger"
                onClick={() => onUpdateFlow((f) => ({ ...f, watchers: f.watchers.filter((_, i) => i !== idx) }))}
              >
                <Trash2 size={11} />
              </button>
            </div>
            <div className="rule-body">
              <ConditionFields when={w.when || {}} onChange={(when) => updateWatcher(idx, { when })} assets={assets} onPickRegion={onPickRegion} />
              <div className="row gap-6 mt-6">
                <Select className="flex-1" value={w.handler_flow_id || ''} onChange={(e) => updateWatcher(idx, { handler_flow_id: e.target.value })}>
                  <option value="">触发后调用子流程（可选）…</option>
                  {(flows || []).filter((f) => f.id !== flow.id).map((f) => (
                    <option key={f.id} value={f.id}>{f.name}</option>
                  ))}
                </Select>
                <Select style={{ width: 86 }} value={w.then || 'resume'} onChange={(e) => updateWatcher(idx, { then: e.target.value })}>
                  <option value="resume">继续</option>
                  <option value="stop">停止</option>
                </Select>
              </div>
              <div className="row gap-6 mt-6">
                <input className="input flex-1" type="number" min="200" value={w.interval_ms ?? 1000} title="检测间隔 ms" placeholder="间隔ms" onChange={(e) => updateWatcher(idx, { interval_ms: Number(e.target.value) || 1000 })} />
                <input className="input flex-1" type="number" min="0" value={w.cooldown_ms ?? 5000} title="冷却 ms" placeholder="冷却ms" onChange={(e) => updateWatcher(idx, { cooldown_ms: Number(e.target.value) || 0 })} />
              </div>
            </div>
          </div>
        ))}
        <button type="button" className="btn small w-full" onClick={addWatcher}>
          <Plus size={12} /> 添加中断监视器
        </button>
      </Section>

      <Section id="knowledge" title="关联项目知识" icon={BookMarked} badge={linkedKnowledge.length} openMap={openMap} toggle={toggle}>
        {loadingKnowledge ? (
          <div className="muted-sm">正在加载关联知识…</div>
        ) : linkedKnowledge.length === 0 ? (
          <div className="muted-sm mb-6">暂未关联机制或踩坑知识。</div>
        ) : (
          <div className="kn-inline-list mb-6">
            {linkedKnowledge.map((it) => (
              <button
                key={it.id}
                type="button"
                className="kn-inline-item"
                onClick={() => onOpenKnowledge?.({ projectId: flow.project || 'global', itemId: it.id })}
              >
                <div className="row justify-between gap-4">
                  <span className="kn-inline-item-title">{it.title}</span>
                  <span className="row gap-4">
                    {it.locked && <Lock size={10} className="muted-icon" />}
                    <ExternalLink size={10} className="muted-icon" />
                  </span>
                </div>
                <span className="kn-inline-item-desc">{String(it.detail || '').replace(/\s+/g, ' ').slice(0, 90)}</span>
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="btn tiny w-full"
          onClick={() => onOpenKnowledge?.({
            projectId: flow.project || 'global',
            createDraft: {
              title: `${flow.name} · `,
              category: 'pitfalls',
              links: { flows: [flow.id] },
            },
          })}
        >
          <Plus size={11} /> 为本任务流记一条知识
        </button>
      </Section>

      <Section id="history" title="历史版本快照" icon={History} badge={history.length} openMap={openMap} toggle={toggle}>
        <div className="row justify-between mb-6">
          <span className="muted-sm">最多保留最近 30 份快照</span>
          <button type="button" className="btn tiny ghost" onClick={loadHistory} disabled={loadingHist}>
            <RefreshCw size={11} /> 刷新
          </button>
        </div>
        {history.length === 0 ? (
          <div className="muted-sm">暂无历史快照</div>
        ) : (
          <div className="hist-list">
            {history.map((h) => (
              <div key={h.ts} className="hist-row">
                <div className="flex-1 min-w-0">
                  <div className="hist-reason">{h.reason || '自动快照'}</div>
                  <div className="muted-sm">{formatAgo(h.saved_at)} · {h.nodes} 节点</div>
                </div>
                <button type="button" className="btn tiny" onClick={() => restoreVersion(h.ts)} title="恢复到此快照">
                  <RotateCcw size={11} /> 恢复
                </button>
              </div>
            ))}
          </div>
        )}
      </Section>

      {validation && (
        <Section
          id="validation"
          title="静态校验"
          icon={validation.ok ? CheckCircle2 : AlertTriangle}
          badge={validation.issues?.length || 0}
          openMap={openMap}
          toggle={toggle}
        >
          {(validation.issues || []).length === 0 ? (
            <div className="alert success">全部校验通过，无错误或警告。</div>
          ) : (
            <div className="issue-list">
              {(validation.issues || []).map((iss, i) => (
                <div
                  key={i}
                  className={`issue-item ${iss.level} ${iss.node_id ? 'clickable' : ''}`}
                  onClick={() => iss.node_id && onFocusNode?.(iss.node_id)}
                >
                  <span>{iss.level === 'error' ? '✕' : '⚠'}</span>
                  <span>{iss.message}</span>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
