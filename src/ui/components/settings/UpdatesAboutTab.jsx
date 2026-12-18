import React, { useEffect, useState } from 'react';
import {
  Download, RefreshCw, RotateCcw, ExternalLink, Heart, CheckCircle2, AlertTriangle, Loader2, GitBranch, ShieldCheck,
} from 'lucide-react';

const REPO_URL = 'https://github.com/LLroday/MeoAssistant';
const RELEASES_URL = `${REPO_URL}/releases`;
const ISSUES_URL = `${REPO_URL}/issues`;
const SPONSOR_URL = 'https://afdian.com/a/Meooo';

function formatBytes(n) {
  const num = Number(n || 0);
  if (!num) return '0 B';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

export default function UpdatesAboutTab({ health, settings, onChangeSetting, toast }) {
  const [upd, setUpd] = useState(null);
  const [busy, setBusy] = useState(false);
  const [isElevated, setIsElevated] = useState(false);
  const [elevating, setElevating] = useState(false);

  useEffect(() => {
    let active = true;
    const desk = window.meoDesktop;
    if (desk?.getBackendInfo) {
      desk.getBackendInfo().then((info) => {
        if (active && info) setIsElevated(Boolean(info.isElevated));
      }).catch(() => {});
    }
    if (desk?.getUpdateState) {
      desk.getUpdateState().then((s) => {
        if (active && s) setUpd(s);
      }).catch(() => {});
    }
    const off = desk?.onUpdateState ? desk.onUpdateState((s) => {
      if (active && s) setUpd(s);
    }) : () => {};
    return () => {
      active = false;
      off();
    };
  }, []);

  const openUrl = (url) => {
    if (window.meoDesktop?.openExternal) {
      void window.meoDesktop.openExternal(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleCheck = async () => {
    if (!window.meoDesktop?.checkForUpdates) {
      toast?.('当前非桌面客户端环境，请前往 GitHub Releases 查看版本', 'info');
      return;
    }
    setBusy(true);
    try {
      const next = await window.meoDesktop.checkForUpdates({
        mirrorUrl: settings?.update_mirror_url || '',
      });
      if (next) setUpd(next);
      if (next?.status === 'not-available') {
        toast?.('当前已是最新版本', 'success');
      } else if (next?.status === 'available') {
        toast?.(`发现新版本 v${next.latestVersion}`, 'info');
      } else if (next?.status === 'dev') {
        toast?.('开发模式下跳过自动更新检查，请使用打包安装版测试', 'info');
      } else if (next?.status === 'error') {
        toast?.(`检查更新失败：${next.error || '网络异常'}`, 'error');
      }
    } catch (e) {
      toast?.(`检查更新失败：${e.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    if (!window.meoDesktop?.downloadUpdate) return;
    const res = await window.meoDesktop.downloadUpdate();
    if (res && !res.ok && res.error) {
      toast?.(`下载失败：${res.error}`, 'error');
    }
  };

  const handleInstall = async () => {
    if (!window.meoDesktop?.installUpdate) return;
    const res = await window.meoDesktop.installUpdate();
    if (res && !res.ok && res.error) {
      toast?.(`安装失败：${res.error}`, 'error');
    }
  };

  const handleRelaunchAdmin = async () => {
    if (!window.meoDesktop?.relaunchAsAdmin) return;
    setElevating(true);
    try {
      const res = await window.meoDesktop.relaunchAsAdmin();
      if (res?.alreadyElevated) {
        setIsElevated(true);
        toast?.('当前已以管理员身份运行', 'info');
      } else if (res && !res.ok) {
        toast?.(res.error || '未能切换至管理员权限', 'warn');
      }
    } catch (e) {
      toast?.(`管理员重启失败：${e.message || e}`, 'error');
    } finally {
      setElevating(false);
    }
  };

  const version = upd?.currentVersion || health?.version || '1.0.0';
  const status = upd?.status || (window.meoDesktop ? 'idle' : 'web');
  const isChecking = busy || status === 'checking';
  const isDownloading = status === 'downloading';

  return (
    <div className="form-grid">
      <h3>软件更新与开源社区</h3>
      <p className="muted-sm">
        妙妙助手以 <strong>AGPL-3.0</strong> 协议开源共创，支持通过 GitHub Releases（及自定义加速镜像）进行差量自动更新。
      </p>

      <div className="bench-box">
        <div className="row justify-between mb-8">
          <div>
            <strong>当前版本：v{version}</strong>
            <span className="muted-sm" style={{ marginLeft: 10 }}>
              {status === 'dev' && '开发调试模式'}
              {status === 'idle' && '尚未检查更新'}
              {status === 'checking' && '正在检查更新…'}
              {status === 'not-available' && '已是最新版本'}
              {status === 'available' && `发现新版本 v${upd?.latestVersion}`}
              {status === 'downloading' && `正在下载更新… ${Math.round(upd?.percent || 0)}%`}
              {status === 'downloaded' && `v${upd?.latestVersion} 已下载就绪`}
              {status === 'error' && '检查/下载失败'}
              {status === 'web' && '浏览器访问模式'}
            </span>
          </div>
          <div className="row gap-6">
            <button
              type="button"
              className="btn small"
              disabled={isChecking || isDownloading}
              onClick={handleCheck}
            >
              {isChecking ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} 检查更新
            </button>
            {status === 'available' && (
              <button type="button" className="btn primary small" onClick={handleDownload}>
                <Download size={12} /> 下载更新
              </button>
            )}
            {status === 'downloaded' && (
              <button type="button" className="btn primary small" onClick={handleInstall}>
                <RotateCcw size={12} /> 重启并安装
              </button>
            )}
          </div>
        </div>

        {isDownloading && (
          <div className="mt-8">
            <div style={{ height: 6, background: 'var(--bg-subtle, rgba(128,128,128,0.18))', borderRadius: 4, overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  width: `${Math.min(100, Math.max(2, Math.round(upd?.percent || 0)))}%`,
                  background: 'var(--accent, #5b6cff)',
                  transition: 'width 0.2s ease',
                }}
              />
            </div>
            <div className="muted-sm mt-4">
              {formatBytes(upd?.transferred)} / {formatBytes(upd?.total)} · {formatBytes(upd?.bytesPerSecond)}/s
            </div>
          </div>
        )}

        {status === 'not-available' && (
          <div className="row gap-6 muted-sm mt-6">
            <CheckCircle2 size={14} /> 当前已是最新正式版本。
          </div>
        )}

        {status === 'error' && upd?.error && (
          <div className="row gap-6 mt-6" style={{ color: 'var(--danger, #dc2626)', fontSize: 12 }}>
            <AlertTriangle size={14} />
            <span>{upd.error}</span>
          </div>
        )}

        {upd?.releaseNotes && (status === 'available' || status === 'downloaded') && (
          <div className="mt-10">
            <div className="muted-sm mb-4">更新日志：</div>
            <pre className="code-block" style={{ maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
              {upd.releaseNotes}
            </pre>
          </div>
        )}
      </div>

      <div className="settings-card">
        <label className="settings-toggle-row">
          <span className="meo-switch sm">
            <input
              type="checkbox"
              checked={settings?.auto_check_updates !== false}
              onChange={(e) => onChangeSetting?.('auto_check_updates', e.target.checked)}
            />
            <span className="meo-switch-track" />
          </span>
          <span className="settings-toggle-text">
            <strong>启动时自动静默检查新版本</strong>
            <span className="settings-toggle-desc">仅在后台检查是否有新版可用，不会自动强制下载或打断当前操作</span>
          </span>
        </label>

        <div className="field mt-10">
          <label>自定义更新镜像源（可选，用于国内加速）</label>
          <input
            type="text"
            className="input mono"
            value={settings?.update_mirror_url || ''}
            onChange={(e) => onChangeSetting?.('update_mirror_url', e.target.value)}
            placeholder="留空默认使用 GitHub Releases，或填写含 latest.yml 的镜像地址（如 https://dl.example.com/meo）"
          />
          <span className="field-help">修改后点击右下角「保存设置」并重新检查更新即可生效。</span>
        </div>
      </div>

      {window.meoDesktop && (
        <div className="bench-box">
          <div className="row justify-between gap-12">
            <div className="min-w-0 flex-1">
              <div style={{ fontWeight: 600, fontSize: 13 }}>运行权限状态</div>
              <div className="settings-toggle-desc mt-4">
                {isElevated
                  ? '当前已以管理员身份运行，可正常操控管理员权限启动的游戏/应用窗口。'
                  : '当前为普通用户权限；若目标游戏以管理员身份运行导致键鼠无法生效，可一键提权重启。'}
              </div>
            </div>
            <button
              type="button"
              className={`btn small ${isElevated ? '' : 'primary'}`}
              disabled={isElevated || elevating}
              onClick={handleRelaunchAdmin}
            >
              {elevating ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
              {isElevated ? '已为管理员权限' : '以管理员身份重启'}
            </button>
          </div>
        </div>
      )}

      <div className="bench-box mt-10">
        <div className="row justify-between mb-8">
          <strong>开源仓库与社区共创</strong>
          <span className="muted-sm">AGPL-3.0 License</span>
        </div>
        <p className="muted-sm mb-8">
          欢迎提交 Issue、贡献通用引擎代码与节点、或分享你的任务流配置。如果妙妙助手帮你节省了大量时间，欢迎 Star 或自愿赞助支持项目持续维护与 AI Token 成本。
        </p>
        <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
          <button type="button" className="btn small" onClick={() => openUrl(REPO_URL)}>
            <GitBranch size={12} /> GitHub 仓库 <ExternalLink size={11} />
          </button>
          <button type="button" className="btn small" onClick={() => openUrl(RELEASES_URL)}>
            <Download size={12} /> 版本发布页 <ExternalLink size={11} />
          </button>
          <button type="button" className="btn small" onClick={() => openUrl(ISSUES_URL)}>
            <ExternalLink size={12} /> 问题反馈与共建
          </button>
          <button type="button" className="btn small" onClick={() => openUrl(SPONSOR_URL)}>
            <Heart size={12} /> 爱发电自愿赞助 <ExternalLink size={11} />
          </button>
        </div>
      </div>

      <div className="bench-box mt-10">
        <div className="row justify-between mb-6">
          <strong>开源致谢与设计借鉴</strong>
          <span className="muted-sm">详见 docs/ACKNOWLEDGMENTS.md</span>
        </div>
        <p className="muted-sm" style={{ margin: 0, lineHeight: 1.65 }}>
          妙妙助手以 <strong>AGPL-3.0</strong> 协议开源，内置模型目录与桌面自动化 Agent 架构吸收并感谢了开源社区的多项优秀工程实践，所有第三方开源数据、依赖组件与许可证声明均如实归档于仓库 <code>docs/ACKNOWLEDGMENTS.md</code> 与对应 <code>NOTICE</code> 文件中。
        </p>
      </div>
    </div>
  );
}
