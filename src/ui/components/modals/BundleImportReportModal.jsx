import React, { useState } from 'react';
import {
  CheckCircle2, AlertTriangle, XCircle, Info, RefreshCw, ShieldAlert,
  Settings, MonitorCog, ExternalLink, X, Sparkles, PackageCheck,
} from 'lucide-react';
import { api } from '../../api.js';

function StatusIcon({ status }) {
  if (status === 'ok') return <CheckCircle2 size={16} className="bundle-ic-ok" />;
  if (status === 'error') return <XCircle size={16} className="bundle-ic-err" />;
  if (status === 'warn') return <AlertTriangle size={16} className="bundle-ic-warn" />;
  return <Info size={16} className="bundle-ic-info" />;
}

export default function BundleImportReportModal({
  report, // result from POST /api/bundles/import
  onClose,
  onOpenSettings,
  onOpenChildSession,
  onOpenFlow,
  onOpenAutoTasks,
  toast,
}) {
  const [envCheck, setEnvCheck] = useState(report?.env_check || null);
  const [checking, setChecking] = useState(false);

  const imp = report?.imported || {};
  const counts = envCheck?.summary_counts || { ok: 0, warn: 0, error: 0, info: 0 };

  const handleRecheck = async () => {
    setChecking(true);
    try {
      const res = await api.envCheckBundle({
        project_id: report?.project_id || '',
        flow_ids: imp.flows || [],
        auto_task_ids: imp.auto_tasks || [],
        import_result: report,
      });
      if (res?.env_check) setEnvCheck(res.env_check);
      toast?.('已完成本机环境重新体检', 'info');
    } catch (e) {
      toast?.(`重新体检失败：${e.message || e}`, 'error');
    } finally {
      setChecking(false);
    }
  };

  const handleAction = async (act) => {
    if (!act?.type) return;
    if (act.type === 'relaunch_admin') {
      if (typeof window.meoDesktop?.relaunchAsAdmin === 'function') {
        try {
          await window.meoDesktop.relaunchAsAdmin();
        } catch (e) {
          toast?.(`请求提权重启失败：${e.message || e}`, 'error');
        }
      } else {
        toast?.('请右键以「管理员身份运行」重新启动妙妙助手', 'warn');
      }
      return;
    }
    if (act.type === 'open_settings') {
      onClose?.();
      onOpenSettings?.();
      return;
    }
    if (act.type === 'open_child_session') {
      onClose?.();
      onOpenChildSession?.();
    }
  };

  const overallBannerClass = envCheck?.overall === 'error'
    ? 'err'
    : envCheck?.overall === 'warn'
      ? 'warn'
      : 'ok';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal bundle-modal import-report" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="row gap-8">
            <div className="bundle-modal-icon success">
              <PackageCheck size={18} />
            </div>
            <div>
              <div className="bundle-modal-title">
                资源包导入完成{report?.bundle_name ? ` · ${report.bundle_name}` : ''}
              </div>
              <div className="bundle-modal-sub">
                {envCheck ? '已检查本机环境。请先预演，再决定是否启用定时。' : '环境检查未完成，请重新体检。'}
              </div>
            </div>
          </div>
          <div className="row gap-6">
            <button type="button" className="btn small" onClick={handleRecheck} disabled={checking}>
              <RefreshCw size={13} className={checking ? 'spin' : ''} /> 重新体检
            </button>
            <button type="button" className="icon-btn" onClick={onClose}><X size={16} /></button>
          </div>
        </div>

        <div className="modal-body bundle-modal-body">
          {/* Import stats summary */}
          <div className="bundle-stats-grid compact">
            <div><span>任务流</span><b>{(imp.flows || []).length}</b></div>
            <div><span>自动任务</span><b>{(imp.auto_tasks || []).length}</b></div>
            <div><span>图片素材</span><b>{(imp.assets || []).length}</b></div>
            <div><span>沙盒数据</span><b>{(imp.data_files || []).length}</b></div>
            <div><span>界面路由图</span><b>{(imp.ui_graphs || []).length}</b></div>
            <div><span>知识条目</span><b>{(imp.knowledge || []).length}</b></div>
          </div>

          {report?.preserved_user_configs > 0 && (
            <div className="bundle-info-banner">
              <Sparkles size={14} />
              <span>无损升级模式已保留你本机原有的 <b>{report.preserved_user_configs}</b> 项策略与参数配置。</span>
            </div>
          )}

          {/* Cross-device environment checklist */}
          {envCheck && (
            <div className="bundle-env-section">
              <div className={`bundle-env-banner ${overallBannerClass}`}>
                <div className="row gap-8">
                  <StatusIcon status={envCheck.overall} />
                  <strong>
                    {envCheck.overall === 'error'
                      ? `本机环境存在 ${counts.error} 项阻断问题，请先处理后再运行`
                      : envCheck.overall === 'warn'
                        ? `尚有 ${counts.warn} 项需要核对，请先查看详情`
                        : '本次环境检查通过，实际运行前请核对目标和参数。'}
                  </strong>
                </div>
                {envCheck.reference_resolution && (
                  <span className="bundle-ver-pill">基准分辨率 {envCheck.reference_resolution}</span>
                )}
              </div>

              <div className="bundle-check-list">
                {(envCheck.checks || []).map((ck) => (
                  <div key={ck.id} className={`bundle-check-item ${ck.status}`}>
                    <div className="bundle-check-main">
                      <StatusIcon status={ck.status} />
                      <div className="bundle-check-copy">
                        <div className="bundle-check-title">{ck.title}</div>
                        <div className="bundle-check-summary">{ck.summary}</div>
                        {ck.detail && <div className="bundle-check-detail">{ck.detail}</div>}
                        {Array.isArray(ck.items) && ck.items.length > 0 && (
                          <div className="bundle-path-links">
                            {ck.items.map((it, idx) => (
                              <button
                                key={`${it.flow_id}-${it.key}-${idx}`}
                                type="button"
                                className="bundle-path-btn"
                                onClick={() => { onClose?.(); onOpenFlow?.(it.flow_id); }}
                                title="点击跳转到该任务流配置本机路径"
                              >
                                <ExternalLink size={11} />
                                <span>{it.flow_name} · {it.label}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    {ck.action && (
                      <button
                        type="button"
                        className={`btn small ${ck.status === 'error' ? 'primary' : ''}`}
                        onClick={() => handleAction(ck.action)}
                      >
                        {ck.action.type === 'relaunch_admin' && <ShieldAlert size={13} />}
                        {ck.action.type === 'open_settings' && <Settings size={13} />}
                        {ck.action.type === 'open_child_session' && <MonitorCog size={13} />}
                        {ck.action.label}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {Array.isArray(report?.warnings) && report.warnings.length > 0 && (
            <div className="bundle-warn-box column">
              <div className="row gap-6"><AlertTriangle size={14} /> <strong>导入附加提醒（{report.warnings.length}）</strong></div>
              <ul>
                {report.warnings.slice(0, 8).map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </div>
          )}
        </div>

        <div className="modal-foot bundle-modal-foot">
          <div className="muted-tiny">
            再次打开「导入」可回滚最近一次变更。修改过的文件会受保护。
          </div>
          <div className="row gap-8">
            {(imp.auto_tasks || []).length > 0 && (
              <button
                type="button"
                className="btn"
                onClick={() => { onClose?.(); onOpenAutoTasks?.(); }}
              >
                前往自动任务中心
              </button>
            )}
            <button type="button" className="btn primary" onClick={onClose}>
              我知道了
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
