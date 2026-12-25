import React, { useEffect, useRef, useState } from 'react';
import {
  Upload, Camera, Trash2, Copy, RefreshCw, Layers, FolderOpen, Map, FileText, ChevronDown, ChevronRight,
} from 'lucide-react';
import { api } from '../../api.js';

function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function AssetsPanel({ assets = [], onRefresh, onOpenScreenshot, onOpenCollector, toast }) {
  const [tab, setTab] = useState('assets'); // 'assets' | 'userdata'
  const fileRef = useRef(null);
  const userFileRef = useRef(null);

  // User-data state
  const [udFiles, setUdFiles] = useState([]);
  const [udTotalBytes, setUdTotalBytes] = useState(0);
  const [udLoading, setUdLoading] = useState(false);
  const [udFilter, setUdFilter] = useState('');
  const [uploadSubdir, setUploadSubdir] = useState('');

  // Pyramid builder state
  const [showPyramid, setShowPyramid] = useState(false);
  const [pyrMode, setPyrMode] = useState('source'); // 'source' | 'tiles'
  const [pyrSource, setPyrSource] = useState('');
  const [pyrTilesDir, setPyrTilesDir] = useState('');
  const [pyrOutDir, setPyrOutDir] = useState('maps');
  const [pyrPrefix, setPyrPrefix] = useState('map_z7');
  const [pyrFactors, setPyrFactors] = useState('2,8');
  const [pyrCanvasSize, setPyrCanvasSize] = useState('8192');
  const [pyrTileSize, setPyrTileSize] = useState('256');
  const [pyrBusy, setPyrBusy] = useState(false);

  const loadUserData = async () => {
    setUdLoading(true);
    try {
      const res = await api.userDataList();
      setUdFiles(res.files || []);
      setUdTotalBytes(res.total_bytes || 0);
    } catch (err) {
      toast?.(`读取用户数据失败：${err.message}`, 'error');
    } finally {
      setUdLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'userdata') void loadUserData();
  }, [tab]);

  const onFileChange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      await api.uploadAsset(file);
      toast?.(`已上传素材 ${file.name}`, 'success');
      onRefresh?.();
    } catch (err) {
      toast?.(err.message, 'error');
    }
  };

  const onUserFilesChange = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    const prefix = uploadSubdir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
    let okCount = 0;
    for (const file of files) {
      const targetPath = prefix ? `${prefix}/${file.name}` : file.name;
      try {
        await api.uploadUserDataFile(file, targetPath);
        okCount += 1;
      } catch (err) {
        toast?.(`上传 ${file.name} 失败：${err.message}`, 'error');
      }
    }
    if (okCount > 0) {
      toast?.(`已上传 ${okCount} 个文件到 data/user-data/${prefix ? `${prefix}/` : ''}`, 'success');
      void loadUserData();
    }
  };

  const removeAsset = async (name) => {
    if (!window.confirm(`删除素材「${name}」？`)) return;
    try {
      await api.deleteAsset(name);
      toast?.('已删除素材', 'info');
      onRefresh?.();
    } catch (err) {
      toast?.(err.message, 'error');
    }
  };

  const removeUserFile = async (relPath) => {
    if (!window.confirm(`删除用户数据文件「${relPath}」？`)) return;
    try {
      await api.deleteUserDataFile(relPath);
      toast?.(`已删除 ${relPath}`, 'info');
      void loadUserData();
    } catch (err) {
      toast?.(err.message, 'error');
    }
  };

  const copyText = async (text, label = '路径') => {
    try {
      await navigator.clipboard.writeText(text);
      toast?.(`已复制${label}：${text}`, 'success');
    } catch { /* ignore */ }
  };

  const runBuildPyramid = async () => {
    const factors = pyrFactors.split(/[,;\s]+/).map((s) => Number(s)).filter((n) => Number.isFinite(n) && n >= 1);
    if (!factors.length) {
      toast?.('请输入有效的缩放倍率，如 2,8', 'warn');
      return;
    }
    if (pyrMode === 'source' && !pyrSource.trim()) {
      toast?.('请选择或输入源大图路径', 'warn');
      return;
    }
    if (pyrMode === 'tiles' && !pyrTilesDir.trim()) {
      toast?.('请输入瓦片目录路径（含 x_y.png）', 'warn');
      return;
    }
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
      const summary = (res.outputs || []).map((o) => `${o.filename} (${o.width}×${o.height})`).join('、');
      toast?.(`金字塔构建完成：${summary}`, 'success');
      void loadUserData();
    } catch (err) {
      toast?.(`金字塔构建失败：${err.message}`, 'error');
    } finally {
      setPyrBusy(false);
    }
  };

  const filteredUd = udFilter.trim()
    ? udFiles.filter((f) => f.path.toLowerCase().includes(udFilter.trim().toLowerCase()))
    : udFiles;

  const imageUdFiles = udFiles.filter((f) => /\.(png|jpg|jpeg|webp|bmp)$/i.test(f.ext || f.path));

  return (
    <div className="side-pane">
      <div className="side-head">
        <div className="row gap-4">
          <button
            type="button"
            className={`btn tiny ${tab === 'assets' ? 'primary' : 'ghost'}`}
            onClick={() => setTab('assets')}
          >
            图片素材 ({assets.length})
          </button>
          <button
            type="button"
            className={`btn tiny ${tab === 'userdata' ? 'primary' : 'ghost'}`}
            onClick={() => setTab('userdata')}
            title="管理 data/user-data/ 中的路线 JSON、离线地图、ONNX 模型等"
          >
            <FolderOpen size={11} /> 用户数据 ({udFiles.length})
          </button>
        </div>
        <div className="row gap-4">
          <button
            className="icon-btn tiny"
            onClick={tab === 'assets' ? onRefresh : loadUserData}
            title="刷新"
          >
            <RefreshCw size={13} className={tab === 'userdata' && udLoading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {tab === 'assets' ? (
        <>
          <div className="row gap-6 p-8">
            <button className="btn small primary flex-1" onClick={onOpenCollector || onOpenScreenshot} title="打开素材快速收集台（裁剪/标注/批量推送 Agent）">
              <Layers size={12} /> 快速收集
            </button>
            <button className="btn small" onClick={onOpenScreenshot} title="快速截图框选">
              <Camera size={12} /> 框选
            </button>
            <button className="btn small" onClick={() => fileRef.current?.click()} title="上传本地图片">
              <Upload size={12} /> 上传
            </button>
            <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={onFileChange} />
          </div>

          <div className="side-scroll">
            {assets.length === 0 ? (
              <div className="empty-hint p-16">暂无图片素材。点击上方「截图框选」或「上传图片」添加。</div>
            ) : (
              <div className="asset-grid">
                {assets.map((a) => (
                  <div key={a.name} className="asset-card">
                    <div className="asset-thumb">
                      <img src={a.url} alt={a.name} loading="lazy" />
                    </div>
                    <div className="asset-meta">
                      <span className="asset-name" title={a.name}>{a.name}</span>
                      <div className="row gap-2">
                        <button className="icon-btn micro" onClick={() => copyText(a.name, '文件名')} title="复制文件名"><Copy size={11} /></button>
                        <button className="icon-btn micro danger" onClick={() => removeAsset(a.name)} title="删除"><Trash2 size={11} /></button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="p-8" style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="muted-sm mb-6">
              共 {udFiles.length} 个文件 · {formatBytes(udTotalBytes)}（沙盒目录 <code>data/user-data/</code>）
            </div>
            <div className="row gap-6 mb-6">
              <input
                className="input flex-1"
                value={uploadSubdir}
                onChange={(e) => setUploadSubdir(e.target.value)}
                placeholder="上传子目录，如 routes 或 maps"
                title="文件将上传到 data/user-data/<子目录>/<文件名>"
              />
              <button
                type="button"
                className="btn small primary"
                onClick={() => userFileRef.current?.click()}
                title="上传路线 JSON、离线地图 PNG、ONNX 模型或任意数据文件"
              >
                <Upload size={12} /> 上传文件
              </button>
              <input
                ref={userFileRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={onUserFilesChange}
              />
            </div>

            <div className="row gap-6">
              <input
                className="input flex-1"
                value={udFilter}
                onChange={(e) => setUdFilter(e.target.value)}
                placeholder="筛选文件路径…"
              />
              <button
                type="button"
                className="btn small"
                onClick={() => setShowPyramid((v) => !v)}
                title="将大地图或瓦片目录自动合成为多级定位金字塔 (d2 / d8)"
              >
                <Map size={12} /> 金字塔 {showPyramid ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              </button>
            </div>

            {showPyramid && (
              <div className="rule-card mt-8">
                <div className="rule-body">
                  <div className="row gap-4 mb-6">
                    <button
                      type="button"
                      className={`btn tiny flex-1 ${pyrMode === 'source' ? 'primary' : 'ghost'}`}
                      onClick={() => setPyrMode('source')}
                    >
                      从单张大图缩放
                    </button>
                    <button
                      type="button"
                      className={`btn tiny flex-1 ${pyrMode === 'tiles' ? 'primary' : 'ghost'}`}
                      onClick={() => setPyrMode('tiles')}
                    >
                      从瓦片目录拼接
                    </button>
                  </div>

                  {pyrMode === 'source' ? (
                    <div className="field">
                      <label>源大图路径（user-data 相对路径或本地绝对路径）</label>
                      <input
                        className="input"
                        value={pyrSource}
                        onChange={(e) => setPyrSource(e.target.value)}
                        placeholder="如 maps/world_full.png"
                        list="ud-image-options"
                      />
                      <datalist id="ud-image-options">
                        {imageUdFiles.map((f) => <option key={f.path} value={f.path} />)}
                      </datalist>
                    </div>
                  ) : (
                    <>
                      <div className="field">
                        <label>本地瓦片目录（含 x_y.png）</label>
                        <input
                          className="input"
                          value={pyrTilesDir}
                          onChange={(e) => setPyrTilesDir(e.target.value)}
                          placeholder="如 E:\maps\tiles\z7"
                        />
                      </div>
                      <div className="row gap-6">
                        <div className="field flex-1">
                          <label>画布边长</label>
                          <input className="input" type="number" value={pyrCanvasSize} onChange={(e) => setPyrCanvasSize(e.target.value)} />
                        </div>
                        <div className="field flex-1">
                          <label>单瓦片像素</label>
                          <input className="input" type="number" value={pyrTileSize} onChange={(e) => setPyrTileSize(e.target.value)} />
                        </div>
                      </div>
                    </>
                  )}

                  <div className="row gap-6">
                    <div className="field flex-1">
                      <label>输出子目录</label>
                      <input className="input" value={pyrOutDir} onChange={(e) => setPyrOutDir(e.target.value)} placeholder="maps" />
                    </div>
                    <div className="field flex-1">
                      <label>文件名前缀</label>
                      <input className="input" value={pyrPrefix} onChange={(e) => setPyrPrefix(e.target.value)} placeholder="region_z7" />
                    </div>
                  </div>
                  <div className="field">
                    <label>金字塔缩放倍率（逗号分隔）</label>
                    <input className="input" value={pyrFactors} onChange={(e) => setPyrFactors(e.target.value)} placeholder="2,8" />
                  </div>
                  <button
                    type="button"
                    className="btn small primary w-full"
                    disabled={pyrBusy}
                    onClick={runBuildPyramid}
                  >
                    {pyrBusy ? '正在生成多级金字塔…' : '一键生成金字塔 (d2 / d8)'}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="side-scroll">
            {filteredUd.length === 0 ? (
              <div className="empty-hint p-16">
                暂无用户数据文件。可上传路线 JSON、离线地图、ONNX 模型，或点击上方「金字塔」合成地图。
              </div>
            ) : (
              <div className="p-8" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {filteredUd.map((f) => (
                  <div
                    key={f.path}
                    className="row gap-6"
                    style={{
                      padding: '6px 8px',
                      borderRadius: 6,
                      background: 'var(--bg-elev)',
                      border: '1px solid var(--border)',
                      alignItems: 'center',
                    }}
                  >
                    <FileText size={13} className="muted-icon" style={{ flexShrink: 0 }} />
                    <div className="flex-1 min-w-0">
                      <div style={{ fontSize: 12, wordBreak: 'break-all' }} title={f.path}>{f.path}</div>
                      <div className="muted-sm">{formatBytes(f.size)}</div>
                    </div>
                    <button
                      type="button"
                      className="icon-btn micro"
                      onClick={() => copyText(f.path, '相对路径')}
                      title="复制相对路径（可直接用于 meo.readDataFile / createMapTracker）"
                    >
                      <Copy size={11} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn micro danger"
                      onClick={() => removeUserFile(f.path)}
                      title="删除文件"
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
