import React, { useState } from 'react';
import {
  Package, Download, ShieldCheck, AlertTriangle, CheckCircle2, X, Loader2, Layers, FileCode2,
} from 'lucide-react';
import { api } from '../../api.js';

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function triggerJsonDownload(obj, filename) {
  const text = JSON.stringify(obj, null, 2);
  const bytes = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(bytes);
  const a = document.createElement('a');
  const safe = String(filename || 'bundle').replace(/[\\/:*?"<>|]/g, '_');
  a.href = url;
  a.download = safe;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return bytes.size;
}

export default function BundleExportModal({
  target, // { project_id?, flow_id?, auto_task_id?, name? }
  onClose,
  onExportAutoTaskOnly,
  toast,
}) {
  const [includeAutoTasks, setIncludeAutoTasks] = useState(true);
  const [includeKnowledge, setIncludeKnowledge] = useState(true);
  const [sanitize, setSanitize] = useState(true);
  const [stripLocalPaths, setStripLocalPaths] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { summary, sanitized, sizeBytes, filename }

  const scopeLabel = target?.auto_task_id
    ? `自动任务完整一条龙：${target.name || target.auto_task_id}`
    : target?.project_id
      ? `整个项目资源包：${target.name || target.project_id}`
      : `任务流资源包：${target?.name || target?.flow_id || ''}`;

  const handleExport = async () => {
    setBusy(true);
    try {
      const payload = {
        ...(target?.project_id ? { project_id: target.project_id } : {}),
        ...(target?.flow_id ? { flow_id: target.flow_id } : {}),
        ...(target?.auto_task_id ? { auto_task_id: target.auto_task_id } : {}),
        ...(target?.name ? { name: target.name } : {}),
        include_auto_tasks: includeAutoTasks,
        include_knowledge: includeKnowledge,
        sanitize,
        strip_local_paths: sanitize && stripLocalPaths,
      };
      const bundle = await api.exportBundle(payload);
      const baseName = String(target?.name || target?.project_id || target?.flow_id || target?.auto_task_id || 'bundle')
        .replace(/[\\/:*?"<>|]/g, '_');
      const filename = `${baseName}.meobundle.json`;
      const sizeBytes = triggerJsonDownload(bundle, filename);
      setResult({
        summary: bundle.summary || {},
        sanitized: bundle.sanitized || {},
        minEngine: bundle.min_engine_version || '0.1.0',
        sizeBytes,
        filename,
      });
      const s = bundle.summary || {};
      toast?.(
        `已导出「${filename}」（${s.flows || 0} 流 / ${s.auto_tasks || 0} 自动任务 / ${s.assets || 0} 素材 / ${s.data_files || 0} 数据 / ${s.ui_graphs || 0} 界面图）`,
        'success',
      );
    } catch (e) {
      toast?.(`打包导出失败：${e.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleLightAutoExport = async () => {
    if (!target?.auto_task_id) return;
    setBusy(true);
    try {
      if (typeof onExportAutoTaskOnly === 'function') {
        await onExportAutoTaskOnly(target.auto_task_id, target.name);
      } else {
        const doc = await api.exportAutoTask(target.auto_task_id);
        const safe = String(target.name || target.auto_task_id).replace(/[\\/:*?"<>|]/g, '_');
        triggerJsonDownload(doc, `${safe}.meoauto.json`);
        toast?.(`已导出轻量队列「${safe}.meoauto.json」（含 ${(doc.child_tasks?.length || 0) + 1} 个任务节点）`, 'success');
      }
      onClose?.();
    } catch (e) {
      toast?.(`轻量导出失败：${e.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal bundle-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="row gap-8">
            <div className="bundle-modal-icon">
              <Package size={18} />
            </div>
            <div>
              <div className="bundle-modal-title">打包分享完整资源包</div>
              <div className="bundle-modal-sub">{scopeLabel}</div>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="modal-body bundle-modal-body">
          <div className="bundle-info-banner">
            <Layers size={15} />
            <span>
              会自动收集全部关联任务流、子流程、图片模板、界面路由图、路线轨迹与地图底图，打包为单个 <code>.meobundle.json</code>；对方导入后将自动运行跨设备环境体检。
            </span>
          </div>

          <div className="bundle-opt-list">
            <label className="bundle-opt-card">
              <div className="bundle-opt-text">
                <div className="bundle-opt-title">连带打包「自动任务树」（一条龙主任务 + 全部子任务）</div>
                <div className="bundle-opt-desc">
                  包含完整父子编排、顺序与步骤覆写配置；自动清零运行历史与今日周期进度，且对方导入时默认暂停定时开关以防误触发。
                </div>
              </div>
              <input
                type="checkbox"
                className="meo-switch"
                checked={includeAutoTasks}
                onChange={(e) => setIncludeAutoTasks(e.target.checked)}
                disabled={busy}
              />
            </label>

            <label className="bundle-opt-card">
              <div className="bundle-opt-text">
                <div className="bundle-opt-title">自动脱敏净化：剔除运行断点、校准缓存与历史报告（强烈推荐）</div>
                <div className="bundle-opt-desc">
                  跳过 <code>pipeline/*</code>、<code>*checkpoint*</code>、<code>nav_calibration/*</code> 与 <code>*_report_latest*</code>，避免别人导入后继承你「今天已刷完」的断点状态。
                  同时移除本地服务的环境变量、探活请求头及带认证信息、查询参数或片段的地址。分享前请检查启动命令和脚本中是否写入密钥。
                </div>
              </div>
              <input
                type="checkbox"
                className="meo-switch"
                checked={sanitize}
                onChange={(e) => setSanitize(e.target.checked)}
                disabled={busy}
              />
            </label>

            {sanitize && (
              <label className="bundle-opt-card nested">
                <div className="bundle-opt-text">
                  <div className="bundle-opt-title">同步脱敏清空本机盘符与用户名路径</div>
                  <div className="bundle-opt-desc">
                    自动检测并清空选项/参数里的 <code>C:\Users\...</code>、<code>E:\...\launcher.exe</code> 等本机绝对路径；对方导入时体检面板会主动提示按本机路径补填。
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="meo-switch"
                  checked={stripLocalPaths}
                  onChange={(e) => setStripLocalPaths(e.target.checked)}
                  disabled={busy}
                />
              </label>
            )}

            <label className="bundle-opt-card">
              <div className="bundle-opt-text">
                <div className="bundle-opt-title">包含项目知识库（机制文档与避坑说明）</div>
                <div className="bundle-opt-desc">
                  将项目知识条目随包导出，便于接收方查阅操作说明或接入 Agent 做二次微调（已自动隐藏个人用户名路径）。
                </div>
              </div>
              <input
                type="checkbox"
                className="meo-switch"
                checked={includeKnowledge}
                onChange={(e) => setIncludeKnowledge(e.target.checked)}
                disabled={busy}
              />
            </label>
          </div>

          {result && (
            <div className="bundle-result-card">
              <div className="bundle-result-head">
                <CheckCircle2 size={16} className="bundle-ok-ic" />
                <strong>导出完成：{result.filename}</strong>
                <span className="bundle-size-pill">{formatSize(result.sizeBytes)}</span>
                <span className="bundle-ver-pill">要求引擎 &gt;= v{result.minEngine}</span>
              </div>
              <div className="bundle-stats-grid">
                <div><span>任务流</span><b>{result.summary.flows || 0}</b></div>
                <div><span>自动任务</span><b>{result.summary.auto_tasks || 0}</b></div>
                <div><span>图片素材</span><b>{result.summary.assets || 0}</b></div>
                <div><span>数据文件</span><b>{result.summary.data_files || 0}</b></div>
                <div><span>界面路由图</span><b>{result.summary.ui_graphs || 0}</b></div>
                <div><span>知识条目</span><b>{result.summary.knowledge || 0}</b></div>
              </div>

              {(result.sanitized?.excluded_runtime_files?.length > 0 || result.sanitized?.stripped_local_paths?.length > 0 ||
                result.sanitized?.stripped_sidecar_fields?.length > 0) && (
                <div className="bundle-sanitize-box">
                  <div className="bundle-sanitize-title">
                    <ShieldCheck size={14} /> 已自动脱敏净化
                  </div>
                  {result.sanitized.excluded_runtime_files?.length > 0 && (
                    <div className="bundle-sanitize-row">
                      已剔除 {result.sanitized.excluded_runtime_files.length} 个运行期缓存/断点文件：
                      <code>{result.sanitized.excluded_runtime_files.join('、')}</code>
                    </div>
                  )}
                  {result.sanitized.stripped_sidecar_fields?.length > 0 && (
                    <div className="bundle-sanitize-row">
                      以下本地服务字段需在接收端重新配置
                      {result.sanitized.stripped_sidecar_fields.map(({ id, fields }) => (
                        <span key={id} className="bundle-chip">{id} · {fields.join('、')}</span>
                      ))}
                    </div>
                  )}
                  {result.sanitized.stripped_local_paths?.length > 0 && (
                    <div className="bundle-sanitize-row">
                      已清空 {result.sanitized.stripped_local_paths.length} 处本机绝对路径：
                      {result.sanitized.stripped_local_paths.slice(0, 6).map((p, i) => (
                        <span key={i} className="bundle-chip">{p.flow_name || p.task_name} · {p.label || p.key}</span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {result.sanitized?.path_warnings?.length > 0 && (
                <div className="bundle-warn-box">
                  <AlertTriangle size={14} />
                  <span>
                    提醒：脚本代码体内仍有 {result.sanitized.path_warnings.length} 处路径字面量（未强行改写代码以防语法损坏），建议抽查确认。
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-foot bundle-modal-foot">
          <div>
            {target?.auto_task_id && (
              <button type="button" className="btn ghost small" onClick={handleLightAutoExport} disabled={busy}>
                <FileCode2 size={13} /> 仅导出轻量队列 (.meoauto.json)
              </button>
            )}
          </div>
          <div className="row gap-8">
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              {result ? '完成关闭' : '取消'}
            </button>
            <button type="button" className="btn primary" onClick={handleExport} disabled={busy}>
              {busy ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
              {busy ? '正在打包…' : (result ? '重新打包下载' : '打包并导出 .meobundle.json')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
