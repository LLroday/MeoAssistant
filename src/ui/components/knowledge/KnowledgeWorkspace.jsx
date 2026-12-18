import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookMarked, Search, Plus, Lock, Unlock, CheckCircle2, AlertTriangle,
  Trash2, Save, Download, Upload, Tag, Link2, Image as ImageIcon, Camera,
  Eye, Edit3, Columns2, X, Network, GitBranch, FileSpreadsheet, Copy,
  Sparkles, ShieldAlert, Check, Ban, ExternalLink, RefreshCw,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatAgo } from '../../helpers.js';
import {
  KNOWLEDGE_CATEGORIES,
  KNOWLEDGE_CATEGORY_MAP,
  KNOWLEDGE_VERIFICATIONS,
  KNOWLEDGE_VERIFICATION_MAP,
  MarkdownView,
  isItemCorrupted,
} from './knowledgeMeta.jsx';

function emptyDraft(overrides = {}) {
  return {
    id: '',
    title: overrides.title || '',
    category: overrides.category || 'mechanics',
    verification: overrides.verification || 'verified_user',
    locked: Boolean(overrides.locked),
    source: overrides.source || 'user',
    evidence: overrides.evidence || '',
    detail: overrides.detail || '',
    tags: Array.isArray(overrides.tags) ? [...overrides.tags] : [],
    links: {
      screens: Array.isArray(overrides.links?.screens) ? [...overrides.links.screens] : [],
      flows: Array.isArray(overrides.links?.flows) ? [...overrides.links.flows] : [],
      assets: Array.isArray(overrides.links?.assets) ? [...overrides.links.assets] : [],
      configs: Array.isArray(overrides.links?.configs) ? [...overrides.links.configs] : [],
    },
    images: Array.isArray(overrides.images) ? [...overrides.images] : [],
    pending_proposals: [],
    revision: 0,
    updated_at: '',
  };
}

function itemToDraft(item) {
  if (!item) return emptyDraft();
  return {
    id: item.id || '',
    title: item.title || '',
    category: item.category || 'mechanics',
    verification: item.verification || 'hypothesis',
    locked: Boolean(item.locked),
    source: item.source || 'agent',
    evidence: item.evidence || '',
    detail: item.detail || '',
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    links: {
      screens: Array.isArray(item.links?.screens) ? [...item.links.screens] : [],
      flows: Array.isArray(item.links?.flows) ? [...item.links.flows] : [],
      assets: Array.isArray(item.links?.assets) ? [...item.links.assets] : [],
      configs: Array.isArray(item.links?.configs) ? [...item.links.configs] : [],
    },
    images: Array.isArray(item.images) ? [...item.images] : [],
    pending_proposals: Array.isArray(item.pending_proposals) ? item.pending_proposals : [],
    revision: item.revision || 1,
    updated_at: item.updated_at || '',
  };
}

function sameDraft(a, b) {
  if (!a || !b) return false;
  return JSON.stringify({
    id: a.id,
    title: a.title,
    category: a.category,
    verification: a.verification,
    locked: a.locked,
    evidence: a.evidence,
    detail: a.detail,
    tags: a.tags,
    links: a.links,
    images: a.images,
  }) === JSON.stringify({
    id: b.id,
    title: b.title,
    category: b.category,
    verification: b.verification,
    locked: b.locked,
    evidence: b.evidence,
    detail: b.detail,
    tags: b.tags,
    links: b.links,
    images: b.images,
  });
}

export default function KnowledgeWorkspace({
  projects = [],
  selectedProjectId = 'global',
  onSelectProject,
  focusRequest = null,
  onClearFocusRequest,
  onOpenUiGraph,
  onOpenFlow,
  onLibraryRefresh,
  toast,
}) {
  const [projectId, setProjectId] = useState(selectedProjectId || 'global');
  const [items, setItems] = useState([]);
  const [health, setHealth] = useState(null);
  const [allTags, setAllTags] = useState([]);
  const [resources, setResources] = useState({ screens: [], flows: [], assets: [], configs: [] });
  const [loading, setLoading] = useState(false);

  // Filters & search
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [viewFilter, setViewFilter] = useState('all'); // 'all' | 'verified' | 'hypothesis' | 'proposals' | 'locked' | 'issues'
  const [catFilter, setCatFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');

  // Active editor state
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState(null);
  const [savedSnapshot, setSavedSnapshot] = useState(null);
  const [viewMode, setViewMode] = useState('split'); // 'edit' | 'split' | 'preview'
  const [saving, setSaving] = useState(false);
  const [uploadingImg, setUploadingImg] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [linkPickerTab, setLinkPickerTab] = useState(''); // '' | 'screens' | 'flows' | 'assets' | 'configs'
  const [linkSearch, setLinkSearch] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Modals
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importMode, setImportMode] = useState('merge');
  const [importing, setImporting] = useState(false);
  const [lightboxImg, setLightboxImg] = useState(null);
  const [configPreview, setConfigPreview] = useState(null);

  const fileInputRef = useRef(null);
  const mdFileInputRef = useRef(null);

  useEffect(() => {
    if (selectedProjectId && selectedProjectId !== projectId && !focusRequest?.projectId) {
      setProjectId(selectedProjectId);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(searchInput.trim()), 180);
    return () => clearTimeout(t);
  }, [searchInput]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === projectId) || projects[0] || null,
    [projects, projectId],
  );

  const loadKnowledge = useCallback(async (pid = projectId, q = debouncedQuery) => {
    if (!pid) return;
    setLoading(true);
    try {
      const params = {};
      if (q) params.q = q;
      if (catFilter) params.category = catFilter;
      if (tagFilter) params.tag = tagFilter;
      if (viewFilter === 'verified') params.verification = 'verified';
      else if (viewFilter === 'hypothesis') params.verification = 'hypothesis';
      else if (viewFilter === 'proposals') params.has_proposals = true;
      else if (viewFilter === 'locked') params.locked = true;
      else if (viewFilter === 'issues') params.only_issues = true;

      const res = await api.projectKnowledge(pid, params);
      const list = Array.isArray(res?.knowledge) ? res.knowledge : [];
      setItems(list);
      if (res?.health) setHealth(res.health);
      if (Array.isArray(res?.tags)) setAllTags(res.tags);
      return list;
    } catch (e) {
      toast?.(`加载知识库失败：${e.message || e}`, 'error');
      return [];
    } finally {
      setLoading(false);
    }
  }, [projectId, debouncedQuery, catFilter, tagFilter, viewFilter, toast]);

  const loadResources = useCallback(async (pid = projectId) => {
    if (!pid) return;
    try {
      const res = await api.projectKnowledgeResources(pid);
      setResources({
        screens: res?.screens || [],
        flows: res?.flows || [],
        assets: res?.assets || [],
        configs: res?.configs || [],
      });
    } catch {
      setResources({ screens: [], flows: [], assets: [], configs: [] });
    }
  }, [projectId]);

  useEffect(() => {
    void loadKnowledge(projectId, debouncedQuery);
  }, [projectId, debouncedQuery, catFilter, tagFilter, viewFilter, loadKnowledge]);

  useEffect(() => {
    void loadResources(projectId);
  }, [projectId, loadResources]);

  // Handle cross-module focusRequest (jump to item or create pre-linked draft)
  useEffect(() => {
    if (!focusRequest) return;
    const targetPid = focusRequest.projectId || projectId;
    if (targetPid && targetPid !== projectId) {
      setProjectId(targetPid);
    }
    if (focusRequest.createDraft) {
      const d = emptyDraft(focusRequest.createDraft);
      setSelectedId('__new__');
      setDraft(d);
      setSavedSnapshot(null);
      setViewMode('edit');
      onClearFocusRequest?.();
      return;
    }
    if (focusRequest.itemId) {
      (async () => {
        try {
          const res = await api.projectKnowledgeItem(targetPid, focusRequest.itemId);
          if (res?.item) {
            const d = itemToDraft(res.item);
            setSelectedId(res.item.id);
            setDraft(d);
            setSavedSnapshot(d);
            setConfirmDelete(false);
          }
        } catch { /* ignore */ }
        onClearFocusRequest?.();
      })();
    }
  }, [focusRequest, projectId, onClearFocusRequest]);

  // Auto-select first entry when list updates and nothing selected
  useEffect(() => {
    if (selectedId === '__new__') return;
    if (selectedId) {
      const found = items.find((it) => it.id === selectedId);
      if (found && (!draft || sameDraft(draft, savedSnapshot))) {
        const nextD = itemToDraft(found);
        setDraft(nextD);
        setSavedSnapshot(nextD);
      }
      return;
    }
    if (items.length > 0 && !draft) {
      const first = itemToDraft(items[0]);
      setSelectedId(items[0].id);
      setDraft(first);
      setSavedSnapshot(first);
    }
  }, [items, selectedId]);

  const dirty = useMemo(() => {
    if (!draft) return false;
    if (!draft.id) return Boolean(draft.title.trim() || draft.detail.trim());
    return !sameDraft(draft, savedSnapshot);
  }, [draft, savedSnapshot]);

  const handleSelectItem = (item) => {
    if (dirty && !window.confirm('当前条目有未保存修改，确定放弃并切换吗？')) return;
    const d = itemToDraft(item);
    setSelectedId(item.id);
    setDraft(d);
    setSavedSnapshot(d);
    setConfirmDelete(false);
    setLinkPickerTab('');
  };

  const handleCreateNew = () => {
    if (dirty && !window.confirm('当前条目有未保存修改，确定放弃并新建吗？')) return;
    const d = emptyDraft({ category: catFilter || 'mechanics' });
    setSelectedId('__new__');
    setDraft(d);
    setSavedSnapshot(null);
    setConfirmDelete(false);
    if (viewMode === 'preview') setViewMode('split');
  };

  const handleSave = useCallback(async (overridePatch = null) => {
    if (!draft) return;
    const next = overridePatch ? { ...draft, ...overridePatch } : draft;
    if (!next.title.trim() && !next.detail.trim()) {
      toast?.('标题和正文不能同时为空', 'warn');
      return;
    }
    setSaving(true);
    try {
      const res = await api.upsertProjectKnowledge(projectId, {
        id: next.id || '',
        title: next.title.trim(),
        detail: next.detail,
        category: next.category,
        verification: next.verification,
        locked: Boolean(next.locked),
        evidence: next.evidence,
        tags: next.tags,
        links: next.links,
        images: next.images,
        source: next.id ? next.source : 'user',
        actor: 'user',
      });
      const savedItem = res?.item;
      if (savedItem) {
        const d = itemToDraft(savedItem);
        setSelectedId(savedItem.id);
        setDraft(d);
        setSavedSnapshot(d);
      }
      if (res?.potential_conflicts?.length) {
        toast?.(`已保存（检测到 ${res.potential_conflicts.length} 条主题相似条目，请注意核对去重）`, 'info');
      } else {
        toast?.(next.id ? '知识条目已保存' : '已新增项目知识', 'success');
      }
      await loadKnowledge(projectId, debouncedQuery);
      onLibraryRefresh?.();
    } catch (e) {
      toast?.(`保存失败：${e.message || e}`, 'error');
    } finally {
      setSaving(false);
    }
  }, [draft, projectId, debouncedQuery, loadKnowledge, onLibraryRefresh, toast]);

  // Ctrl+S shortcut
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleSave]);

  const handleDelete = async () => {
    if (!draft?.id) {
      setSelectedId('');
      setDraft(null);
      setSavedSnapshot(null);
      return;
    }
    try {
      await api.deleteProjectKnowledge(projectId, draft.id);
      toast?.('已删除该知识条目', 'success');
      setSelectedId('');
      setDraft(null);
      setSavedSnapshot(null);
      setConfirmDelete(false);
      await loadKnowledge(projectId, debouncedQuery);
      onLibraryRefresh?.();
    } catch (e) {
      toast?.(`删除失败：${e.message || e}`, 'error');
    }
  };

  const handleResolveProposal = async (proposalId, action) => {
    if (!draft?.id) return;
    try {
      const res = await api.resolveKnowledgeProposal(projectId, draft.id, proposalId, action);
      if (res?.item) {
        const d = itemToDraft(res.item);
        setDraft(d);
        setSavedSnapshot(d);
      }
      toast?.(action === 'accept' ? '已采纳 Agent 修订并升级为用户确认' : '已驳回该条修订建议', 'success');
      await loadKnowledge(projectId, debouncedQuery);
      onLibraryRefresh?.();
    } catch (e) {
      toast?.(`处理修订建议失败：${e.message || e}`, 'error');
    }
  };

  const addTag = (raw) => {
    const clean = String(raw || '').trim().replace(/^#+/, '').slice(0, 32);
    if (!clean || !draft) return;
    if (draft.tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      setTagDraft('');
      return;
    }
    setDraft((p) => ({ ...p, tags: [...(p.tags || []), clean].slice(0, 24) }));
    setTagDraft('');
  };

  const removeTag = (tag) => {
    setDraft((p) => ({ ...p, tags: (p.tags || []).filter((t) => t !== tag) }));
  };

  const toggleLink = (kind, val) => {
    setDraft((p) => {
      const cur = Array.isArray(p.links?.[kind]) ? p.links[kind] : [];
      const exists = cur.includes(val);
      const nextList = exists ? cur.filter((x) => x !== val) : [...cur, val];
      return { ...p, links: { ...(p.links || {}), [kind]: nextList } };
    });
  };

  const handleUploadImageFile = async (file) => {
    if (!file || !draft) return;
    setUploadingImg(true);
    try {
      const res = await api.uploadKnowledgeMedia(projectId, file, file.name || '');
      if (res?.media) {
        setDraft((p) => ({
          ...p,
          images: [...(p.images || []), { id: res.media.id, url: res.media.url, caption: res.media.caption || '' }],
        }));
        toast?.('已附加证据截图（记得保存）', 'success');
      }
    } catch (e) {
      toast?.(`上传截图失败：${e.message || e}`, 'error');
    } finally {
      setUploadingImg(false);
    }
  };

  const handlePasteInEditor = async (e) => {
    const clipItems = Array.from(e.clipboardData?.items || []);
    const imgItem = clipItems.find((it) => it.type && it.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (file) await handleUploadImageFile(file);
  };

  const handleCaptureWindowImage = async () => {
    if (!draft) return;
    setUploadingImg(true);
    try {
      const res = await api.capture({ window_title: activeProject?.window_title || '', full: false });
      const cap = res?.capture;
      if (cap?.url) {
        setDraft((p) => ({
          ...p,
          images: [...(p.images || []), { id: `cap_${Date.now()}`, url: cap.url, caption: res?.window?.title || '实机截图' }],
        }));
        toast?.('已截取窗口画面并附为证据图（记得保存）', 'success');
      }
    } catch (e) {
      toast?.(`抓图失败：${e.message || e}`, 'error');
    } finally {
      setUploadingImg(false);
    }
  };

  const handleExportMd = async () => {
    try {
      const res = await api.exportKnowledgeMarkdown(projectId);
      const blob = new Blob([res?.markdown || ''], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res?.filename || `${projectId}_knowledge.md`;
      a.click();
      URL.revokeObjectURL(url);
      toast?.(`已导出 ${res?.filename || '知识库.md'}`, 'success');
    } catch (e) {
      toast?.(`导出失败：${e.message || e}`, 'error');
    }
  };

  const handleImportMd = async () => {
    if (!importText.trim()) {
      toast?.('请先粘贴或选择 Markdown 文件', 'warn');
      return;
    }
    setImporting(true);
    try {
      const res = await api.importKnowledgeMarkdown(projectId, {
        markdown: importText,
        mode: importMode,
      });
      toast?.(`导入完成：新增 ${res.imported || 0} 条，更新 ${res.updated || 0} 条`, 'success');
      setImportModalOpen(false);
      setImportText('');
      await loadKnowledge(projectId, debouncedQuery);
      onLibraryRefresh?.();
    } catch (e) {
      toast?.(`导入失败：${e.message || e}`, 'error');
    } finally {
      setImporting(false);
    }
  };

  const handleOpenLinkedScreen = (ref) => {
    const s = String(ref || '');
    const idx = s.indexOf(':');
    const graphId = idx >= 0 ? s.slice(0, idx) : 'default';
    const screenId = idx >= 0 ? s.slice(idx + 1) : s;
    const meta = resources.screens.find((sc) => sc.ref === s || sc.screen_id === screenId);
    onOpenUiGraph?.({
      project: meta?.graph_project || projectId,
      graphId: meta?.graph_id || graphId,
      screenId,
    });
  };

  const handleOpenConfigPreview = async (name) => {
    try {
      const res = await api.projectKnowledgeConfigPreview(projectId, name);
      setConfigPreview(res);
    } catch (e) {
      toast?.(`读取配置表失败：${e.message || e}`, 'error');
    }
  };

  const screenByRef = useMemo(() => {
    const map = new Map();
    for (const s of resources.screens) {
      map.set(s.ref, s);
      if (!map.has(s.screen_id)) map.set(s.screen_id, s);
    }
    return map;
  }, [resources.screens]);

  const flowById = useMemo(
    () => new Map(resources.flows.map((f) => [f.id, f])),
    [resources.flows],
  );

  const assetByName = useMemo(
    () => new Map(resources.assets.map((a) => [a.name, a])),
    [resources.assets],
  );

  const issueCount = (health?.hypothesis_count || 0) + (health?.pending_proposals_count || 0) + (health?.corrupted_count || 0);

  return (
    <div className="kn-workspace">
      {/* Top Hero Header */}
      <div className="kn-hero">
        <div className="kn-hero-left">
          <div className="kn-hero-icon"><BookMarked size={20} /></div>
          <div className="kn-hero-title-wrap">
            <div className="row gap-8">
              <h2>项目知识库中心</h2>
              <select
                className="input kn-proj-select"
                value={projectId}
                onChange={(e) => {
                  const nextPid = e.target.value;
                  setProjectId(nextPid);
                  onSelectProject?.(nextPid);
                  setSelectedId('');
                  setDraft(null);
                  setSavedSnapshot(null);
                  setTagFilter('');
                }}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.knowledge_count ?? 0})
                  </option>
                ))}
              </select>
            </div>
            <div className="kn-hero-sub">
              人机并行单一事实源 · BM25 精准检索 · 用户锁定防覆盖 · 与界面图 / 任务流 / 配置表双向联动
            </div>
          </div>
        </div>

        <div className="kn-hero-stats">
          <span className="kn-stat-pill">共 <strong>{health?.total ?? items.length}</strong> 条</span>
          <span className="kn-stat-pill ok">已证实 <strong>{health?.verified_count ?? 0}</strong></span>
          {(health?.hypothesis_count ?? 0) > 0 && (
            <button type="button" className="kn-stat-pill warn clickable" onClick={() => setViewFilter('hypothesis')}>
              待核实 <strong>{health.hypothesis_count}</strong>
            </button>
          )}
          {(health?.pending_proposals_count ?? 0) > 0 && (
            <button type="button" className="kn-stat-pill accent clickable" onClick={() => setViewFilter('proposals')}>
              待审修订 <strong>{health.pending_proposals_count}</strong>
            </button>
          )}
          {(health?.corrupted_count ?? 0) > 0 && (
            <button type="button" className="kn-stat-pill danger clickable" onClick={() => setViewFilter('issues')}>
              异常乱码 <strong>{health.corrupted_count}</strong>
            </button>
          )}
        </div>

        <div className="kn-hero-actions">
          <button type="button" className="btn small" onClick={() => setImportModalOpen(true)} title="导入 Markdown 笔记">
            <Upload size={13} /> 导入 MD
          </button>
          <button type="button" className="btn small" onClick={handleExportMd} title="导出为 Markdown 文件">
            <Download size={13} /> 导出 MD
          </button>
          <button type="button" className="btn small primary" onClick={handleCreateNew}>
            <Plus size={14} /> 新建知识
          </button>
        </div>
      </div>

      {/* Main Dual-Pane Body */}
      <div className="kn-body">
        {/* Left: Search, Filter & Entry List */}
        <div className="kn-sidebar">
          <div className="kn-search-box">
            <Search size={14} className="muted-icon" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="BM25 精准检索：关键词、按键、BOSS、坐标…"
            />
            {searchInput && (
              <button type="button" className="icon-btn tiny" onClick={() => setSearchInput('')} title="清空搜索">
                <X size={12} />
              </button>
            )}
            <button type="button" className="icon-btn tiny" onClick={() => void loadKnowledge(projectId, debouncedQuery)} title="刷新">
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
            </button>
          </div>

          <div className="kn-view-tabs">
            {[
              { id: 'all', label: '全部' },
              { id: 'verified', label: '已证实' },
              { id: 'hypothesis', label: `待核实${health?.hypothesis_count ? ` (${health.hypothesis_count})` : ''}` },
              { id: 'proposals', label: `待审${health?.pending_proposals_count ? ` (${health.pending_proposals_count})` : ''}` },
              { id: 'locked', label: `已锁${health?.locked_count ? ` (${health.locked_count})` : ''}` },
              { id: 'issues', label: `体检${issueCount ? ` (${issueCount})` : ''}` },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                className={`kn-view-tab ${viewFilter === t.id ? 'active' : ''}`}
                onClick={() => setViewFilter(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="kn-cat-strip">
            <button
              type="button"
              className={`kn-cat-chip ${!catFilter ? 'active' : ''}`}
              onClick={() => setCatFilter('')}
            >
              全部分类
            </button>
            {KNOWLEDGE_CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`kn-cat-chip ${catFilter === c.id ? 'active' : ''}`}
                onClick={() => setCatFilter((cur) => (cur === c.id ? '' : c.id))}
              >
                {c.label}
              </button>
            ))}
          </div>

          {allTags.length > 0 && (
            <div className="kn-tag-strip">
              <Tag size={11} className="muted-icon" />
              {tagFilter && (
                <button type="button" className="kn-tag-pill active" onClick={() => setTagFilter('')}>
                  #{tagFilter} ×
                </button>
              )}
              {allTags.slice(0, 12).filter((t) => t.tag !== tagFilter).map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  className="kn-tag-pill"
                  onClick={() => setTagFilter(t.tag)}
                >
                  #{t.tag} <span className="kn-tag-cnt">{t.count}</span>
                </button>
              ))}
            </div>
          )}

          <div className="kn-list">
            {items.length === 0 ? (
              <div className="kn-empty-list">
                {loading ? '正在检索知识库…' : (debouncedQuery ? '没有匹配的知识条目，换个关键词试试' : '当前筛选下暂无知识条目')}
              </div>
            ) : items.map((it) => {
              const cat = KNOWLEDGE_CATEGORY_MAP[it.category] || { label: it.category, tone: 'blue' };
              const ver = KNOWLEDGE_VERIFICATION_MAP[it.verification] || KNOWLEDGE_VERIFICATION_MAP.hypothesis;
              const corrupted = isItemCorrupted(it);
              const linkCount = (it.links?.screens?.length || 0)
                + (it.links?.flows?.length || 0)
                + (it.links?.assets?.length || 0)
                + (it.links?.configs?.length || 0);
              const active = selectedId === it.id;
              return (
                <div
                  key={it.id}
                  className={`kn-card ${active ? 'active' : ''} ${corrupted ? 'corrupted' : ''}`}
                  onClick={() => handleSelectItem(it)}
                >
                  <div className="kn-card-top">
                    <span className={`kn-badge cat-${cat.tone}`}>{cat.label}</span>
                    <span className={`kn-badge ver-${ver.tone}`}>{ver.short}</span>
                    {it.locked && <span className="kn-badge lock" title="用户已锁定，Agent 不可静默覆盖"><Lock size={10} /> 锁</span>}
                    {it.pending_proposals?.length > 0 && (
                      <span className="kn-badge proposal"><Sparkles size={10} /> {it.pending_proposals.length} 待审</span>
                    )}
                    {corrupted && <span className="kn-badge danger"><AlertTriangle size={10} /> 乱码</span>}
                    {debouncedQuery && typeof it.score === 'number' && (
                      <span className="kn-score">{it.score.toFixed(1)}</span>
                    )}
                  </div>
                  <div className="kn-card-title">{it.title}</div>
                  <div className="kn-card-preview">
                    {it.snippet || String(it.detail || '').replace(/\s+/g, ' ').slice(0, 96)}
                  </div>
                  <div className="kn-card-foot">
                    <div className="kn-card-tags">
                      {(it.tags || []).slice(0, 3).map((t) => (
                        <span key={t} className="kn-mini-tag">#{t}</span>
                      ))}
                      {linkCount > 0 && (
                        <span className="kn-mini-link"><Link2 size={10} /> {linkCount}</span>
                      )}
                      {(it.images?.length || 0) > 0 && (
                        <span className="kn-mini-link"><ImageIcon size={10} /> {it.images.length}</span>
                      )}
                    </div>
                    <span className="kn-card-time">{formatAgo(it.updated_at)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Dual-Mode Editor & Reader */}
        <div className="kn-editor-pane">
          {!draft ? (
            <div className="kn-empty-editor">
              <BookMarked size={36} className="muted-icon" />
              <h3>选择左侧条目查看编辑，或新建一条项目知识</h3>
              <p>这里沉淀的所有规则、坐标、踩坑与截图都会与 Agent 的 BM25 检索实时同步。</p>
              <button type="button" className="btn primary" onClick={handleCreateNew}>
                <Plus size={14} /> 新建项目知识
              </button>
            </div>
          ) : (
            <>
              {/* Sticky Top Action Bar */}
              <div className="kn-ed-header">
                <input
                  className="kn-ed-title-input"
                  value={draft.title}
                  onChange={(e) => setDraft((p) => ({ ...p, title: e.target.value }))}
                  placeholder="输入简洁清晰的机制标题（建议 8~28 字）…"
                />
                <div className="kn-ed-toolbar">
                  <div className="kn-seg-switch">
                    <button type="button" className={viewMode === 'edit' ? 'active' : ''} onClick={() => setViewMode('edit')} title="纯编辑">
                      <Edit3 size={12} /> 编辑
                    </button>
                    <button type="button" className={viewMode === 'split' ? 'active' : ''} onClick={() => setViewMode('split')} title="左右分屏">
                      <Columns2 size={12} /> 分屏
                    </button>
                    <button type="button" className={viewMode === 'preview' ? 'active' : ''} onClick={() => setViewMode('preview')} title="纯阅读预览">
                      <Eye size={12} /> 预览
                    </button>
                  </div>

                  {draft.verification === 'hypothesis' && (
                    <button
                      type="button"
                      className="btn small kn-verify-btn"
                      disabled={saving}
                      onClick={() => void handleSave({ verification: 'verified_user' })}
                      title="确认该条假设为真实有效机制并保存"
                    >
                      <CheckCircle2 size={13} /> 确认有效
                    </button>
                  )}

                  <button
                    type="button"
                    className={`btn small ${draft.locked ? 'kn-lock-active' : ''}`}
                    onClick={() => setDraft((p) => ({ ...p, locked: !p.locked }))}
                    title={draft.locked
                      ? '已锁定：Agent 只能阅读或提交待审修订建议，无法静默覆盖'
                      : '未锁定：点击锁定保护此条目不被 Agent 静默改写'}
                  >
                    {draft.locked ? <Lock size={13} /> : <Unlock size={13} />}
                    {draft.locked ? '已锁定' : '未锁定'}
                  </button>

                  <button
                    type="button"
                    className={`btn small primary ${dirty ? 'pulse-save' : ''}`}
                    disabled={saving}
                    onClick={() => void handleSave()}
                    title="保存修改 (Ctrl+S)"
                  >
                    <Save size={13} /> {saving ? '保存中…' : (dirty ? '保存*' : '保存')}
                  </button>

                  {confirmDelete ? (
                    <div className="row gap-4">
                      <button type="button" className="btn small danger" onClick={() => void handleDelete()}>确认删除</button>
                      <button type="button" className="btn small" onClick={() => setConfirmDelete(false)}>取消</button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="icon-btn danger"
                      onClick={() => (draft.id ? setConfirmDelete(true) : void handleDelete())}
                      title="删除条目"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable Content */}
              <div className="kn-ed-scroll">
                {/* Pending Agent Revision Proposals (Human-Sovereignty Lock Guard) */}
                {Array.isArray(draft.pending_proposals) && draft.pending_proposals.length > 0 && (
                  <div className="kn-proposals-box">
                    <div className="kn-proposals-head">
                      <ShieldAlert size={15} />
                      <strong>Agent 修订建议 ({draft.pending_proposals.length})</strong>
                      <span>该条目已锁定，Agent 发现了新情况但未覆写原文，请审阅后决定是否采纳：</span>
                    </div>
                    {draft.pending_proposals.map((prop) => (
                      <div key={prop.id} className="kn-proposal-card">
                        <div className="kn-proposal-meta">
                          <span className="kn-badge proposal">{prop.source || 'agent'}</span>
                          <span>{formatAgo(prop.created_at)}</span>
                          {prop.reason && <span className="kn-proposal-reason">原因：{prop.reason}</span>}
                          <div className="kn-proposal-actions">
                            <button type="button" className="btn tiny primary" onClick={() => void handleResolveProposal(prop.id, 'accept')}>
                              <Check size={12} /> 采纳修订
                            </button>
                            <button type="button" className="btn tiny" onClick={() => void handleResolveProposal(prop.id, 'reject')}>
                              <Ban size={12} /> 驳回
                            </button>
                          </div>
                        </div>
                        {prop.title && prop.title !== draft.title && (
                          <div className="kn-proposal-title">建议标题：{prop.title}</div>
                        )}
                        {prop.evidence && (
                          <div className="kn-proposal-ev">依据：{prop.evidence}</div>
                        )}
                        <pre className="kn-proposal-detail">{prop.detail}</pre>
                      </div>
                    ))}
                  </div>
                )}

                {/* Metadata Controls */}
                <div className="kn-meta-grid">
                  <label className="kn-field">
                    <span>分类</span>
                    <select
                      className="input"
                      value={draft.category}
                      onChange={(e) => setDraft((p) => ({ ...p, category: e.target.value }))}
                    >
                      {KNOWLEDGE_CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </select>
                  </label>
                  <label className="kn-field">
                    <span>可信度等级</span>
                    <select
                      className="input"
                      value={draft.verification}
                      onChange={(e) => setDraft((p) => ({ ...p, verification: e.target.value }))}
                    >
                      {KNOWLEDGE_VERIFICATIONS.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                    </select>
                  </label>
                  <label className="kn-field kn-field-wide">
                    <span>验证依据（实测记录 / 截图名 / 官方说明）</span>
                    <input
                      className="input"
                      value={draft.evidence}
                      onChange={(e) => setDraft((p) => ({ ...p, evidence: e.target.value }))}
                      placeholder="例如：实机运行 run_xxx 截图复核 / 用户实机确认"
                    />
                  </label>
                </div>

                {/* Tags & ID Strip */}
                <div className="kn-tags-editor">
                  <span className="kn-sub-label"><Tag size={12} /> 标签</span>
                  <div className="kn-tags-wrap">
                    {(draft.tags || []).map((t) => (
                      <span key={t} className="kn-ed-tag">
                        #{t}
                        <button type="button" onClick={() => removeTag(t)}><X size={10} /></button>
                      </span>
                    ))}
                    <input
                      className="kn-tag-input"
                      value={tagDraft}
                      onChange={(e) => setTagDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                          e.preventDefault();
                          addTag(tagDraft);
                        }
                      }}
                      onBlur={() => { if (tagDraft.trim()) addTag(tagDraft); }}
                      placeholder="+ 输入标签按回车…"
                    />
                  </div>
                  {draft.id && (
                    <button
                      type="button"
                      className="kn-id-copy"
                      onClick={() => {
                        navigator.clipboard?.writeText(draft.id);
                        toast?.(`已复制条目 ID: ${draft.id}`, 'info');
                      }}
                      title="复制知识条目 ID"
                    >
                      <code>{draft.id}</code>
                      <span>v{draft.revision || 1}</span>
                      <Copy size={11} />
                    </button>
                  )}
                </div>

                {/* Markdown Editor / Split / Preview */}
                <div className={`kn-md-workbench mode-${viewMode}`}>
                  {(viewMode === 'edit' || viewMode === 'split') && (
                    <div className="kn-md-col">
                      <div className="kn-col-head">
                        <span>Markdown 正文</span>
                        <span className="muted-sm">支持 Ctrl+V 直接粘贴截图附件 · Ctrl+S 保存</span>
                      </div>
                      <textarea
                        className="kn-md-textarea"
                        value={draft.detail}
                        onChange={(e) => setDraft((p) => ({ ...p, detail: e.target.value }))}
                        onPaste={handlePasteInEditor}
                        placeholder="写下具体机制、精确坐标/按键规则、异常踩坑以及自动化应对做法（支持标准 Markdown 标题、列表、加粗与代码块）…"
                      />
                    </div>
                  )}
                  {(viewMode === 'preview' || viewMode === 'split') && (
                    <div className="kn-md-col preview">
                      <div className="kn-col-head">
                        <span>阅读预览</span>
                        <span className="muted-sm">所见即所得</span>
                      </div>
                      <div className="kn-md-preview-box">
                        <MarkdownView text={draft.detail} onOpenImage={(img) => setLightboxImg(img)} />
                      </div>
                    </div>
                  )}
                </div>

                {/* Evidence Screenshots Strip */}
                <div className="kn-section-card">
                  <div className="kn-section-head">
                    <span className="kn-section-title"><ImageIcon size={14} /> 截图与视觉证据 ({draft.images?.length || 0})</span>
                    <div className="row gap-6">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        style={{ display: 'none' }}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleUploadImageFile(f);
                          e.target.value = '';
                        }}
                      />
                      <button
                        type="button"
                        className="btn tiny"
                        disabled={uploadingImg}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Upload size={12} /> {uploadingImg ? '上传中…' : '上传图片'}
                      </button>
                      <button
                        type="button"
                        className="btn tiny"
                        disabled={uploadingImg}
                        onClick={() => void handleCaptureWindowImage()}
                        title={`截取项目目标窗口（${activeProject?.window_title || '当前前台窗口'}）`}
                      >
                        <Camera size={12} /> 抓取游戏画面
                      </button>
                    </div>
                  </div>
                  {(draft.images?.length || 0) > 0 ? (
                    <div className="kn-img-grid">
                      {draft.images.map((img, idx) => (
                        <div key={img.id || img.url} className="kn-img-card">
                          <img
                            src={img.url}
                            alt={img.caption || `证据图 ${idx + 1}`}
                            onClick={() => setLightboxImg(img)}
                          />
                          <div className="kn-img-bar">
                            <input
                              value={img.caption || ''}
                              placeholder="补充图注…"
                              onChange={(e) => {
                                const val = e.target.value;
                                setDraft((p) => ({
                                  ...p,
                                  images: p.images.map((x, i) => (i === idx ? { ...x, caption: val } : x)),
                                }));
                              }}
                            />
                            <button
                              type="button"
                              className="icon-btn tiny danger"
                              title="移除截图"
                              onClick={() => setDraft((p) => ({ ...p, images: p.images.filter((_, i) => i !== idx) }))}
                            >
                              <X size={11} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="kn-section-empty">暂无附图，可在正文框直接 Ctrl+V 粘贴截图，或点上方按钮上传 / 抓取窗口画面。</div>
                  )}
                </div>

                {/* P3 Cross-Module Links */}
                <div className="kn-section-card">
                  <div className="kn-section-head">
                    <span className="kn-section-title"><Link2 size={14} /> 跨模块关联（界面图 / 任务流 / 素材 / 配置表）</span>
                    <div className="row gap-4">
                      {[
                        { id: 'screens', label: '+ 界面节点', icon: Network },
                        { id: 'flows', label: '+ 任务流', icon: GitBranch },
                        { id: 'assets', label: '+ 素材图', icon: ImageIcon },
                        { id: 'configs', label: '+ 配置表', icon: FileSpreadsheet },
                      ].map((btn) => {
                        const Icon = btn.icon;
                        const open = linkPickerTab === btn.id;
                        return (
                          <button
                            key={btn.id}
                            type="button"
                            className={`btn tiny ${open ? 'primary' : ''}`}
                            onClick={() => {
                              setLinkPickerTab(open ? '' : btn.id);
                              setLinkSearch('');
                            }}
                          >
                            <Icon size={11} /> {btn.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Interactive Picker Drawer */}
                  {linkPickerTab && (
                    <div className="kn-link-picker">
                      <div className="row gap-6 mb-6">
                        <input
                          className="input flex-1"
                          value={linkSearch}
                          onChange={(e) => setLinkSearch(e.target.value)}
                          placeholder="筛选要关联的节点、任务流、素材或配置表…"
                        />
                        <button type="button" className="btn tiny" onClick={() => setLinkPickerTab('')}>完成</button>
                      </div>
                      <div className="kn-link-picker-list">
                        {linkPickerTab === 'screens' && (
                          resources.screens
                            .filter((s) => !linkSearch.trim() || `${s.name} ${s.screen_id} ${s.graph_name}`.toLowerCase().includes(linkSearch.toLowerCase()))
                            .map((s) => {
                              const checked = (draft.links?.screens || []).includes(s.ref);
                              return (
                                <button
                                  key={s.ref}
                                  type="button"
                                  className={`kn-pick-item ${checked ? 'selected' : ''}`}
                                  onClick={() => toggleLink('screens', s.ref)}
                                >
                                  <Network size={12} />
                                  <span>{s.name}</span>
                                  <code>{s.screen_id}</code>
                                  <span className="kn-pick-sub">{s.graph_name}</span>
                                  {checked && <Check size={12} className="kn-pick-ok" />}
                                </button>
                              );
                            })
                        )}
                        {linkPickerTab === 'flows' && (
                          resources.flows
                            .filter((f) => !linkSearch.trim() || `${f.name} ${f.id} ${f.folder}`.toLowerCase().includes(linkSearch.toLowerCase()))
                            .map((f) => {
                              const checked = (draft.links?.flows || []).includes(f.id);
                              return (
                                <button
                                  key={f.id}
                                  type="button"
                                  className={`kn-pick-item ${checked ? 'selected' : ''}`}
                                  onClick={() => toggleLink('flows', f.id)}
                                >
                                  <GitBranch size={12} />
                                  <span>{f.name}</span>
                                  <code>{f.id}</code>
                                  {checked && <Check size={12} className="kn-pick-ok" />}
                                </button>
                              );
                            })
                        )}
                        {linkPickerTab === 'assets' && (
                          resources.assets
                            .filter((a) => !linkSearch.trim() || a.name.toLowerCase().includes(linkSearch.toLowerCase()))
                            .slice(0, 80)
                            .map((a) => {
                              const checked = (draft.links?.assets || []).includes(a.name);
                              return (
                                <button
                                  key={a.name}
                                  type="button"
                                  className={`kn-pick-item ${checked ? 'selected' : ''}`}
                                  onClick={() => toggleLink('assets', a.name)}
                                >
                                  <ImageIcon size={12} />
                                  <span>{a.name}</span>
                                  {checked && <Check size={12} className="kn-pick-ok" />}
                                </button>
                              );
                            })
                        )}
                        {linkPickerTab === 'configs' && (
                          resources.configs
                            .filter((c) => !linkSearch.trim() || c.name.toLowerCase().includes(linkSearch.toLowerCase()))
                            .map((c) => {
                              const checked = (draft.links?.configs || []).includes(c.name);
                              return (
                                <button
                                  key={c.name}
                                  type="button"
                                  className={`kn-pick-item ${checked ? 'selected' : ''}`}
                                  onClick={() => toggleLink('configs', c.name)}
                                >
                                  <FileSpreadsheet size={12} />
                                  <span>{c.name}</span>
                                  {checked && <Check size={12} className="kn-pick-ok" />}
                                </button>
                              );
                            })
                        )}
                      </div>
                    </div>
                  )}

                  {/* Attached Link Chips */}
                  <div className="kn-links-groups">
                    {(draft.links?.screens || []).map((ref) => {
                      const info = screenByRef.get(ref);
                      return (
                        <div key={`sc_${ref}`} className="kn-link-chip screen">
                          <button type="button" className="kn-link-main" onClick={() => handleOpenLinkedScreen(ref)} title="在界面图中定位该界面节点">
                            <Network size={12} />
                            <span>{info ? info.name : ref}</span>
                            <ExternalLink size={10} />
                          </button>
                          <button type="button" className="kn-link-rm" onClick={() => toggleLink('screens', ref)}><X size={10} /></button>
                        </div>
                      );
                    })}
                    {(draft.links?.flows || []).map((fid) => {
                      const info = flowById.get(fid);
                      return (
                        <div key={`fl_${fid}`} className="kn-link-chip flow">
                          <button type="button" className="kn-link-main" onClick={() => onOpenFlow?.(fid)} title="在编辑器中打开该任务流">
                            <GitBranch size={12} />
                            <span>{info ? info.name : fid}</span>
                            <ExternalLink size={10} />
                          </button>
                          <button type="button" className="kn-link-rm" onClick={() => toggleLink('flows', fid)}><X size={10} /></button>
                        </div>
                      );
                    })}
                    {(draft.links?.assets || []).map((name) => {
                      const info = assetByName.get(name);
                      return (
                        <div key={`as_${name}`} className="kn-link-chip asset">
                          <button
                            type="button"
                            className="kn-link-main"
                            onClick={() => setLightboxImg({ url: info?.url || `/media/assets/${encodeURIComponent(name)}`, caption: name })}
                            title="预览素材模板图"
                          >
                            <ImageIcon size={12} />
                            <span>{name}</span>
                          </button>
                          <button type="button" className="kn-link-rm" onClick={() => toggleLink('assets', name)}><X size={10} /></button>
                        </div>
                      );
                    })}
                    {(draft.links?.configs || []).map((name) => (
                      <div key={`cf_${name}`} className="kn-link-chip config">
                        <button type="button" className="kn-link-main" onClick={() => void handleOpenConfigPreview(name)} title="预览结构化配置表">
                          <FileSpreadsheet size={12} />
                          <span>{name}</span>
                        </button>
                        <button type="button" className="kn-link-rm" onClick={() => toggleLink('configs', name)}><X size={10} /></button>
                      </div>
                    ))}
                    {!(draft.links?.screens?.length || draft.links?.flows?.length || draft.links?.assets?.length || draft.links?.configs?.length) && (
                      <div className="kn-section-empty">尚未关联界面图节点、任务流或配置表；建立关联后，在界面图与流程检查器中将自动浮现本条目，Agent 也能按页面/任务流反查。</div>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Import Markdown Modal */}
      {importModalOpen && (
        <div className="kn-modal-mask" onClick={() => setImportModalOpen(false)}>
          <div className="kn-modal" onClick={(e) => e.stopPropagation()}>
            <div className="kn-modal-head">
              <h3>导入 Markdown 知识笔记</h3>
              <button type="button" className="icon-btn" onClick={() => setImportModalOpen(false)}><X size={15} /></button>
            </div>
            <div className="kn-modal-body">
              <div className="row justify-between gap-8 mb-8">
                <div className="row gap-8">
                  <label className="row gap-4 text-sm">
                    <input type="radio" checked={importMode === 'merge'} onChange={() => setImportMode('merge')} />
                    合并更新（按 ID / 标题匹配）
                  </label>
                  <label className="row gap-4 text-sm">
                    <input type="radio" checked={importMode === 'append'} onChange={() => setImportMode('append')} />
                    全部作为新条目追加
                  </label>
                </div>
                <input
                  ref={mdFileInputRef}
                  type="file"
                  accept=".md,.markdown,.txt"
                  style={{ display: 'none' }}
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (f) setImportText(await f.text());
                    e.target.value = '';
                  }}
                />
                <button type="button" className="btn small" onClick={() => mdFileInputRef.current?.click()}>
                  <Upload size={12} /> 选择 .md 文件
                </button>
              </div>
              <textarea
                className="kn-import-textarea"
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={'支持粘贴本引擎导出的 Markdown 或普通笔记（以 `## 标题` 分隔每条知识）…'}
              />
            </div>
            <div className="kn-modal-foot">
              <button type="button" className="btn small" onClick={() => setImportModalOpen(false)}>取消</button>
              <button type="button" className="btn small primary" disabled={importing} onClick={() => void handleImportMd()}>
                {importing ? '导入中…' : '开始导入'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Config File Preview Modal */}
      {configPreview && (
        <div className="kn-modal-mask" onClick={() => setConfigPreview(null)}>
          <div className="kn-modal wide" onClick={(e) => e.stopPropagation()}>
            <div className="kn-modal-head">
              <h3>配置表预览 · {configPreview.name}</h3>
              <button type="button" className="icon-btn" onClick={() => setConfigPreview(null)}><X size={15} /></button>
            </div>
            <div className="kn-modal-body">
              <pre className="kn-config-pre">{configPreview.content}</pre>
            </div>
          </div>
        </div>
      )}

      {/* Image Lightbox */}
      {lightboxImg && (
        <div className="kn-modal-mask" onClick={() => setLightboxImg(null)}>
          <div className="kn-lightbox" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="kn-lightbox-close" onClick={() => setLightboxImg(null)}><X size={18} /></button>
            <img src={lightboxImg.url} alt={lightboxImg.caption || '预览'} />
            {lightboxImg.caption && <div className="kn-lightbox-cap">{lightboxImg.caption}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
