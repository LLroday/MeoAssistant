import React, { useState } from 'react';
import {
  Package, Download, ShieldCheck, AlertTriangle, CheckCircle2, X, Loader2, Layers, FileCode2,
} from 'lucide-react';
import { api } from '../../api.js';
import BundleImageReview from './BundleImageReview.jsx';
import { prepareImageReview, reviewSubmission, checkExportReceipt } from './bundlePrivacyReview.mjs';

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function triggerJsonDownload(obj, filename) {
  const text = JSON.stringify(obj);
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

function ExportOption({ title, children, checked, onChange, disabled, nested }) {
  return (
    <label className={'bundle-opt-card' + (nested ? ' nested' : '')}>
      <span className="bundle-opt-text">
        <span className="bundle-opt-title">{title}</span>
        <span className="bundle-opt-desc">{children}</span>
      </span>
      <span className="meo-switch">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
        <span className="meo-switch-track" />
      </span>
    </label>
  );
}

function PrivacyReport({ privacy }) {
  return (
    <div className="bundle-sanitize-box">
      <strong className="bundle-sanitize-title"><ShieldCheck size={14} />隐私审查完成</strong>
      <span>确认 {privacy.reviewed_images} 张去重图片，遮挡 {privacy.masked_images} 张，排除 {privacy.excluded_routes} 条路线。</span>
      {privacy.regressions.map(item => <span key={item.graph_id} className="bundle-sanitize-row">
        {item.graph_id} · 评测 {item.evaluated_refs} 份参考图 · 遮挡前漏判 {item.before_misses}，
        遮挡后漏判 {item.after_misses} · 新增漏判 {item.new_misses} · 新增冲突 {item.new_collisions}
      </span>)}
    </div>
  );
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
  const [strict, setStrict] = useState(true);
  const [includeRoutes, setIncludeRoutes] = useState(false);
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { summary, sanitized, sizeBytes, filename }

  const scopeLabel = target?.auto_task_id
    ? `自动任务完整一条龙：${target.name || target.auto_task_id}`
    : target?.project_id
      ? `整个项目资源包：${target.name || target.project_id}`
      : `任务流资源包：${target?.name || target?.flow_id || ''}`;

  const blocked = review && (review.issues.length > 0 || review.images.some(image => !image.approved));
  const handleExport = async () => {
    if (busy || blocked) return;
    setBusy(true);
    setError('');
    try {
      const reviews = review ? reviewSubmission(review) : null;
      const payload = {
        ...(target?.project_id ? { project_id: target.project_id } : {}),
        ...(target?.flow_id ? { flow_id: target.flow_id } : {}),
        ...(target?.auto_task_id ? { auto_task_id: target.auto_task_id } : {}),
        ...(target?.name ? { name: target.name } : {}),
        include_auto_tasks: includeAutoTasks,
        include_knowledge: includeKnowledge,
        include_routes: includeRoutes,
        sanitize: strict || sanitize,
        strip_local_paths: strict || (sanitize && stripLocalPaths),
        privacy_mode: strict ? (review ? 'strict' : 'review') : 'standard',
        ...(reviews ? { image_reviews: reviews } : {}),
      };
      const bundle = await api.exportBundle(payload);
      if (strict && !review) {
        setReview(prepareImageReview(bundle));
        return;
      }
      checkExportReceipt(bundle, reviews);
      const baseName = String(target?.name || target?.project_id || target?.flow_id || target?.auto_task_id || 'bundle')
        .replace(/[\\/:*?"<>|]/g, '_');
      const filename = `${baseName}.meobundle.json`;
      const sizeBytes = triggerJsonDownload(bundle, filename);
      setReview(null);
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
      setError(e.name === 'TimeoutError' ? '等待导出结果超时，未下载文件。请检查识别环境并重试。' : String(e.message || e));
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
    <div className="modal-backdrop" onClick={busy || review ? undefined : onClose}>
      <div className={'modal bundle-modal bp-export' + (review ? ' bp-review' : '')}
        role="dialog" aria-modal="true" aria-label="打包分享完整资源包" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <div className="row gap-8 flex-1">
            <div className="bundle-modal-icon">
              <Package size={18} />
            </div>
            <div className="min-w-0">
              <div className="bundle-modal-title">{review ? '分享前隐私审查' : '打包分享完整资源包'}</div>
              <div className="bundle-modal-sub">{scopeLabel}</div>
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose} disabled={busy}><X size={16} /></button>
        </div>

        <div key={review ? 'review' : result ? 'done' : 'options'} className="modal-body bundle-modal-body">
          {!review && !result && <>
            <div className="bundle-info-banner">
              <Layers size={15} />
              <span>打包关联流程、子流程、模板、界面路由图和数据。导入后可查看跨设备环境体检。</span>
            </div>
            <div className="bundle-opt-list">
              <ExportOption title="分享前隐私审查（推荐）" checked={strict} disabled={busy}
                onChange={enabled => { setStrict(enabled); setError(''); }}>
                先检查风险字段和图片，再导出。可框选实色遮挡区域，只修改分享包。仍需人工核对图片和脚本。
              </ExportOption>
              {!strict && <div className="bundle-warn-box">
                <AlertTriangle size={15} />普通打包不逐图检查，可能包含账号和截图原文。请勿直接公开分享。
              </div>}
              <ExportOption title="清理运行缓存和服务认证信息" checked={strict || sanitize} nested
                disabled={busy || strict} onChange={setSanitize}>
                跳过断点、校准缓存和历史报告。移除本地服务环境变量、探活请求头及敏感地址。
              </ExportOption>
              {(strict || sanitize) && <ExportOption title="清除配置中的本机绝对路径" nested
                checked={strict || stripLocalPaths} disabled={busy || strict} onChange={setStripLocalPaths}>
                导入时根据接收端环境提示补填。请另行核对代码和说明中的本机信息。
              </ExportOption>}
              <ExportOption title="包含自动任务树" checked={includeAutoTasks} disabled={busy} onChange={setIncludeAutoTasks}>
                保留父子编排、顺序和步骤覆写，清除运行历史与今日进度，导入后定时开关默认关闭。
              </ExportOption>
              <ExportOption title="包含项目知识库" checked={includeKnowledge} disabled={busy} onChange={setIncludeKnowledge}>
                将项目操作说明随包导出。请核对正文、图片和实测记录。
              </ExportOption>
              <ExportOption title="包含个人路线" checked={includeRoutes} disabled={busy} onChange={setIncludeRoutes}>
                {includeRoutes ? '路线可能包含个人轨迹，分享前请确认已获授权。' : '保留地图，接收方可自行添加或录制路线。'}
              </ExportOption>
            </div>
          </>}

          {review && <BundleImageReview review={review} setReview={setReview} disabled={busy} />}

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

              {result.sanitized.privacy && <PrivacyReport privacy={result.sanitized.privacy} />}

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

        {error && <div role="alert" className="bundle-warn-box bp-error"><AlertTriangle size={15} />{error}</div>}
        <div className="modal-foot bundle-modal-foot">
          <div>
            {review || result ? (
              <button type="button" className="btn small" disabled={busy}
                onClick={() => { setReview(null); setResult(null); setError(''); }}>
                {review ? '返回设置并重置审查' : '重新打包'}
              </button>
            ) : target?.auto_task_id && (
              <button type="button" className="btn ghost small" onClick={handleLightAutoExport} disabled={busy}
                title="仅包含队列，跳过完整包的图片和隐私检查">
                <FileCode2 size={13} /> 仅导出轻量队列（不审查）
              </button>
            )}
          </div>
          <div className="row gap-8">
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              {result ? '完成关闭' : '取消'}
            </button>
            {!result && <button type="button" className="btn primary" onClick={handleExport} disabled={busy || blocked}>
              {busy ? <Loader2 size={14} className="spin" /> : strict && !review ? <ShieldCheck size={14} /> : <Download size={14} />}
              {busy ? (review ? '正在复核并打包…' : '正在处理…') :
                strict ? (review ? '复核并导出' : '检查分享内容') : '普通打包并导出'}
            </button>}
          </div>
        </div>
      </div>
    </div>
  );
}
