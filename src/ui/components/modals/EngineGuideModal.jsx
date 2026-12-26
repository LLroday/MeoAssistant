import React, { useEffect, useMemo, useState } from 'react';
import { BookOpen, Code2, Sparkles, Search, ClipboardCopy, Plus, CheckCircle2, GraduationCap, PanelsTopLeft, Bot } from 'lucide-react';
import Modal from '../common/Modal.jsx';
import { api } from '../../api.js';
import Tutorials from '../../help/Tutorials.jsx';
import { chapters } from '../../help/chapters.mjs';
import '../../help/help.css';

const tabs = [
  ...chapters.map((chapter, i) => ({ ...chapter, icon: [GraduationCap, PanelsTopLeft, Bot][i] })),
  { id: 'guide', title: '引擎核心指南', icon: BookOpen },
  { id: 'sdk', title: 'meo.* SDK 词典', icon: Code2 },
  { id: 'recipes', title: '经典配方库', icon: Sparkles },
];

export default function EngineGuideModal({ onClose, onCreateFromRecipe, toast, health, onOpenMcpSettings }) {
  const [tab, setTab] = useState('start');
  const isTutorial = chapters.some(chapter => chapter.id === tab);
  const [registry, setRegistry] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [sdkQuery, setSdkQuery] = useState('');
  const [sdkCat, setSdkCat] = useState('all');
  const [recipeMode, setRecipeMode] = useState('all');

  useEffect(() => {
    if (isTutorial || registry || loadError) return;
    let active = true;
    api.docsRegistry().then((res) => {
      if (!res?.ok) throw new Error(res?.error || '未返回文档');
      if (active) setRegistry(res);
    }).catch(e => { if (active) setLoadError(e.message); });
    return () => { active = false; };
  }, [isTutorial, registry, loadError]);

  const filteredSdk = useMemo(() => {
    const list = registry?.sdk || [];
    const q = sdkQuery.trim().toLowerCase();
    return list.filter((item) => {
      if (sdkCat !== 'all' && item.category !== sdkCat) return false;
      if (!q) return true;
      const hay = `${item.name} ${item.signature} ${item.summary} ${(item.tags || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [registry, sdkQuery, sdkCat]);

  const filteredRecipes = useMemo(() => {
    const list = registry?.recipes || [];
    if (recipeMode === 'all') return list;
    return list.filter((r) => r.mode === recipeMode);
  }, [registry, recipeMode]);

  const copyText = async (txt) => {
    try {
      await navigator.clipboard.writeText(txt);
      toast?.('已复制到剪贴板', 'success');
    } catch {
      toast?.('复制失败', 'warn');
    }
  };

  return (
    <Modal
      title="妙妙助手 · 使用帮助"
      className="help-center"
      icon={<BookOpen size={18} />}
      xl
      onClose={onClose}
      footer={!isTutorial && (
        <>
          <span className="foot-left muted-sm">
            外部 Agent 可通过 MCP 工具 <code>get_engine_guide</code> / <code>search_sdk</code> / <code>list_recipes</code> 按需实时查询本手册。
          </span>
          <button type="button" className="btn primary" onClick={onClose}>关闭</button>
        </>
      )}
    >
      <nav className="help-tabs" aria-label="帮助分类">
        {tabs.map(({ id, title, icon: Icon }) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
            <Icon size={15} /> {title}
          </button>
        ))}
      </nav>
      {isTutorial ? (
        <Tutorials chapterId={tab} onChapter={setTab} health={health} onOpenMcpSettings={onOpenMcpSettings} toast={toast} />
      ) : (
        <div className="settings-content" key={tab}>
          {loadError ? (
            <div role="alert" className="row gap-8">
              加载引擎手册失败，{loadError}
              <button className="btn small" onClick={() => setLoadError('')}>重试</button>
            </div>
          ) : !registry ? (
            <div className="muted-sm" style={{ padding: 20 }}>正在加载引擎能力文档…</div>
          ) : tab === 'guide' ? (
            <div className="form-grid" style={{ gap: 14 }}>
              {(registry.guide || []).map((sec) => (
                <div
                  key={sec.id}
                  style={{
                    padding: 14,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--panel-2)',
                  }}
                >
                  <h3 style={{ margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <CheckCircle2 size={14} className="accent-icon" /> {sec.title}
                  </h3>
                  <div className="muted-sm" style={{ marginBottom: 8 }}>{sec.summary}</div>
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      fontFamily: 'inherit',
                      fontSize: 12.5,
                      lineHeight: 1.65,
                      color: 'var(--text)',
                    }}
                  >
                    {sec.content}
                  </pre>
                </div>
              ))}
            </div>
          ) : tab === 'sdk' ? (
            <div className="form-grid" style={{ gap: 10 }}>
              <div className="row gap-8">
                <div className="side-search flex-1" style={{ margin: 0 }}>
                  <Search size={13} className="muted-icon" />
                  <input
                    value={sdkQuery}
                    onChange={(e) => setSdkQuery(e.target.value)}
                    placeholder="搜索 meo.* 方法名、中文关键词（如 子会话 / 虚拟坐标 / 卡条 / OCR / 3D）…"
                  />
                </div>
                <select
                  className="input"
                  style={{ width: 210 }}
                  value={sdkCat}
                  onChange={(e) => setSdkCat(e.target.value)}
                >
                  <option value="all">全部分类 ({(registry.sdk || []).length})</option>
                  {(registry.sdk_categories || []).map((c) => (
                    <option key={c.id} value={c.id}>{c.label}</option>
                  ))}
                </select>
              </div>

              {filteredSdk.map((item) => (
                <div
                  key={item.name}
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--panel-2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div className="row justify-between gap-8">
                    <div>
                      <strong style={{ fontSize: 13 }}>{item.name}</strong>
                      <code style={{ marginLeft: 8, fontSize: 11.5, opacity: 0.85 }}>{item.signature}</code>
                    </div>
                    <button type="button" className="btn tiny ghost" onClick={() => copyText(item.example)}>
                      <ClipboardCopy size={11} /> 复制示例
                    </button>
                  </div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>{item.summary}</div>
                  {Array.isArray(item.params) && item.params.length > 0 && (
                    <div className="muted-sm" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      {item.params.map((p) => (
                        <div key={p.name}>• <code>{p.name}</code> ({p.type})：{p.desc}</div>
                      ))}
                    </div>
                  )}
                  {item.returns && (
                    <div className="muted-sm"><b>返回值：</b><code>{item.returns}</code></div>
                  )}
                  {item.gotchas && (
                    <div style={{ color: 'var(--warn)', fontSize: 12 }}>注意：{item.gotchas}</div>
                  )}
                  <pre className="code-block" style={{ margin: 0, fontSize: 11.5 }}>{item.example}</pre>
                </div>
              ))}
            </div>
          ) : (
            <div className="form-grid" style={{ gap: 12 }}>
              <div className="row justify-between">
                <div className="muted-sm">选择任意标准配方一键创建可运行的任务流模板（已预置参考分辨率与子会话支持）。</div>
                <div className="row gap-6">
                  {[
                    { id: 'all', label: '全部' },
                    { id: 'blueprint', label: '蓝图配方' },
                    { id: 'script', label: 'MeoScript 配方' },
                  ].map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      className={`btn tiny ${recipeMode === b.id ? 'primary' : 'ghost'}`}
                      onClick={() => setRecipeMode(b.id)}
                    >
                      {b.label}
                    </button>
                  ))}
                </div>
              </div>

              {filteredRecipes.map((r) => (
                <div
                  key={r.id}
                  style={{
                    padding: 14,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--panel-2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div className="row justify-between gap-8">
                    <div className="row gap-8">
                      <span className={`kind-badge ${r.mode === 'script' ? 'script' : 'main'}`}>
                        {r.mode === 'script' ? 'MeoScript' : '蓝图'}
                      </span>
                      <strong style={{ fontSize: 14 }}>{r.title}</strong>
                      <code className="muted-sm">{r.id}</code>
                    </div>
                    {onCreateFromRecipe && (
                      <button
                        type="button"
                        className="btn small primary"
                        onClick={() => {
                          onClose?.();
                          onCreateFromRecipe(r.id);
                        }}
                      >
                        <Plus size={12} /> 以此配方创建
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: 12.5 }}>{r.summary}</div>
                  <div className="muted-sm"><b>适用场景：</b>{r.when_to_use}</div>
                  {r.mode === 'script' && r.template?.script && (
                    <pre className="code-block" style={{ margin: 0, maxHeight: 160, overflow: 'auto', fontSize: 11 }}>
                      {r.template.script}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
