import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Code2, CheckCircle2, AlertTriangle, RefreshCw, Play, Sparkles, BookOpen,
  Search, ChevronDown, ChevronRight, PlusCircle,
} from 'lucide-react';
import { api } from '../../api.js';
import RealtimePolicyEditor from './RealtimePolicyEditor.jsx';

const DSL_SNIPPETS = [
  { name: 'b.meta / 元信息', summary: '设置流程标题、窗口与参考分辨率', example: 'b.meta({ name: "示例流程", window_title: "", reference_width: 1920, reference_height: 1080 });' },
  { name: 'b.option / 运行策略', summary: '定义启动前高频确认策略项', example: 'b.option("runs", { label: "执行轮数", type: "number", default: 5 });' },
  { name: 'b.param / 流程参数', summary: '定义低频解耦校准常量', example: 'b.param("window_title", { label: "目标窗口标题", type: "string", default: "" });' },
  { name: 'b.variable / 状态变量', summary: '定义运行期动态读写状态', example: 'b.variable("done", "number", 0);' },
  { name: 'b.node / 添加节点', summary: '创建蓝图节点并返回引用', example: 'const n = b.node("control.log", "输出日志", { message: "运行中 {done}" });' },
  { name: 'b.connect / 连线', summary: '连接执行或数据端口', example: 'b.connect(b.start, "out", n, "in");' },
];

export default function CodeEditorPane({
  flow,
  mode, // 'script' | 'dsl'
  onChangeScript,
  onAppliedDsl,
  onChangeDsl,
  onDiscardDsl,
  revision,
  dslDraft,
  toast,
}) {
  const [dslCode, setDslCode] = useState('');
  const [loadingDsl, setLoadingDsl] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [syntax, setSyntax] = useState(null);
  const [registry, setRegistry] = useState(null);
  const [sdkSearch, setSdkSearch] = useState('');
  const [sdkCat, setSdkCat] = useState('all');
  const [expandedApi, setExpandedApi] = useState('');
  const [policyFlow, setPolicyFlow] = useState(null);
  const textareaRef = useRef(null);

  useEffect(() => {
    api.docsRegistry().then((res) => {
      if (res?.ok) setRegistry(res);
    }).catch(() => {});
  }, []);

  const loadNo = useRef(0);
  const sourceRevision = useRef(null);
  const loadDsl = async (manual = false) => {
    if (!flow?.id) return;
    if (manual && dslDraft && !window.confirm('放弃未保存的蓝图代码并重新导出？')) return;
    const request = ++loadNo.current;
    setLoadingDsl(true);
    try {
      const res = await api.flowDsl(flow.id);
      if (loadNo.current !== request) return;
      if (revision && revision !== res.revision) throw new Error('画布版本已变化，请先处理版本冲突。');
      if (manual && dslDraft) onDiscardDsl(flow.id);
      sourceRevision.current = res.revision;
      setDslCode(res.dsl || '');
      setSyntax(null);
    } catch (e) {
      if (loadNo.current === request) toast?.(`导出蓝图代码失败：${e.message}`, 'error');
    } finally {
      if (loadNo.current === request) setLoadingDsl(false);
    }
  };

  useEffect(() => {
    if (mode === 'dsl' && flow?.id && !dslDraft) {
      sourceRevision.current = null;
      void loadDsl();
    }
    return () => { loadNo.current += 1; };
  }, [mode, flow?.id, revision]);

  const code = mode === 'script' ? (flow?.script || '') : (dslDraft?.code ?? dslCode);
  const setCode = (val) => {
    setSyntax(null);
    if (mode === 'script') onChangeScript?.(val);
    else if (!loadingDsl && (sourceRevision.current || dslDraft) &&
             onChangeDsl(flow.id, val, sourceRevision.current)) setDslCode(val);
  };

  const insertAtCursor = (snippet) => {
    const el = textareaRef.current;
    const textToInsert = `${snippet}\n`;
    if (el && typeof el.selectionStart === 'number') {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const prefix = start > 0 && code[start - 1] !== '\n' ? '\n' : '';
      const next = `${code.slice(0, start)}${prefix}${textToInsert}${code.slice(end)}`;
      setCode(next);
      const nextPos = start + prefix.length + textToInsert.length;
      setTimeout(() => {
        el.focus();
        el.selectionStart = el.selectionEnd = nextPos;
      }, 0);
      return;
    }
    setCode(`${code}${code.endsWith('\n') || !code ? '' : '\n'}${textToInsert}`);
  };

  const checkSyntax = async () => {
    try {
      const res = await api.validateCode(code, mode === 'dsl' ? 'dsl' : 'async');
      setSyntax(res);
      if (res.ok) toast?.('语法检查通过（保存或点击「校验」可同时检查 meo.* API 拼写）', 'success');
      else toast?.(`语法错误：${res.error}`, 'error');
    } catch (e) {
      setSyntax({ ok: false, error: e.message });
    }
  };

  const compileDsl = async () => {
    if (!flow?.id || !(sourceRevision.current || dslDraft) || loadingDsl) return;
    setCompiling(true);
    try {
      if (!dslDraft && !onChangeDsl(flow.id, code, sourceRevision.current)) return;
      if (!await onAppliedDsl(flow.id)) return;
      toast?.('已从代码编译并更新蓝图画布', 'success');
    } finally {
      setCompiling(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const el = e.target;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${code.slice(0, start)}  ${code.slice(end)}`;
      setCode(next);
      setTimeout(() => { el.selectionStart = el.selectionEnd = start + 2; }, 0);
    }
  };

  const filteredSdk = useMemo(() => {
    if (mode === 'dsl') return DSL_SNIPPETS;
    const all = registry?.sdk || [];
    const q = sdkSearch.trim().toLowerCase();
    return all.filter((item) => {
      if (sdkCat !== 'all' && item.category !== sdkCat) return false;
      if (!q) return true;
      const hay = `${item.name} ${item.signature} ${item.summary} ${(item.tags || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [mode, registry, sdkSearch, sdkCat]);

  const categories = registry?.sdk_categories || [];

  return (
    <div className="code-pane">
      <div className="code-pane-bar">
        <div className="row gap-8">
          <Code2 size={14} className="muted-icon" />
          <strong>{mode === 'script' ? 'MeoScript 脚本任务流编辑器' : 'FlowBuilder 蓝图代码 (DSL)'}</strong>
          <span className="muted-sm">
            {mode === 'script'
              ? '运行时直接执行此异步脚本，共享配置项、变量、虚拟坐标系与跨会话能力'
              : '用 JavaScript 构建蓝图节点与连线，编译后同步回可视化画布'}
          </span>
        </div>
        <div className="row gap-6">
          {syntax && (
            syntax.ok
              ? <span className="tag ok"><CheckCircle2 size={11} /> 语法通过</span>
              : <span className="tag warn"><AlertTriangle size={11} /> {syntax.error}</span>
          )}
          {mode === 'script' && policyFlow !== flow.id &&
            <button className="btn small" onClick={() => setPolicyFlow(flow.id)}>实时策略</button>}
          {policyFlow !== flow.id && <button className="btn small ghost" onClick={checkSyntax}>检查语法</button>}
          {mode === 'dsl' && (
            <>
              <button className="btn small ghost" onClick={() => loadDsl(true)} disabled={loadingDsl || compiling}>
                <RefreshCw size={12} className={loadingDsl ? 'spin' : ''} /> 从画布重新导出
              </button>
              <button className="btn small primary" onClick={compileDsl} disabled={compiling || loadingDsl || (!sourceRevision.current && !dslDraft)}>
                <Play size={12} /> 编译并更新到蓝图
              </button>
            </>
          )}
        </div>
      </div>

      <div className="code-pane-main">
        {mode === 'script' && policyFlow === flow.id ? (
          <RealtimePolicyEditor key={flow.id} flow={flow} onClose={() => setPolicyFlow(null)}
            onApply={(script, patch) => {
              onChangeScript(script, patch);
              setSyntax(null);
              setPolicyFlow(null);
              toast?.('已写入脚本，保存任务后生效', 'success');
            }} />
        ) : <>
        <textarea
          ref={textareaRef}
          className="code-editor-full"
          value={code}
          readOnly={mode === 'dsl' && (loadingDsl || (!sourceRevision.current && !dslDraft))}
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          placeholder={mode === 'script' ? '// 在此编写 MeoScript 代码，可从右侧检索并光标处插入 meo.* 原语…' : '// 在此编写 FlowBuilder DSL 代码…'}
        />
        <div className="code-sdk-rail" style={{ width: 320 }}>
          <div className="sdk-rail-head">
            <BookOpen size={13} />
            <span>{mode === 'script' ? `meo.* SDK 手册 (${filteredSdk.length})` : 'FlowBuilder 速查'}</span>
          </div>
          {mode === 'script' && (
            <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="side-search" style={{ margin: 0, padding: '4px 8px' }}>
                <Search size={12} className="muted-icon" />
                <input
                  value={sdkSearch}
                  onChange={(e) => setSdkSearch(e.target.value)}
                  placeholder="搜索 API（如 子会话 / ocr / 卡条 / 3D）…"
                />
              </div>
              <select
                className="input"
                style={{ height: 26, fontSize: 11.5, padding: '2px 6px' }}
                value={sdkCat}
                onChange={(e) => setSdkCat(e.target.value)}
              >
                <option value="all">全部分类 ({(registry?.sdk || []).length})</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.label}</option>
                ))}
              </select>
            </div>
          )}
          <div className="sdk-rail-list">
            {filteredSdk.map((s) => {
              const isOpen = expandedApi === s.name;
              return (
                <div
                  key={s.name}
                  className="sdk-item"
                  style={{ cursor: 'default', gap: 4 }}
                >
                  <div className="row justify-between gap-4" style={{ width: '100%' }}>
                    <button
                      type="button"
                      className="sdk-name"
                      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left', flex: 1 }}
                      onClick={() => setExpandedApi(isOpen ? '' : s.name)}
                      title="点击展开/收起参数与返回值详情"
                    >
                      {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      <Sparkles size={10} /> {s.name}
                    </button>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      style={{ height: 20, padding: '0 5px', fontSize: 10.5 }}
                      onClick={() => insertAtCursor(s.example)}
                      title="在光标位置插入示例代码"
                    >
                      <PlusCircle size={10} /> 插入
                    </button>
                  </div>
                  <div className="muted-sm" style={{ fontSize: 11, lineHeight: 1.4 }}>{s.summary}</div>
                  {isOpen && (
                    <div style={{ marginTop: 4, paddingTop: 5, borderTop: '1px dashed var(--border)', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
                      {s.signature && <code className="sdk-code" style={{ whiteSpace: 'pre-wrap' }}>{s.signature}</code>}
                      {Array.isArray(s.params) && s.params.length > 0 && (
                        <div>
                          <div style={{ fontWeight: 600, marginBottom: 2 }}>参数：</div>
                          {s.params.map((p) => (
                            <div key={p.name} className="muted-sm">
                              • <code>{p.name}</code> ({p.type})：{p.desc}
                            </div>
                          ))}
                        </div>
                      )}
                      {s.returns && <div className="muted-sm"><b>返回：</b><code>{s.returns}</code></div>}
                      {s.gotchas && <div style={{ color: 'var(--warn)', fontSize: 11 }}>注意：{s.gotchas}</div>}
                      <code className="sdk-code" style={{ whiteSpace: 'pre-wrap', opacity: 0.92 }}>{s.example}</code>
                    </div>
                  )}
                </div>
              );
            })}
            {filteredSdk.length === 0 && (
              <div className="muted-sm" style={{ padding: 12, textAlign: 'center' }}>未找到匹配的 SDK 接口</div>
            )}
          </div>
        </div>
        </>}
      </div>
    </div>
  );
}
