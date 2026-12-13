import React, { useCallback, useEffect, useState } from 'react';
import {
  Layers, Plus, Send, Trash2, RefreshCw, FolderOpen, Image as ImageIcon, Check,
  Archive, Eraser, RotateCcw, ExternalLink,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatAgo } from '../../helpers.js';

export default function CollectorPanel({
  projectId = 'global',
  collectionsVersion = 0,
  onOpenCollector,
  onAssetsChanged,
  toast,
}) {
  const [collections, setCollections] = useState([]);
  const [archived, setArchived] = useState([]);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, allRes] = await Promise.all([
        api.collections('', false),
        api.collections('', true),
      ]);
      const list = res.collections || [];
      const arch = (allRes.collections || []).filter((c) => c.archived);
      setCollections(list);
      setArchived(arch);
      const targetId = (selectedId && list.some((c) => c.id === selectedId)) ? selectedId : (list[0]?.id || '');
      setSelectedId(targetId);
      if (targetId) {
        const d = await api.collection(targetId);
        setDetail(d.collection || null);
      } else {
        setDetail(null);
      }
    } catch { /* ignore */ }
    finally { setLoading(false); }
  }, [selectedId]);

  useEffect(() => { void load(); }, [collectionsVersion]);

  const selectCol = async (id) => {
    setSelectedId(id);
    try {
      const d = await api.collection(id);
      setDetail(d.collection || null);
    } catch { /* ignore */ }
  };

  const removeCol = async (e, col) => {
    e.stopPropagation();
    if (!window.confirm(`确定删除素材袋「${col.name}」？`)) return;
    try {
      await api.deleteCollection(col.id);
      toast?.('已删除素材袋', 'info');
      await load();
    } catch (err) { toast?.(err.message, 'error'); }
  };

  const quickCreate = async () => {
    try {
      const res = await api.createCollection({
        name: `素材袋 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
        project: projectId || 'global',
        intent: '',
      });
      await load();
      onOpenCollector?.(res.collection.id);
    } catch (err) { toast?.(err.message, 'error'); }
  };

  const clearBag = async () => {
    if (!detail) return;
    if (detail.items?.length && !window.confirm(`确定清空「${detail.name}」内全部 ${detail.items.length} 张素材？`)) return;
    try {
      await api.clearCollection(detail.id, { clear_goal: true });
      toast?.('已一键清空素材袋', 'info');
      await load();
    } catch (err) { toast?.(err.message, 'error'); }
  };

  const archiveBag = async () => {
    if (!detail) return;
    try {
      const res = await api.archiveCollection(detail.id, { create_new: true });
      toast?.(`已归档「${detail.name}」并建立新素材袋`, 'success');
      if (res.next_collection?.id) setSelectedId(res.next_collection.id);
      await load();
    } catch (err) { toast?.(err.message, 'error'); }
  };

  const restoreArchived = async (col) => {
    try {
      await api.updateCollection(col.id, { archived: false });
      setShowArchived(false);
      setSelectedId(col.id);
      toast?.(`已还原「${col.name}」`, 'success');
      await load();
    } catch (err) { toast?.(err.message, 'error'); }
  };

  const promote = async (item) => {
    if (!detail) return;
    try {
      const res = await api.promoteCollectionItem(detail.id, item.id, { asset_name: item.title });
      toast?.(`已存入素材库：${res.asset.name}`, 'success');
      onAssetsChanged?.();
      await selectCol(detail.id);
    } catch (err) { toast?.(err.message, 'error'); }
  };

  return (
    <div className="side-pane">
      <div className="side-head">
        <span className="side-title">素材快速收集 ({collections.length})</span>
        <div className="row gap-4">
          <button className={`icon-btn tiny ${showArchived ? 'active' : ''}`} onClick={() => setShowArchived((v) => !v)} title={`查看归档 (${archived.length})`}>
            <Archive size={13} />
          </button>
          <button className="icon-btn tiny" onClick={load} disabled={loading} title="刷新">
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      <div className="row gap-6 p-8">
        <button className="btn small primary flex-1" onClick={() => onOpenCollector?.(selectedId || '')}>
          <ExternalLink size={12} /> 打开独立收集台
        </button>
        <button className="btn small" onClick={quickCreate} title="新建素材袋">
          <Plus size={12} /> 新建
        </button>
      </div>

      <div className="side-scroll">
        {showArchived ? (
          <div className="p-8">
            <div className="row justify-between mb-6">
              <strong className="text-sm">已归档素材袋 ({archived.length})</strong>
              <button className="link-btn" onClick={() => setShowArchived(false)}>返回</button>
            </div>
            {archived.length === 0 ? (
              <div className="empty-hint p-16">暂无归档素材袋</div>
            ) : (
              <div className="review-list">
                {archived.map((c) => (
                  <div key={c.id} className="review-item">
                    <div className="row justify-between gap-6">
                      <strong className="text-sm">{c.name}</strong>
                      <span className="tag">{c.item_count} 张</span>
                    </div>
                    <div className="row justify-between mt-6">
                      <span className="muted-sm">{formatAgo(c.archived_at || c.updated_at)}</span>
                      <button className="btn tiny primary" onClick={() => restoreArchived(c)}>
                        <RotateCcw size={10} /> 还原
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {collections.length === 0 ? (
              <div className="empty-hint p-16">
                <Layers size={22} className="muted-icon mb-6" />
                <div>还没有素材袋</div>
                <div className="muted-sm mt-4">点击「打开独立收集台」或在游戏内按快捷键直接截取入袋。</div>
              </div>
            ) : (
              <div className="review-list">
                {collections.map((c) => (
                  <div
                    key={c.id}
                    className={`review-item ${selectedId === c.id ? 'active' : ''}`}
                    onClick={() => selectCol(c.id)}
                  >
                    <div className="row justify-between gap-6">
                      <strong className="text-sm" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</strong>
                      <div className="row gap-4">
                        <span className="tag">{c.item_count} 张</span>
                        <button className="icon-btn micro danger" onClick={(e) => removeCol(e, c)} title="删除素材袋">
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                    <div className="review-item-sub">
                      <span>{c.last_pushed_at ? `已推送 · ${formatAgo(c.last_pushed_at)}` : '待推送'}</span>
                      <span className="muted-sm">{formatAgo(c.updated_at)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {detail && (
              <div className="review-detail">
                <div className="review-detail-head">
                  <strong>{detail.name}</strong>
                  <button className="btn tiny accent" onClick={() => onOpenCollector?.(detail.id)}>
                    <Send size={11} /> 打开 / 推送
                  </button>
                </div>
                <div className="row gap-6 mt-6">
                  <button className="btn tiny flex-1" disabled={!detail.items?.length} onClick={archiveBag}>
                    <Archive size={11} /> 一键归档
                  </button>
                  <button className="btn tiny danger ghost flex-1" disabled={!detail.items?.length} onClick={clearBag}>
                    <Eraser size={11} /> 一键清空
                  </button>
                </div>
                {detail.items?.length ? (
                  <div className="staged-list mt-8">
                    {detail.items.map((it, idx) => (
                      <div key={it.id} className="staged-card compact">
                        <img src={it.annotated_url || it.raw_url} alt={it.title} className="staged-thumb small" />
                        <div className="staged-info">
                          <div className="staged-title">{idx + 1}. {it.title}</div>
                          {it.note && <div className="staged-note">{it.note}</div>}
                          <div className="row gap-4 mt-4">
                            {it.promoted_asset ? (
                              <span className="tag ok"><Check size={10} /> {it.promoted_asset}</span>
                            ) : (
                              <button className="btn tiny" onClick={() => promote(it)}>
                                <ImageIcon size={10} /> 入素材库
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="muted-sm mt-8">
                    <FolderOpen size={12} /> 此素材袋为空，点击上方打开独立收集台开始捕获。
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
