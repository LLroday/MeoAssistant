import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Images, FolderOpen, Upload, Camera, Layers, Trash2, Copy, RefreshCw, Search,
  CheckCircle2, AlertTriangle, ShieldAlert, X, Eye, Map as MapIcon, Route, HardDrive,
  FileText, GitBranch, Network, BookMarked, ExternalLink, Sparkles, Info, Save,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatAgo } from '../../helpers.js';

function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const DATA_CATS = [
  { id: 'all', label: '全部数据', icon: FolderOpen },
  { id: 'maps', label: '地图与地形底图', icon: MapIcon },
  { id: 'routes', label: '路线轨迹', icon: Route },
  { id: 'runtime', label: '断点与校准缓存', icon: HardDrive },
  { id: 'reports', label: '报告与数据表', icon: FileText },
];

export default function AssetsWorkspace({
  projects = [],
  selectedProjectId = 'global',
  onSelectProject,
  onOpenCollector,
  onOpenScreenshot,
  onOpenRouteStudio,
  onOpenFlow,
  onOpenUiGraph,
  onOpenKnowledge,
  assetsVersion = 0,
  onAssetsChanged,
  toast,
}) {
  const [tab, setTab] = useState('assets'); // 'assets' | 'userdata'
  const [projectFilter, setProjectFilter] = useState(selectedProjectId || 'all');
  const [usageFilter, setUsageFilter] = useState('all'); // 'all' | 'in_use' | 'knowledge_only' | 'unused'
  const [search, setSearch] = useState('');

  // Image assets state
  const [assets, setAssets] = useState([]);
  const [summary, setSummary] = useState({ total: 0, in_use: 0, knowledge_only: 0, unused: 0, total_bytes: 0 });
  const [loadingAssets, setLoadingAssets] = useState(false);
  const [selectedName, setSelectedName] = useState('');
  const [metaProj, setMetaProj] = useState('');
  const [metaNote, setMetaNote] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);

  // User data state
  const [udCat, setUdCat] = useState('all');
  const [udFiles, setUdFiles] = useState([]);
  const [udCounts, setUdCounts] = useState({ maps: 0, routes: 0, runtime: 0, reports: 0 });
  const [udTotalBytes, setUdTotalBytes] = useState(0);
  const [udTotalAll, setUdTotalAll] = useState(0);
  const [loadingUd, setLoadingUd] = useState(false);
  const [uploadSubdir, setUploadSubdir] = useState('');

  // Modals
  const [deleteGuard, setDeleteGuard] = useState(null); // { kind: 'asset'|'userdata', target, referenced_by, message }
  const [cleanupModal, setCleanupModal] = useState(null); // { items: [...], selected: Set }
  const [cleaning, setCleaning] = useState(false);
  const [previewModal, setPreviewModal] = useState(null); // { kind: 'image'|'text'|'binary', title, url?, content?, size?, note? }
  const [pyramidOpen, setPyramidOpen] = useState(false);
  const [pyrMode, setPyrMode] = useState('source');
  const [pyrSource, setPyrSource] = useState('');
  const [pyrTilesDir, setPyrTilesDir] = useState('');
  const [pyrOutDir, setPyrOutDir] = useState('maps');
  const [pyrPrefix, setPyrPrefix] = useState('map_z7');
  const [pyrFactors, setPyrFactors] = useState('2,8');
  const [pyrCanvasSize, setPyrCanvasSize] = useState('8192');
  const [pyrTileSize, setPyrTileSize] = useState('256');
  const [pyrBusy, setPyrBusy] = useState(false);

  const fileRef = useRef(null);
  const userFileRef = useRef(null);

  useEffect(() => {
    if (selectedProjectId && projectFilter !== 'all' && projectFilter !== 'unassigned' && selectedProjectId !== projectFilter) {
      setProjectFilter(selectedProjectId);
    }
  }, [selectedProjectId]);

  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const loadAssets = useCallback(async () => {
    setLoadingAssets(true);
    try {
      const res = await api.assets({
        project: projectFilter,
        usage: usageFilter,
        q: search.trim(),
      });
      setAssets(Array.isArray(res?.assets) ? res.assets : []);
      if (res?.summary) setSummary(res.summary);
    } catch (e) {
      toast?.(`加载图片素材失败：${e.message || e}`, 'error');
    } finally {
      setLoadingAssets(false);
    }
  }, [projectFilter, usageFilter, search, toast]);

  const loadUserData = useCallback(async () => {
    setLoadingUd(true);
    try {
      const res = await api.userDataList({
        project: projectFilter,
        category: udCat,
        q: search.trim(),
      });
      setUdFiles(Array.isArray(res?.files) ? res.files : []);
      setUdTotalBytes(res?.total_bytes || 0);
      setUdTotalAll(res?.total_count ?? (res?.files?.length || 0));
      if (res?.category_counts) setUdCounts(res.category_counts);
    } catch (e) {
      toast?.(`读取沙盒数据失败：${e.message || e}`, 'error');
    } finally {
      setLoadingUd(false);
    }
  }, [projectFilter, udCat, search, toast]);

  // Load BOTH on mount / filter change / external assets_updated event so tab badges are always accurate (never stale 0)
  useEffect(() => {
    const t = setTimeout(() => {
      void loadAssets();
      void loadUserData();
    }, 120);
    return () => clearTimeout(t);
  }, [loadAssets, loadUserData, assetsVersion]);

  const selectedAsset = useMemo(
    () => assets.find((a) => a.name === selectedName) || null,
    [assets, selectedName],
  );

  useEffect(() => {
    if (selectedAsset) {
      setMetaProj(selectedAsset.project || '');
      setMetaNote(selectedAsset.note || '');
    }
  }, [selectedAsset?.name, selectedAsset?.project, selectedAsset?.note]);

  const copyText = async (text, label = '文本') => {
    try {
      await navigator.clipboard.writeText(text);
      toast?.(`已复制${label}：${text}`, 'success');
    } catch { /* ignore */ }
  };

  const handleUploadAsset = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    const targetProj = (projectFilter && projectFilter !== 'all' && projectFilter !== 'unassigned')
      ? projectFilter
      : (selectedProjectId || '');
    let ok = 0;
    for (const f of files) {
      try {
        await api.uploadAsset(f, f.name, { project: targetProj });
        ok += 1;
      } catch (err) {
        toast?.(`上传 ${f.name} 失败：${err.message}`, 'error');
      }
    }
    if (ok > 0) {
      toast?.(`已上传 ${ok} 张模板素材${targetProj ? `（归属 ${projectMap.get(targetProj)?.name || targetProj}）` : ''}`, 'success');
      await loadAssets();
      onAssetsChanged?.();
    }
  };

  const handleSaveMeta = async () => {
    if (!selectedAsset) return;
    setSavingMeta(true);
    try {
      await api.updateAssetMeta(selectedAsset.name, { project: metaProj, note: metaNote });
      toast?.('已更新素材归属与备注', 'success');
      await loadAssets();
      onAssetsChanged?.();
    } catch (e) {
      toast?.(`保存失败：${e.message || e}`, 'error');
    } finally {
      setSavingMeta(false);
    }
  };

  const handleDeleteAsset = async (asset, force = false) => {
    if (!asset) return;
    if (!force && asset.usage_status === 'in_use') {
      setDeleteGuard({
        kind: 'asset',
        target: asset.name,
        referenced_by: asset.referenced_by,
        message: `素材「${asset.name}」正在被以下任务流 / 界面图使用，直接删除会导致运行时找图失败！`,
      });
      return;
    }
    if (!force && !window.confirm(`确定删除未引用素材「${asset.name}」？`)) return;
    try {
      await api.deleteAsset(asset.name, force);
      toast?.(`已删除素材 ${asset.name}`, 'info');
      setDeleteGuard(null);
      if (selectedName === asset.name) setSelectedName('');
      await loadAssets();
      onAssetsChanged?.();
    } catch (err) {
      if (err.status === 409 && err.data?.in_use) {
        setDeleteGuard({
          kind: 'asset',
          target: asset.name,
          referenced_by: err.data.referenced_by,
          message: err.message,
        });
      } else {
        toast?.(`删除失败：${err.message || err}`, 'error');
      }
    }
  };

  const openCleanupUnused = async () => {
    try {
      const res = await api.assets({ project: projectFilter, usage: 'unused' });
      const unusedList = Array.isArray(res?.assets) ? res.assets : [];
      if (unusedList.length === 0) {
        toast?.('当前视图下没有未引用的闲置图片素材', 'info');
        return;
      }
      setCleanupModal({
        items: unusedList,
        selected: new Set(unusedList.map((a) => a.name)),
      });
    } catch (e) {
      toast?.(`检查未引用素材失败：${e.message}`, 'error');
    }
  };

  const runCleanupUnused = async () => {
    if (!cleanupModal) return;
    const names = [...cleanupModal.selected];
    if (!names.length) {
      toast?.('请至少勾选 1 项要清理的素材', 'warn');
      return;
    }
    setCleaning(true);
    try {
      const res = await api.cleanupUnusedAssets({ names });
      const delCnt = res?.deleted?.length || 0;
      const skipCnt = res?.skipped_in_use?.length || 0;
      toast?.(`已安全清理 ${delCnt} 张未引用素材${skipCnt ? `（自动保护跳过 ${skipCnt} 张使用中素材）` : ''}`, 'success');
      setCleanupModal(null);
      if (names.includes(selectedName)) setSelectedName('');
      await loadAssets();
      onAssetsChanged?.();
    } catch (e) {
      toast?.(`清理失败：${e.message || e}`, 'error');
    } finally {
      setCleaning(false);
    }
  };

  const handleUploadUserFiles = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    const prefix = uploadSubdir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
    let ok = 0;
    for (const f of files) {
      const targetPath = prefix ? `${prefix}/${f.name}` : f.name;
      try {
        await api.uploadUserDataFile(f, targetPath);
        ok += 1;
      } catch (err) {
        toast?.(`上传 ${f.name} 失败：${err.message}`, 'error');
      }
    }
    if (ok > 0) {
      toast?.(`已上传 ${ok} 个数据文件到 data/user-data/${prefix ? `${prefix}/` : ''}`, 'success');
      await loadUserData();
    }
  };

  const handlePreviewUserFile = async (f) => {
    try {
      const res = await api.userDataPreview(f.path);
      setPreviewModal({
        kind: res.kind,
        title: f.path,
        url: res.url || f.preview_url,
        content: res.content,
        size: res.size ?? f.size,
        note: res.note,
      });
    } catch (e) {
      toast?.(`预览失败：${e.message || e}`, 'error');
    }
  };

  const handleDeleteUserFile = async (f, force = false) => {
    if (!force && f.in_use) {
      setDeleteGuard({
        kind: 'userdata',
        target: f.path,
        referenced_by: { flows: f.referenced_by || [], screens: [], knowledge: [] },
        message: `数据文件「${f.path}」正在被 ${f.referenced_by?.length || 1} 个任务流引用，直接删除可能导致地图定位或流程加载失败！`,
      });
      return;
    }
    if (!force && !window.confirm(`确定删除沙盒数据文件「${f.path}」？`)) return;
    try {
      await api.deleteUserDataFile(f.path, force);
      toast?.(`已删除 ${f.path}`, 'info');
      setDeleteGuard(null);
      await loadUserData();
    } catch (err) {
      if (err.status === 409 && err.data?.in_use) {
        setDeleteGuard({
          kind: 'userdata',
          target: f.path,
          referenced_by: { flows: err.data.referenced_by || [], screens: [], knowledge: [] },
          message: err.message,
        });
      } else {
        toast?.(`删除失败：${err.message || err}`, 'error');
      }
    }
  };

  const runBuildPyramid = async () => {
    const factors = pyrFactors.split(/[,;\s]+/).map((s) => Number(s)).filter((n) => Number.isFinite(n) && n >= 1);
    if (!factors.length) { toast?.('请输入有效的缩放倍率，如 2,8', 'warn'); return; }
    if (pyrMode === 'source' && !pyrSource.trim()) { toast?.('请选择或输入源大图路径', 'warn'); return; }
    if (pyrMode === 'tiles' && !pyrTilesDir.trim()) { toast?.('请输入瓦片目录路径', 'warn'); return; }
    setPyrBusy(true);
    try {
      const payload = {
        output_dir: pyrOutDir.trim() || 'maps',
        prefix: pyrPrefix.trim() || 'map',
        factors,
      };
      if (pyrMode === 'source') payload.source_path = pyrSource.trim();
      else {
        payload.tiles_dir = pyrTilesDir.trim();
        payload.canvas_size = Number(pyrCanvasSize) || 8192;
        payload.tile_size = Number(pyrTileSize) || 256;
      }
      const res = await api.buildMapPyramid(payload);
      const outStr = (res.outputs || []).map((o) => `${o.filename} (${o.width}×${o.height})`).join('、');
      toast?.(`地图金字塔构建完成：${outStr}`, 'success');
      setPyramidOpen(false);
      await loadUserData();
    } catch (e) {
      toast?.(`金字塔构建失败：${e.message || e}`, 'error');
    } finally {
      setPyrBusy(false);
    }
  };

  const imageUdFiles = useMemo(() => udFiles.filter((f) => f.is_image), [udFiles]);
  const visibleUnusedCount = useMemo(() => assets.filter((a) => a.usage_status === 'unused').length, [assets]);
  const udScopeTotal = (udCounts.maps || 0) + (udCounts.routes || 0) + (udCounts.runtime || 0) + (udCounts.reports || 0);

  return (
    <div className="aw-workspace">
      {/* Top Hero Header */}
      <div className="aw-hero">
        <div className="aw-hero-left">
          <div className="aw-hero-icon"><Images size={20} /></div>
          <div className="min-w-0">
            <div className="row gap-8">
              <h2>素材与数据中心</h2>
              <select
                className="input aw-proj-select"
                value={projectFilter}
                onChange={(e) => {
                  const val = e.target.value;
                  setProjectFilter(val);
                  if (val !== 'all' && val !== 'unassigned') onSelectProject?.(val);
                  setSelectedName('');
                }}
              >
                <option value="all">全部项目 ({summary.total})</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
                <option value="unassigned">未归类素材</option>
              </select>
            </div>
            <div className="aw-hero-sub">
              按项目隔离管理找图模板（data/assets）与大地图/路线/运行断点数据（data/user-data），实时标注引用状态防误删
            </div>
          </div>
        </div>

        <div className="aw-tab-switch">
          <button type="button" className={tab === 'assets' ? 'active' : ''} onClick={() => setTab('assets')}>
            <Images size={14} /> 图片模板素材 <span className="aw-tab-cnt">{assets.length}</span>
          </button>
          <button type="button" className={tab === 'userdata' ? 'active' : ''} onClick={() => setTab('userdata')}>
            <FolderOpen size={14} /> 沙盒数据文件 <span className="aw-tab-cnt">{udScopeTotal || udTotalAll}</span>
          </button>
        </div>

        <div className="aw-hero-actions">
          {tab === 'assets' ? (
            <>
              <button type="button" className="btn small" onClick={onOpenCollector} title="打开独立素材快速收集台">
                <Layers size={13} /> 快速收集台
              </button>
              <button type="button" className="btn small" onClick={onOpenScreenshot} title="实时截取游戏窗口并框选裁剪模板">
                <Camera size={13} /> 截图框选
              </button>
              <button type="button" className="btn small primary" onClick={() => fileRef.current?.click()}>
                <Upload size={13} /> 上传模板
              </button>
              <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={handleUploadAsset} />
            </>
          ) : (
            <>
              <button type="button" className="btn small" onClick={() => setPyramidOpen(true)}>
                <MapIcon size={13} /> 构建地图金字塔
              </button>
              <button type="button" className="btn small primary" onClick={() => userFileRef.current?.click()}>
                <Upload size={13} /> 上传数据文件
              </button>
              <input ref={userFileRef} type="file" multiple style={{ display: 'none' }} onChange={handleUploadUserFiles} />
            </>
          )}
        </div>
      </div>

      {/* Sub Toolbar */}
      <div className="aw-toolbar">
        <div className="aw-search-box">
          <Search size={14} className="muted-icon" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tab === 'assets' ? '按文件名、备注或引用任务流筛选模板素材…' : '按路径或引用任务流筛选地图、路线、断点与报告…'}
          />
          {search && (
            <button type="button" className="icon-btn tiny" onClick={() => setSearch('')}><X size={12} /></button>
          )}
        </div>

        {tab === 'assets' ? (
          <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
            {[
              { id: 'all', label: `全部 (${summary.total})` },
              { id: 'in_use', label: `使用中 (${summary.in_use})`, tone: 'ok' },
              { id: 'knowledge_only', label: `仅知识引用 (${summary.knowledge_only})` },
              { id: 'unused', label: `未引用 (${summary.unused})`, tone: 'warn' },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                className={`aw-filter-pill ${usageFilter === f.id ? 'active' : ''} ${f.tone || ''}`}
                onClick={() => setUsageFilter(f.id)}
              >
                {f.label}
              </button>
            ))}

            {(visibleUnusedCount > 0 || summary.unused > 0) && (
              <button type="button" className="btn small danger-outline" onClick={() => void openCleanupUnused()}>
                <Trash2 size={12} /> 清理未引用素材
              </button>
            )}

            <button type="button" className="icon-btn" onClick={() => void loadAssets()} title="刷新">
              <RefreshCw size={13} className={loadingAssets ? 'spin' : ''} />
            </button>
          </div>
        ) : (
          <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
            {DATA_CATS.map((c) => {
              const Icon = c.icon;
              const cnt = c.id === 'all' ? udScopeTotal : (udCounts[c.id] || 0);
              return (
                <button
                  key={c.id}
                  type="button"
                  className={`aw-filter-pill ${udCat === c.id ? 'active' : ''}`}
                  onClick={() => setUdCat(c.id)}
                >
                  <Icon size={12} /> {c.label} ({cnt})
                </button>
              );
            })}
            <span className="muted-sm">占用 {formatBytes(udTotalBytes)}</span>
            <button type="button" className="icon-btn" onClick={() => void loadUserData()} title="刷新">
              <RefreshCw size={13} className={loadingUd ? 'spin' : ''} />
            </button>
          </div>
        )}
      </div>

      {/* Main Content */}
      {tab === 'assets' ? (
        <div className="aw-main-split">
          {/* Asset Visual Grid */}
          <div className="aw-grid-scroll">
            {loadingAssets && assets.length === 0 ? (
              <div className="aw-empty">正在扫描素材与任务流引用关系…</div>
            ) : assets.length === 0 ? (
              <div className="aw-empty">
                <Images size={34} className="muted-icon" />
                <h4>当前筛选下暂无图片素材</h4>
                <p>可切换顶部项目筛选，或点击「截图框选 / 上传模板」为当前项目添加找图模板。</p>
              </div>
            ) : (
              <div className="aw-asset-grid">
                {assets.map((a) => {
                  const isSel = selectedName === a.name;
                  const projObj = projectMap.get(a.project);
                  const flowCnt = a.referenced_by?.flows?.length || 0;
                  const screenCnt = a.referenced_by?.screens?.length || 0;
                  const useCnt = flowCnt + screenCnt;
                  return (
                    <div
                      key={a.name}
                      className={`aw-asset-card ${isSel ? 'active' : ''} status-${a.usage_status}`}
                      onClick={() => setSelectedName(a.name)}
                    >
                      <div className="aw-asset-thumb">
                        <img src={a.url} alt={a.name} loading="lazy" />
                        <div className="aw-asset-badges">
                          {a.usage_status === 'in_use' ? (
                            <span className="aw-status-pill ok"><CheckCircle2 size={10} /> 使用中 · {useCnt}</span>
                          ) : a.usage_status === 'knowledge_only' ? (
                            <span className="aw-status-pill info">知识附图</span>
                          ) : (
                            <span className="aw-status-pill unused">未引用</span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="aw-zoom-btn"
                          title="放大预览"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewModal({ kind: 'image', title: a.name, url: a.url, size: a.size });
                          }}
                        >
                          <Eye size={13} />
                        </button>
                      </div>

                      <div className="aw-asset-info">
                        <div className="aw-asset-name" title={a.name}>{a.name}</div>
                        <div className="aw-asset-sub">
                          <span className="aw-proj-chip">
                            {projObj ? projObj.name : (a.project === 'global' ? '全局通用' : '未归类')}
                          </span>
                          <span className="muted-sm">{formatBytes(a.size)}</span>
                        </div>
                        <div className="aw-asset-actions">
                          <button
                            type="button"
                            className="btn tiny ghost"
                            onClick={(e) => { e.stopPropagation(); void copyText(a.name, '素材名'); }}
                          >
                            <Copy size={11} /> 复制名
                          </button>
                          <button
                            type="button"
                            className={`btn tiny ghost ${a.usage_status === 'in_use' ? '' : 'danger'}`}
                            onClick={(e) => { e.stopPropagation(); void handleDeleteAsset(a, false); }}
                            title={a.usage_status === 'in_use' ? '该素材正在被引用（点击查看引用拦截详情）' : '删除此未引用素材'}
                          >
                            <Trash2 size={11} /> 删除
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right Detail & Reference Inspector */}
          <div className="aw-inspector">
            {!selectedAsset ? (
              <div className="aw-inspector-empty">
                <Sparkles size={26} className="muted-icon" />
                <div>点击左侧任意素材</div>
                <p>查看高清预览、修改归属项目与备注，并追溯正在引用它的全部任务流、界面图与知识条目。</p>
              </div>
            ) : (
              <div className="aw-insp-scroll">
                <div className="aw-insp-preview" onClick={() => setPreviewModal({ kind: 'image', title: selectedAsset.name, url: selectedAsset.url, size: selectedAsset.size })}>
                  <img src={selectedAsset.url} alt={selectedAsset.name} />
                </div>

                <div className="aw-insp-title-row">
                  <strong className="aw-insp-name" title={selectedAsset.name}>{selectedAsset.name}</strong>
                  <button type="button" className="icon-btn tiny" onClick={() => void copyText(selectedAsset.name, '素材名')} title="复制文件名">
                    <Copy size={12} />
                  </button>
                </div>

                <div className="row gap-6 mb-8" style={{ flexWrap: 'wrap' }}>
                  {selectedAsset.usage_status === 'in_use' ? (
                    <span className="aw-status-pill ok"><CheckCircle2 size={11} /> 生产使用中</span>
                  ) : selectedAsset.usage_status === 'knowledge_only' ? (
                    <span className="aw-status-pill info">仅知识库引用</span>
                  ) : (
                    <span className="aw-status-pill unused">未在任务流/界面图引用</span>
                  )}
                  <span className="muted-sm">{formatBytes(selectedAsset.size)}</span>
                  <span className="muted-sm">{formatAgo(selectedAsset.mtime * 1000)}</span>
                </div>

                {/* Project Assignment & Note */}
                <div className="aw-insp-card">
                  <div className="field">
                    <label>归属项目</label>
                    <select className="input" value={metaProj} onChange={(e) => setMetaProj(e.target.value)}>
                      <option value="">未归类（自动按引用推断）</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field mt-6">
                    <label>用途备注（可选）</label>
                    <input
                      className="input"
                      value={metaNote}
                      onChange={(e) => setMetaNote(e.target.value)}
                      placeholder="例如：副本战后 2D 宝箱指引图标"
                    />
                  </div>
                  <button type="button" className="btn small primary w-full mt-8" disabled={savingMeta} onClick={() => void handleSaveMeta()}>
                    <Save size={12} /> {savingMeta ? '保存中…' : '保存归属与备注'}
                  </button>
                </div>

                {/* Live Reference Tree */}
                <div className="aw-insp-card">
                  <div className="aw-insp-sec-title">引用追溯（实时扫描）</div>

                  {(selectedAsset.referenced_by?.flows?.length || 0) > 0 && (
                    <div className="aw-ref-group">
                      <div className="aw-ref-label"><GitBranch size={11} /> 任务流 ({selectedAsset.referenced_by.flows.length})</div>
                      {selectedAsset.referenced_by.flows.map((fl) => (
                        <button key={fl.id} type="button" className="aw-ref-link" onClick={() => onOpenFlow?.(fl.id)}>
                          <span className="truncate">{fl.name}</span>
                          <ExternalLink size={11} />
                        </button>
                      ))}
                    </div>
                  )}

                  {(selectedAsset.referenced_by?.screens?.length || 0) > 0 && (
                    <div className="aw-ref-group">
                      <div className="aw-ref-label"><Network size={11} /> 界面路由图 ({selectedAsset.referenced_by.screens.length})</div>
                      {selectedAsset.referenced_by.screens.map((sc) => (
                        <button
                          key={`${sc.graph_id}:${sc.screen_id}`}
                          type="button"
                          className="aw-ref-link"
                          onClick={() => onOpenUiGraph?.({ project: sc.project, graphId: sc.graph_id, screenId: sc.screen_id })}
                        >
                          <span className="truncate">{sc.name} ({sc.screen_id})</span>
                          <ExternalLink size={11} />
                        </button>
                      ))}
                    </div>
                  )}

                  {(selectedAsset.referenced_by?.knowledge?.length || 0) > 0 && (
                    <div className="aw-ref-group">
                      <div className="aw-ref-label"><BookMarked size={11} /> 项目知识 ({selectedAsset.referenced_by.knowledge.length})</div>
                      {selectedAsset.referenced_by.knowledge.map((kn) => (
                        <button
                          key={kn.id}
                          type="button"
                          className="aw-ref-link"
                          onClick={() => onOpenKnowledge?.({ projectId: kn.project_id, itemId: kn.id })}
                        >
                          <span className="truncate">{kn.title}</span>
                          <ExternalLink size={11} />
                        </button>
                      ))}
                    </div>
                  )}

                  {selectedAsset.ref_count === 0 && (
                    <div className="aw-unused-hint">
                      当前没有任何任务流、界面图或知识条目引用此图片，属于闲置素材，可安全清理。
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="btn small danger-outline w-full"
                  onClick={() => void handleDeleteAsset(selectedAsset, false)}
                >
                  <Trash2 size={12} /> {selectedAsset.usage_status === 'in_use' ? '删除素材（受引用保护）' : '删除此素材'}
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Tab 2: Sandboxed Data Files (data/user-data/) */
        <div className="aw-data-pane">
          <div className="aw-data-explain">
            <Info size={15} />
            <div>
              <strong>什么是沙盒数据文件（<code>data/user-data/</code>）？</strong>
              它是任务流在运行期读写的大文件与状态仓：<strong>地图与地形底图</strong>供大世界视觉定位与高程前馈使用；<strong>路线轨迹</strong>建议直接在顶栏「路线」工坊编辑；<strong>断点与校准缓存</strong>由引擎自动维护（一般无需手动修改，卡死重置时才需要删除）；<strong>报告与数据表</strong>存放点位标记导出和静态词表。
            </div>
            <div className="aw-upload-subdir">
              <input
                className="input"
                value={uploadSubdir}
                onChange={(e) => setUploadSubdir(e.target.value)}
                placeholder="上传目标子目录（如 maps）"
              />
            </div>
          </div>

          <div className="aw-data-list-scroll">
            {loadingUd && udFiles.length === 0 ? (
              <div className="aw-empty">正在扫描沙盒数据文件…</div>
            ) : udFiles.length === 0 ? (
              <div className="aw-empty">
                <FolderOpen size={34} className="muted-icon" />
                <h4>当前筛选下暂无数据文件</h4>
                <p>大世界地图金字塔、高程 DEM、录制路线、任务断点与导出报告会按分类整齐汇总在此。</p>
              </div>
            ) : (
              <div className="aw-data-table">
                {udFiles.map((f) => {
                  const projObj = projectMap.get(f.project);
                  const CatIcon = DATA_CATS.find((c) => c.id === f.category)?.icon || FileText;
                  return (
                    <div key={f.path} className="aw-data-row">
                      <div className={`aw-data-cat-icon cat-${f.category}`}>
                        <CatIcon size={15} />
                      </div>
                      <div className="aw-data-main">
                        <div className="aw-data-path" title={f.path}>{f.path}</div>
                        <div className="aw-data-meta">
                          <span className={`aw-cat-pill cat-${f.category}`}>{f.category_label}</span>
                          {projObj && <span className="aw-proj-chip">{projObj.name}</span>}
                          {f.in_use ? (
                            <span className="aw-status-pill ok" title={f.referenced_by.map((r) => r.name).join('、')}>
                              <CheckCircle2 size={10} /> 使用中 · {f.referenced_by.length} 流程
                            </span>
                          ) : f.category === 'runtime' ? (
                            <span className="aw-status-pill info">引擎自动缓存</span>
                          ) : (
                            <span className="aw-status-pill unused">未直接引用</span>
                          )}
                          <span className="muted-sm">{formatBytes(f.size)}</span>
                          <span className="muted-sm">{formatAgo(f.mtime)}</span>
                        </div>
                      </div>
                      <div className="aw-data-actions">
                        {f.category === 'routes' && onOpenRouteStudio && (
                          <button type="button" className="btn tiny" onClick={onOpenRouteStudio}>
                            <Route size={11} /> 路线工坊
                          </button>
                        )}
                        <button type="button" className="btn tiny" onClick={() => void handlePreviewUserFile(f)}>
                          <Eye size={11} /> 预览
                        </button>
                        <button type="button" className="btn tiny ghost" onClick={() => void copyText(f.path, '相对路径')}>
                          <Copy size={11} /> 路径
                        </button>
                        <button
                          type="button"
                          className={`btn tiny ghost ${f.in_use ? '' : 'danger'}`}
                          onClick={() => void handleDeleteUserFile(f, false)}
                          title={f.in_use ? '该文件正被任务流使用（受保护）' : '删除文件'}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Active-Reference Delete Interception Modal */}
      {deleteGuard && (
        <div className="kn-modal-mask" onClick={() => setDeleteGuard(null)}>
          <div className="kn-modal" onClick={(e) => e.stopPropagation()}>
            <div className="kn-modal-head">
              <div className="row gap-8" style={{ color: 'var(--danger)' }}>
                <ShieldAlert size={18} />
                <h3>删除拦截：该资源正在被使用</h3>
              </div>
              <button type="button" className="icon-btn" onClick={() => setDeleteGuard(null)}><X size={15} /></button>
            </div>
            <div className="kn-modal-body">
              <div className="alert error mb-10">{deleteGuard.message}</div>
              {(deleteGuard.referenced_by?.flows?.length || 0) > 0 && (
                <div className="aw-guard-list">
                  <div className="aw-ref-label mb-6"><GitBranch size={12} /> 正在引用它的任务流：</div>
                  {deleteGuard.referenced_by.flows.map((fl) => (
                    <div key={fl.id} className="aw-guard-item">
                      <strong>{fl.name}</strong>
                      <code>{fl.id}</code>
                    </div>
                  ))}
                </div>
              )}
              {(deleteGuard.referenced_by?.screens?.length || 0) > 0 && (
                <div className="aw-guard-list mt-8">
                  <div className="aw-ref-label mb-6"><Network size={12} /> 正在引用它的界面路由节点：</div>
                  {deleteGuard.referenced_by.screens.map((sc) => (
                    <div key={`${sc.graph_id}:${sc.screen_id}`} className="aw-guard-item">
                      <strong>{sc.name}</strong>
                      <code>{sc.graph_id}:{sc.screen_id}</code>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="kn-modal-foot">
              <button type="button" className="btn small primary" onClick={() => setDeleteGuard(null)}>取消（保留安全）</button>
              <button
                type="button"
                className="btn small danger-outline"
                onClick={() => {
                  if (deleteGuard.kind === 'asset') {
                    void handleDeleteAsset({ name: deleteGuard.target, usage_status: 'in_use' }, true);
                  } else {
                    void handleDeleteUserFile({ path: deleteGuard.target, in_use: true }, true);
                  }
                }}
              >
                仍要强制删除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Unused Assets Cleanup Modal */}
      {cleanupModal && (
        <div className="kn-modal-mask" onClick={() => setCleanupModal(null)}>
          <div className="kn-modal" onClick={(e) => e.stopPropagation()}>
            <div className="kn-modal-head">
              <h3>批量清理未引用素材（已选 {cleanupModal.selected.size} / {cleanupModal.items.length}）</h3>
              <button type="button" className="icon-btn" onClick={() => setCleanupModal(null)}><X size={15} /></button>
            </div>
            <div className="kn-modal-body">
              <p className="muted-sm mb-8">以下图片均经实时扫描确认未被任何任务流或界面图引用，后端同时会再次校验确保绝不误删使用中素材。</p>
              <div className="aw-cleanup-list">
                {cleanupModal.items.map((a) => {
                  const checked = cleanupModal.selected.has(a.name);
                  return (
                    <label key={a.name} className={`aw-cleanup-row ${checked ? 'checked' : ''}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setCleanupModal((prev) => {
                            const next = new Set(prev.selected);
                            if (e.target.checked) next.add(a.name);
                            else next.delete(a.name);
                            return { ...prev, selected: next };
                          });
                        }}
                      />
                      <img src={a.url} alt={a.name} />
                      <div className="flex-1 min-w-0">
                        <div className="aw-cleanup-name">{a.name}</div>
                        <div className="muted-sm">{formatBytes(a.size)}{a.note ? ` · ${a.note}` : ''}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
            <div className="kn-modal-foot">
              <button type="button" className="btn small" onClick={() => setCleanupModal(null)}>取消</button>
              <button type="button" className="btn small danger" disabled={cleaning || cleanupModal.selected.size === 0} onClick={() => void runCleanupUnused()}>
                {cleaning ? '清理中…' : `确认清理 ${cleanupModal.selected.size} 项`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Map Pyramid Builder Modal */}
      {pyramidOpen && (
        <div className="kn-modal-mask" onClick={() => setPyramidOpen(false)}>
          <div className="kn-modal" onClick={(e) => e.stopPropagation()}>
            <div className="kn-modal-head">
              <h3>构建大地图多级定位金字塔 (d2 / d8)</h3>
              <button type="button" className="icon-btn" onClick={() => setPyramidOpen(false)}><X size={15} /></button>
            </div>
            <div className="kn-modal-body">
              <div className="row gap-6 mb-10">
                <button type="button" className={`btn small flex-1 ${pyrMode === 'source' ? 'primary' : ''}`} onClick={() => setPyrMode('source')}>从单张大图缩放</button>
                <button type="button" className={`btn small flex-1 ${pyrMode === 'tiles' ? 'primary' : ''}`} onClick={() => setPyrMode('tiles')}>从瓦片目录拼接</button>
              </div>
              {pyrMode === 'source' ? (
                <div className="field">
                  <label>源大图路径（user-data 相对路径或本地绝对路径）</label>
                  <input className="input" value={pyrSource} onChange={(e) => setPyrSource(e.target.value)} placeholder="如 maps/world_full.png" list="aw-ud-imgs" />
                  <datalist id="aw-ud-imgs">
                    {imageUdFiles.map((f) => <option key={f.path} value={f.path} />)}
                  </datalist>
                </div>
              ) : (
                <>
                  <div className="field">
                    <label>本地瓦片目录（含 x_y.png）</label>
                    <input className="input" value={pyrTilesDir} onChange={(e) => setPyrTilesDir(e.target.value)} placeholder="如 E:\maps\tiles\z7" />
                  </div>
                  <div className="grid-2 gap-8 mt-6">
                    <div className="field"><label>画布边长</label><input className="input" type="number" value={pyrCanvasSize} onChange={(e) => setPyrCanvasSize(e.target.value)} /></div>
                    <div className="field"><label>单瓦片像素</label><input className="input" type="number" value={pyrTileSize} onChange={(e) => setPyrTileSize(e.target.value)} /></div>
                  </div>
                </>
              )}
              <div className="grid-2 gap-8 mt-6">
                <div className="field"><label>输出子目录</label><input className="input" value={pyrOutDir} onChange={(e) => setPyrOutDir(e.target.value)} /></div>
                <div className="field"><label>文件名前缀</label><input className="input" value={pyrPrefix} onChange={(e) => setPyrPrefix(e.target.value)} /></div>
              </div>
              <div className="field mt-6">
                <label>缩放倍率（逗号分隔）</label>
                <input className="input" value={pyrFactors} onChange={(e) => setPyrFactors(e.target.value)} placeholder="2,8" />
              </div>
            </div>
            <div className="kn-modal-foot">
              <button type="button" className="btn small" onClick={() => setPyramidOpen(false)}>取消</button>
              <button type="button" className="btn small primary" disabled={pyrBusy} onClick={() => void runBuildPyramid()}>
                {pyrBusy ? '正在生成…' : '一键生成金字塔'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Preview Modal (Image Lightbox or Formatted Text/JSON) */}
      {previewModal && (
        <div className="kn-modal-mask" onClick={() => setPreviewModal(null)}>
          {previewModal.kind === 'image' ? (
            <div className="kn-lightbox" onClick={(e) => e.stopPropagation()}>
              <button type="button" className="kn-lightbox-close" onClick={() => setPreviewModal(null)}><X size={18} /></button>
              <img src={previewModal.url} alt={previewModal.title} />
              <div className="kn-lightbox-cap">{previewModal.title} · {formatBytes(previewModal.size)}</div>
            </div>
          ) : (
            <div className="kn-modal wide" onClick={(e) => e.stopPropagation()}>
              <div className="kn-modal-head">
                <h3>文件预览 · {previewModal.title}</h3>
                <button type="button" className="icon-btn" onClick={() => setPreviewModal(null)}><X size={15} /></button>
              </div>
              <div className="kn-modal-body">
                {previewModal.kind === 'binary' ? (
                  <div className="muted-sm">{previewModal.note}（大小 {formatBytes(previewModal.size)}）</div>
                ) : (
                  <pre className="kn-config-pre">{previewModal.content}</pre>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
