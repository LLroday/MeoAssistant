import React, { useCallback, useEffect, useState } from 'react';
import {
  MonitorCog, RefreshCw, Wrench, Plug, Unplug, Eye, EyeOff, Trash2,
  ShieldAlert, ShieldCheck, CheckCircle2, XCircle, AlertTriangle, Loader2,
  ChevronDown, ChevronRight, Save, Radio, Sparkles,
} from 'lucide-react';
import { api } from '../../api.js';
import { Select } from '../common/Select.jsx';

const RESOLUTION_OPTIONS = [
  { value: '1280x720', label: '1280 × 720（低性能占用 · 自动等比缩放）' },
  { value: '1600x900', label: '1600 × 900（均衡清晰度）' },
  { value: '1920x1080', label: '1920 × 1080（标准清晰度 · 推荐）' },
  { value: '2560x1440', label: '2560 × 1440（高分辨率 · 较高显存占用）' },
];

const FPS_OPTIONS = [
  { value: '30', label: '30 FPS' },
  { value: '60', label: '60 FPS' },
];

const IDLE_POLICY_OPTIONS = [
  { value: 'logoff', label: '空闲自动优雅关应用并注销（推荐 · 0% 占用，保留登录态）' },
  { value: 'close_apps', label: '空闲自动关闭应用，保留空子会话快速待命' },
  { value: 'keep', label: '保持运行（不自动关闭应用或注销）' },
];

const IDLE_TIMEOUT_OPTIONS = [
  { value: '60', label: '1 分钟后' },
  { value: '180', label: '3 分钟后' },
  { value: '300', label: '5 分钟后（推荐）' },
  { value: '600', label: '10 分钟后' },
  { value: '1800', label: '30 分钟后' },
];

export default function ChildSessionWorkspace({
  status = null,
  onStatusChange,
  toast,
}) {
  const [localStatus, setLocalStatus] = useState(status);
  const [checking, setChecking] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [togglingPreview, setTogglingPreview] = useState(false);
  const [closingOthers, setClosingOthers] = useState(false);
  const [togglingBlankPwd, setTogglingBlankPwd] = useState(false);
  const [togglingCdr, setTogglingCdr] = useState(false);
  const [cleaningPopups, setCleaningPopups] = useState(false);
  const [closingApps, setClosingApps] = useState(false);
  const [advOpen, setAdvOpen] = useState(false);
  const [savingCfg, setSavingCfg] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [retryingAgent, setRetryingAgent] = useState(false);

  const [resolution, setResolution] = useState('1920x1080');
  const [fps, setFps] = useState(30);
  const [cleanStartup, setCleanStartup] = useState(true);
  const [guardAdminStartup, setGuardAdminStartup] = useState(false);
  const [autoConnectOnRun, setAutoConnectOnRun] = useState(true);
  const [idlePolicy, setIdlePolicy] = useState('logoff');
  const [idleTimeoutSec, setIdleTimeoutSec] = useState(300);
  const [logoffOnAppExit, setLogoffOnAppExit] = useState(true);
  const [excludedStartupItems, setExcludedStartupItems] = useState([]);
  const [startupOpen, setStartupOpen] = useState(false);
  const [startupLoading, setStartupLoading] = useState(false);
  const [startupData, setStartupData] = useState(null);
  const [port, setPort] = useState(39642);
  const [watchdogMs, setWatchdogMs] = useState(2500);

  const applyStatus = useCallback((st) => {
    if (!st) return;
    setLocalStatus(st);
    onStatusChange?.(st);
    if (st.config) {
      setResolution(st.config.resolution || '1920x1080');
      setFps(Number(st.config.fps) >= 60 ? 60 : 30);
      setCleanStartup(st.config.cleanStartup !== false);
      setGuardAdminStartup(Boolean(st.config.guardAdminStartup));
      setAutoConnectOnRun(st.config.autoConnectOnRun !== false);
      setIdlePolicy(st.config.idlePolicy || 'logoff');
      setIdleTimeoutSec(Number(st.config.idleTimeoutSec || 300));
      setLogoffOnAppExit(st.config.logoffOnAppExit !== false);
      setExcludedStartupItems(Array.isArray(st.config.excludedStartupItems) ? st.config.excludedStartupItems : []);
      setPort(Number(st.config.port || 39642));
      setWatchdogMs(Number(st.config.watchdogTimeoutMs || 2500));
    }
  }, [onStatusChange]);

  useEffect(() => {
    if (status) applyStatus(status);
  }, [status, applyStatus]);

  const handleCheckEnv = useCallback(async (silent = false) => {
    setChecking(true);
    try {
      const res = await api.checkChildSessionEnv();
      if (res?.status) applyStatus(res.status);
      if (!silent) {
        toast?.(res?.env?.allPassed ? '子会话环境检测全部通过' : '已完成子会话环境检测', res?.env?.allPassed ? 'success' : 'info');
      }
    } catch (e) {
      if (!silent) toast?.(`环境检测失败：${e.message}`, 'error');
    } finally {
      setChecking(false);
    }
  }, [applyStatus, toast]);

  useEffect(() => {
    if (!localStatus || !localStatus.env) {
      void handleCheckEnv(true);
    }
  }, []);

  const handleRepair = async () => {
    setRepairing(true);
    try {
      const res = await api.repairChildSession({ fps });
      if (res?.status) applyStatus(res.status);
      const actCount = (res?.actions || []).length;
      if (res?.ok) {
        toast?.(actCount > 0 ? `一键修复完成（执行了 ${actCount} 项修复）` : '所有子会话前置环境已就绪，无需额外修复', 'success');
      } else {
        toast?.(`修复完成但存在警告：${(res?.errors || []).join('；') || res?.error || '请检查权限'}`, 'warn');
      }
    } catch (e) {
      toast?.(`一键修复失败：${e.message}`, 'error');
    } finally {
      setRepairing(false);
    }
  };

  const handleConnect = async () => {
    setConnecting(true);
    try {
      const res = await api.connectChildSession({ resolution, fps, cleanStartup, guardAdminStartup });
      if (res?.status) applyStatus(res.status);
      toast?.('已发起 Windows 子会话本地回环 RDP 连接', 'success');
    } catch (e) {
      toast?.(`连接子会话失败：${e.message}`, 'error');
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async (logoff = false) => {
    setDisconnecting(true);
    try {
      const res = await api.disconnectChildSession({ logoff });
      if (res?.status) applyStatus(res.status);
      const confirmedLogoff = res?.logoffConfirmed === true || res?.status?.logoffConfirmed === true;
      if (res?.logoffDowngraded === true || res?.status?.logoffDowngraded === true) {
        toast?.('已断开连接，但因宿主未确认子会话 ID，已跳过会话注销（保留受管状态）', 'warn');
      } else if (res?.skipped === true || res?.status?.skipped === true || res?.ok === false || (logoff && !confirmedLogoff)) {
        const reason = res?.reason || res?.status?.reason || (logoff ? 'logoff_unconfirmed' : 'session_id_mismatch');
        toast?.(
          reason === 'session_id_mismatch'
            ? '断开操作已跳过：当前子会话 ID 已变更，已拒绝跨会话注销，请刷新状态后重试'
            : `断开/注销未确认完成（${reason}），已保留受管保护状态`,
          'warn',
        );
      } else {
        toast?.(logoff ? '已断开并注销 Windows 子会话' : '已断开 Windows 子会话连接', 'info');
      }
    } catch (e) {
      toast?.(`断开连接失败：${e.message}`, 'error');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleCleanStartupChange = async (checked) => {
    setCleanStartup(checked);
    try {
      const res = await api.saveChildSessionConfig({ cleanStartup: checked });
      if (res?.status) applyStatus(res.status);
    } catch { /* ignore */ }
  };

  const handleGuardAdminChange = async (checked) => {
    setGuardAdminStartup(checked);
    try {
      const res = await api.saveChildSessionConfig({ guardAdminStartup: checked });
      if (res?.status) applyStatus(res.status);
    } catch { /* ignore */ }
  };

  const loadStartupItems = useCallback(async () => {
    setStartupLoading(true);
    try {
      const res = await api.childSessionStartupItems();
      setStartupData(res);
    } catch (e) {
      toast?.(`扫描自启项失败：${e.message}`, 'error');
    } finally {
      setStartupLoading(false);
    }
  }, [toast]);

  const handleToggleStartupPanel = () => {
    const next = !startupOpen;
    setStartupOpen(next);
    if (next && !startupData && !startupLoading) {
      void loadStartupItems();
    }
  };

  const handleToggleStartupItemGuard = async (itemId, shouldGuard) => {
    const set = new Set(excludedStartupItems);
    if (shouldGuard) set.delete(itemId);
    else set.add(itemId);
    const nextList = [...set];
    setExcludedStartupItems(nextList);
    try {
      const res = await api.saveChildSessionConfig({ excludedStartupItems: nextList });
      if (res?.status) applyStatus(res.status);
    } catch { /* ignore */ }
  };

  const handleTogglePreview = async () => {
    setTogglingPreview(true);
    try {
      const nextShow = !Boolean(cur?.previewVisible);
      const res = await api.setChildSessionPreview(nextShow);
      if (res?.status) applyStatus(res.status);
    } catch (e) {
      toast?.(`切换预览失败：${e.message}`, 'error');
    } finally {
      setTogglingPreview(false);
    }
  };

  const handleCloseOthers = async () => {
    setClosingOthers(true);
    try {
      const res = await api.closeOtherChildSessions();
      if (res?.status) applyStatus(res.status);
      const cnt = (res?.closed || []).length;
      toast?.(cnt > 0 ? `已注销关闭 ${cnt} 个其他子会话` : '当前没有其他残留子会话', 'info');
    } catch (e) {
      toast?.(`关闭其他子会话失败：${e.message}`, 'error');
    } finally {
      setClosingOthers(false);
    }
  };

  const handleBlankPasswordToggle = async (allow) => {
    setTogglingBlankPwd(true);
    try {
      const res = await api.setChildSessionBlankPassword(allow);
      if (res?.status) applyStatus(res.status);
      toast?.(allow ? '已允许无密码账户本地远程登录' : '已重新禁止无密码远程登录', 'success');
    } catch (e) {
      toast?.(`修改安全策略失败：${e.message}`, 'error');
    } finally {
      setTogglingBlankPwd(false);
    }
  };

  const handleCrossDeviceToggle = async (enabled) => {
    setTogglingCdr(true);
    try {
      const res = await api.setChildSessionCrossDeviceResume(enabled);
      if (res?.status) applyStatus(res.status);
      toast?.(
        enabled
          ? '已恢复 Win11 跨设备恢复组件默认设置'
          : '已抑制 Win11 CrossDeviceResume 组件（子会话登录不再弹出 CBS 权限报错框）',
        'success',
      );
    } catch (e) {
      toast?.(`修改跨设备组件设置失败：${e.message}`, 'error');
    } finally {
      setTogglingCdr(false);
    }
  };

  const handleCleanPopups = async () => {
    setCleaningPopups(true);
    try {
      const res = await api.cleanChildSessionPopups();
      const dCnt = (res?.dismissedDialogs || []).length;
      const pCnt = (res?.closedProcesses || []).length;
      toast?.(
        (dCnt + pCnt) > 0
          ? `已清理 ${dCnt} 个系统报错弹窗、${pCnt} 个冲突自启进程`
          : '子会话桌面干净，未发现残留系统报错弹窗',
        'success',
      );
    } catch (e) {
      toast?.(`清理弹窗失败：${e.message}`, 'error');
    } finally {
      setCleaningPopups(false);
    }
  };

  const handleCloseSessionApps = async () => {
    setClosingApps(true);
    try {
      const res = await api.closeChildSessionApps({ waitMs: 2500, force: false });
      const cnt = (res?.closed || []).length;
      toast?.(
        cnt > 0
          ? `已优雅关闭子会话内 ${cnt} 个应用（浏览器登录态已落盘，GPU/内存已释放）`
          : '子会话内当前没有正在运行的用户应用窗口',
        'success',
      );
    } catch (e) {
      toast?.(`关闭子会话应用失败：${e.message}`, 'error');
    } finally {
      setClosingApps(false);
    }
  };

  const handleLifecycleChange = async (patch) => {
    if (patch.autoConnectOnRun !== undefined) setAutoConnectOnRun(Boolean(patch.autoConnectOnRun));
    if (patch.idlePolicy !== undefined) setIdlePolicy(String(patch.idlePolicy));
    if (patch.idleTimeoutSec !== undefined) setIdleTimeoutSec(Number(patch.idleTimeoutSec));
    if (patch.logoffOnAppExit !== undefined) setLogoffOnAppExit(Boolean(patch.logoffOnAppExit));
    try {
      const res = await api.saveChildSessionConfig(patch);
      if (res?.status) applyStatus(res.status);
    } catch { /* ignore */ }
  };

  const handleResolutionChange = async (val) => {
    setResolution(val);
    try {
      const res = await api.saveChildSessionConfig({ resolution: val });
      if (res?.status) applyStatus(res.status);
    } catch { /* ignore */ }
  };

  const handleFpsChange = async (val) => {
    const num = Number(val) >= 60 ? 60 : 30;
    setFps(num);
    try {
      const res = await api.saveChildSessionConfig({ fps: num });
      if (res?.status) applyStatus(res.status);
      toast?.(`已保存目标帧率 ${num} FPS（下次登录子会话时生效）`, 'info');
    } catch { /* ignore */ }
  };

  const handleSaveAdvanced = async () => {
    setSavingCfg(true);
    try {
      const res = await api.saveChildSessionConfig({
        resolution,
        fps,
        port: Number(port) || 39642,
        watchdogTimeoutMs: Number(watchdogMs) || 2500,
      });
      if (res?.status) applyStatus(res.status);
      toast?.('子会话代理配置已保存', 'success');
    } catch (e) {
      toast?.(`保存配置失败：${e.message}`, 'error');
    } finally {
      setSavingCfg(false);
    }
  };

  const handleToggleAutostart = async () => {
    try {
      const res = cur?.autostartInstalled
        ? await api.removeChildSessionAutostart()
        : await api.installChildSessionAutostart();
      if (res?.status) applyStatus(res.status);
      toast?.(cur?.autostartInstalled ? '已卸载子会话代理启动项' : '已安装子会话代理启动项（仅在子会话中生效）', 'success');
    } catch (e) {
      toast?.(`操作失败：${e.message}`, 'error');
    }
  };

  const handlePing = async () => {
    setPinging(true);
    try {
      const res = await api.pingChildSession();
      toast?.(
        res?.connected ? `子会话代理在线 (PID ${res.info?.pid || '?'})` : (res?.error || '子会话代理当前未连接'),
        res?.connected ? 'success' : 'warn',
      );
      const st = await api.childSessionStatus();
      applyStatus(st);
    } catch (e) {
      toast?.(`探测失败：${e.message}`, 'error');
    } finally {
      setPinging(false);
    }
  };

  const handleRetryAgent = async () => {
    setRetryingAgent(true);
    try {
      const res = await api.retryChildSessionAgent();
      if (res?.status) applyStatus(res.status);
      toast?.(
        res?.ok ? '已重新派发子会话代理启动请求，正在等待代理上线…' : `重新拉起代理失败：${res?.launch?.error || '请查看下方诊断信息'}`,
        res?.ok ? 'info' : 'warn',
      );
    } catch (e) {
      toast?.(`重试拉起代理失败：${e.message}`, 'error');
    } finally {
      setRetryingAgent(false);
    }
  };

  const cur = localStatus || {};
  const env = cur.env || null;
  const isRdpConnected = Boolean(cur.rdpConnected);
  const isRdpConnecting = Boolean(cur.rdpConnecting) || connecting;
  const isAgentOnline = Boolean(cur.agentConnected || cur.connected);
  const agentLaunchState = isAgentOnline ? 'online' : String(cur.agentLaunchState || (isRdpConnected ? 'starting' : 'idle'));
  const isAgentTerminalFail = isRdpConnected && !isAgentOnline && (agentLaunchState === 'failed' || agentLaunchState === 'timeout');
  const isConnectedAny = isRdpConnected || isAgentOnline;

  const headerSubtitle = !env
    ? '正在读取本机 Windows 子会话环境信息…'
    : env.allPassed
      ? '环境检测通过，可以连接 Windows 子会话，实现真正的后台无感运行。'
      : `检测到 ${(env.issues || []).length} 项待配置环境，可点击右上角「一键修复」。`;

  const connStatusLabel = isRdpConnecting
    ? '连接中…'
    : (isRdpConnected && isAgentOnline)
      ? `已连接（子会话 #${cur.childSessionId ?? '—'} · 代理在线）`
      : isRdpConnected
        ? agentLaunchState === 'failed'
          ? `已连接 RDP（子会话 #${cur.childSessionId ?? '—'} · 代理拉起失败）`
          : agentLaunchState === 'timeout'
            ? `已连接 RDP（子会话 #${cur.childSessionId ?? '—'} · 代理上线超时）`
            : `已连接 RDP（子会话 #${cur.childSessionId ?? '—'} · 等待代理上线…）`
        : isAgentOnline
          ? `代理已连接（PID ${cur.agentInfo?.pid || '—'}）`
          : '未连接';

  return (
    <div className="cs-workspace">
      <div className="cs-container">
        <header className="cs-header">
          <div className="cs-header-left">
            <div className="cs-hero-icon"><MonitorCog size={22} /></div>
            <div>
              <h1 className="cs-title">Windows 子会话</h1>
              <p className="cs-subtitle">{headerSubtitle}</p>
            </div>
          </div>
          <div className="row gap-8">
            <button
              type="button"
              className="btn"
              disabled={checking}
              onClick={() => handleCheckEnv(false)}
            >
              {checking ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              检测环境
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={repairing || cur.supported === false}
              onClick={handleRepair}
            >
              {repairing ? <Loader2 size={14} className="spin" /> : <Wrench size={14} />}
              一键修复
            </button>
          </div>
        </header>

        {/* Card 1: Environment Check */}
        <section className="cs-card">
          <div className="cs-card-head">
            <h2 className="cs-card-title">环境检测</h2>
            {env && (
              <span className={`cs-pill ${env.allPassed ? 'ok' : 'warn'}`}>
                {env.allPassed ? <><CheckCircle2 size={12} /> 前置检查通过</> : <><AlertTriangle size={12} /> 待修复 ({(env.issues || []).length})</>}
              </span>
            )}
          </div>

          <div className="cs-kv-grid">
            <div className="cs-kv-row">
              <span className="cs-kv-label">Windows 版本：</span>
              <span className="cs-kv-val strong">{env?.osVersion || (checking ? '检测中…' : '未知')}</span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">Windows 64位系统：</span>
              <span className={`cs-kv-val ${env?.is64Bit ? 'ok' : 'err'}`}>
                {env ? (env.is64Bit ? '是 (64位)' : '否 (不支持)') : '—'}
              </span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">子会话功能 (WTS)：</span>
              <span className={`cs-kv-val ${env?.wtsChildSessionsEnabled ? 'ok' : 'warn'}`}>
                {env ? (env.wtsChildSessionsEnabled ? '已启用' : '未启用') : '—'}
              </span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">远程桌面硬件 GPU：</span>
              <span className={`cs-kv-val ${env?.rdpGpuEnabled ? 'ok' : 'warn'}`}>
                {env ? (env.rdpGpuEnabled ? '已启用' : '未启用') : '—'}
              </span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">远程桌面服务 (TermService)：</span>
              <span className={`cs-kv-val ${env?.termService?.running ? 'ok' : 'warn'}`}>
                {env?.termService ? (env.termService.running ? '运行中' : `${env.termService.status || '未运行'}`) : '—'}
              </span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">任务计划服务 (Schedule)：</span>
              <span className={`cs-kv-val ${env?.scheduleService?.running ? 'ok' : 'warn'}`}>
                {env?.scheduleService ? (env.scheduleService.running ? '运行中' : `${env.scheduleService.status || '未运行'}`) : '—'}
              </span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">当前子会话 ID：</span>
              <span className="cs-kv-val strong">
                {cur.childSessionId ? `Session #${cur.childSessionId}` : '无'}
              </span>
            </div>
            <div className="cs-kv-row">
              <span className="cs-kv-label">子会话代理 (本地 IPC)：</span>
              <span className={`cs-kv-val ${isAgentOnline ? 'ok' : 'muted'}`}>
                {isAgentOnline
                  ? `已连接（PID ${cur.agentInfo?.pid || '—'} · 127.0.0.1:${cur.config?.port || 39642}）`
                  : '未连接'}
              </span>
            </div>
            {env?.hasCrossDeviceResume && (
              <div className="cs-kv-row">
                <span className="cs-kv-label">Win11 跨设备弹窗防护：</span>
                <span className="row gap-8" style={{ flexWrap: 'wrap' }}>
                  <span className={`cs-kv-val ${env.crossDeviceResumeEnabled ? 'warn' : 'ok'}`}>
                    {env.crossDeviceResumeEnabled ? '未抑制（连接时将自动抑制）' : '已抑制 CrossDeviceResume 报错弹窗'}
                  </span>
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={togglingCdr}
                    onClick={() => handleCrossDeviceToggle(!env.crossDeviceResumeEnabled)}
                  >
                    {env.crossDeviceResumeEnabled ? '立即抑制（免提权）' : '恢复默认'}
                  </button>
                </span>
              </div>
            )}
            {env?.hasCompatRunAsAdmin && (
              <div className="cs-kv-row">
                <span className="cs-kv-label">兼容性提权标记：</span>
                <span className="cs-kv-val err">
                  检测到 RUNASADMIN 兼容标记（可能导致子会话代理拉起报 740），请点击右上角「一键修复」自动清理
                </span>
              </div>
            )}
          </div>

          <div className="cs-env-notes">
            {env?.allPassed ? (
              <div className="cs-note ok">Windows 子会话所有前置检查均已通过。</div>
            ) : env?.issues?.length > 0 ? (
              <div className="cs-note warn">
                未通过项：{env.issues.join('；')}。请点击右上角「一键修复」自动配置（需要管理员 UAC 授权）。
              </div>
            ) : null}
            {env?.isHome && (
              <div className="cs-note muted">
                {env.osVersion} 为家庭版。家庭版不能作为远程桌面主机供其他电脑连接，但本机回环子会话通常仍可使用；如果连接失败，请留意显示的错误码。
              </div>
            )}
            {cur.nativeHostAvailable === false && (
              <div className="cs-note err">
                未检测到原生宿主 <code>native/meo-childsession-host.exe</code>，请运行 <code>npm run build:childsession</code> 构建。
              </div>
            )}
          </div>
        </section>

        {/* Card 2: Local Loopback RDP Session Control */}
        <section className="cs-card">
          <div className="cs-card-head">
            <h2 className="cs-card-title">本地回环 RDP 会话控制</h2>
            <span className={`cs-pill ${isAgentTerminalFail ? 'warn' : (isConnectedAny ? 'ok' : (isRdpConnecting ? 'info' : 'muted'))}`}>
              {isRdpConnecting
                ? <Loader2 size={12} className="spin" />
                : isAgentTerminalFail
                  ? <AlertTriangle size={12} />
                  : isConnectedAny
                    ? <CheckCircle2 size={12} />
                    : <XCircle size={12} />}
              {isRdpConnecting
                ? '连接中'
                : isAgentTerminalFail
                  ? '代理异常'
                  : isConnectedAny
                    ? '已连接'
                    : '未连接'}
            </span>
          </div>

          <div className="cs-ctrl-form">
            <div className="cs-form-row">
              <label className="cs-form-label">连接状态：</label>
              <div className="cs-form-val">
                <span className={`cs-status-text ${isAgentTerminalFail ? 'warn' : (isConnectedAny ? 'ok' : '')}`}>{connStatusLabel}</span>
              </div>
            </div>

            <div className="cs-form-row">
              <label className="cs-form-label">桌面分辨率：</label>
              <div className="cs-form-val">
                <div style={{ maxWidth: 340 }}>
                  <Select
                    value={resolution}
                    options={RESOLUTION_OPTIONS}
                    disabled={isRdpConnected || isRdpConnecting}
                    onChange={(e) => handleResolutionChange(e.target.value)}
                  />
                </div>
                <div className="cs-field-hint">
                  分辨率越低，游戏渲染、DWM 合成与截帧 OCR 的 GPU/显存占用越低（720p 约为 1080p 像素量的 44%）。引擎支持工作区自适应缩放与虚拟坐标空间映射，主桌面录制的任务流可在低分辨率子会话自动适配运行。
                </div>
              </div>
            </div>

            <div className="cs-form-row">
              <label className="cs-form-label">帧率：</label>
              <div className="cs-form-val">
                <div style={{ maxWidth: 280 }}>
                  <Select
                    value={String(fps)}
                    options={FPS_OPTIONS}
                    onChange={(e) => handleFpsChange(e.target.value)}
                  />
                </div>
                <div className="cs-field-hint">下次登录子会话时生效。60 FPS 会占用更多 GPU 和 CPU。</div>
              </div>
            </div>

            <div className="cs-form-row">
              <label className="cs-form-label">纯净启动防护：</label>
              <div className="cs-form-val">
                <label className="row gap-8" style={{ cursor: 'pointer', alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={cleanStartup}
                    disabled={isRdpConnected || isRdpConnecting}
                    onChange={(e) => handleCleanStartupChange(e.target.checked)}
                  />
                  <span>登录子会话时拦截重复拉起开机自启与登录计划任务，并屏蔽主桌面跨会话弹窗（推荐）</span>
                </label>
                <div className="cs-field-hint">
                  安全保证：仅在子会话登录约 16 秒内暂停“新登录触发器”并自动无损还原，<strong>绝不关闭或中断主会话正在运行的代理、网络与托盘程序</strong>。
                </div>
                {cleanStartup && (
                  <label className="row gap-8 mt-6" style={{ cursor: 'pointer', alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={Boolean(env?.isAdmin) || guardAdminStartup}
                      disabled={Boolean(env?.isAdmin) || isRdpConnected || isRdpConnecting}
                      onChange={(e) => handleGuardAdminChange(e.target.checked)}
                    />
                    <span>
                      {env?.isAdmin
                        ? '已具备管理员权限：自动免 UAC 同步拦截系统级自启项（HKLM\\Run 与高权限计划任务）'
                        : '同步拦截系统级自启项（HKLM\\Run 与管理员计划任务，如硬件控制中心；连接时触发一次 UAC，或以管理员运行本软件免弹 UAC）'}
                    </span>
                  </label>
                )}
              </div>
            </div>

            <div className="cs-form-row">
              <label className="cs-form-label">空闲节能策略：</label>
              <div className="cs-form-val">
                <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 280, flex: '1 1 280px', maxWidth: 420 }}>
                    <Select
                      value={idlePolicy}
                      options={IDLE_POLICY_OPTIONS}
                      onChange={(e) => handleLifecycleChange({ idlePolicy: e.target.value })}
                    />
                  </div>
                  {idlePolicy !== 'keep' && (
                    <div style={{ width: 150 }}>
                      <Select
                        value={String(idleTimeoutSec)}
                        options={IDLE_TIMEOUT_OPTIONS}
                        onChange={(e) => handleLifecycleChange({ idleTimeoutSec: Number(e.target.value) || 300 })}
                      />
                    </div>
                  )}
                </div>
                <div className="row gap-12 mt-6" style={{ flexWrap: 'wrap' }}>
                  <label className="row gap-6" style={{ cursor: 'pointer', alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={autoConnectOnRun}
                      onChange={(e) => handleLifecycleChange({ autoConnectOnRun: e.target.checked })}
                    />
                    <span>启动子会话任务时自动按需连接（免手动先点连接）</span>
                  </label>
                  <label className="row gap-6" style={{ cursor: 'pointer', alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={logoffOnAppExit}
                      onChange={(e) => handleLifecycleChange({ logoffOnAppExit: e.target.checked })}
                    />
                    <span>关闭 MeoAssistant 时自动优雅注销子会话</span>
                  </label>
                </div>
                <div className="cs-field-hint">
                  子会话内隔离浏览器的登录态持久化保存在 <code>data/child-session-profiles/</code>；注销子会话、退出引擎或关机重启后均<strong>无需重新登录</strong>，注销前会自动优雅关闭浏览器确保 Cookie 落盘。
                </div>
              </div>
            </div>

            {cur.lastError && (
              <div className="cs-alert-err">
                <AlertTriangle size={14} />
                <span>{cur.lastError}</span>
              </div>
            )}
            {isRdpConnected && !isAgentOnline && cur.lastAgentDiagnostics && (
              <div className="cs-alert-err">
                <AlertTriangle size={14} />
                <span>代理启动诊断：{cur.lastAgentDiagnostics}</span>
              </div>
            )}

            <div className="cs-action-bar">
              <button
                type="button"
                className="btn primary"
                disabled={isRdpConnected || isRdpConnecting || cur.supported === false || cur.nativeHostAvailable === false}
                onClick={handleConnect}
              >
                {isRdpConnecting ? <Loader2 size={14} className="spin" /> : <Plug size={14} />}
                {isRdpConnecting ? '正在连接…' : '连接子会话'}
              </button>

              {isRdpConnected && !isAgentOnline && (
                <button
                  type="button"
                  className={isAgentTerminalFail ? 'btn primary' : 'btn'}
                  disabled={retryingAgent || disconnecting}
                  onClick={handleRetryAgent}
                  title="重新向当前子会话派发代理启动请求"
                >
                  {retryingAgent ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                  重试拉起代理
                </button>
              )}

              <button
                type="button"
                className="btn"
                disabled={(!isRdpConnected && !isRdpConnecting) || disconnecting}
                onClick={() => handleDisconnect(false)}
                title="断开预览连接，保留子会话后台进程继续运行"
              >
                <Unplug size={14} /> 断开连接
              </button>

              <button
                type="button"
                className="btn"
                disabled={(!isRdpConnected && !isRdpConnecting) || disconnecting}
                onClick={() => handleDisconnect(true)}
                title="断开并注销当前子会话，彻底释放显存与内存"
              >
                <Trash2 size={14} /> 断开并注销
              </button>

              <button
                type="button"
                className="btn"
                disabled={!isRdpConnected || togglingPreview}
                onClick={handleTogglePreview}
              >
                {cur.previewVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                {cur.previewVisible ? '隐藏预览' : '显示预览'}
              </button>

              <button
                type="button"
                className="btn"
                disabled={closingOthers || cur.supported === false}
                onClick={handleCloseOthers}
              >
                {closingOthers ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                关闭其他子会话
                {(env?.otherSessions?.length || 0) > 0 ? ` (${env.otherSessions.length})` : ''}
              </button>

              {isAgentOnline && (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={closingApps}
                    onClick={handleCloseSessionApps}
                    title="向子会话内游戏/浏览器发送优雅关闭信号以落盘 Cookie 并立即释放 GPU 与内存，同时保留子会话待命"
                  >
                    {closingApps ? <Loader2 size={14} className="spin" /> : <XCircle size={14} />}
                    关闭子会话应用
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={cleaningPopups}
                    onClick={handleCleanPopups}
                    title="立即扫描并关闭子会话内由系统组件自启引发的无害报错弹窗"
                  >
                    {cleaningPopups ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                    清理子会话弹窗
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="cs-security-box">
            {env?.allowBlankPasswordRdp ? (
              <>
                <div className="cs-sec-desc warn">
                  <ShieldAlert size={14} />
                  <span>
                    本机当前允许无密码账户远程登录（无密码使用子会话所需）。这会降低安全性；设置密码或不再使用子会话后，请重新禁止。
                  </span>
                </div>
                <button
                  type="button"
                  className="btn small"
                  disabled={togglingBlankPwd}
                  onClick={() => handleBlankPasswordToggle(false)}
                >
                  {togglingBlankPwd ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
                  重新禁止无密码远程登录
                </button>
              </>
            ) : (
              <div className="row justify-between gap-12" style={{ flexWrap: 'wrap' }}>
                <div className="cs-sec-desc ok">
                  <ShieldCheck size={14} />
                  <span>本机当前已禁止无密码账户远程登录（安全默认）。若使用无密码本机账户连接子会话失败，可临时放行。</span>
                </div>
                <button
                  type="button"
                  className="btn tiny ghost"
                  disabled={togglingBlankPwd || cur.supported === false}
                  onClick={() => handleBlankPasswordToggle(true)}
                >
                  临时允许无密码远程登录
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Card 2.5: Per-Child-Session Startup Guard Inventory */}
        <section className="cs-card compact">
          <button
            type="button"
            className="cs-adv-toggle"
            onClick={handleToggleStartupPanel}
          >
            <div className="row gap-6">
              {startupOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <strong>子会话独立自启拦截清单（按软件逐项配置）</strong>
            </div>
            <span className="muted-sm">
              {excludedStartupItems.length > 0 ? `已放行 ${excludedStartupItems.length} 项` : '默认拦截全部已启用自启触发器'}
            </span>
          </button>

          {startupOpen && (
            <div className="cs-adv-body">
              <div className="row justify-between gap-8 mb-8" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                <div className="muted-sm">
                  勾选 = 仅在子会话登录瞬间拦截重复触发（<strong>不影响主会话正在运行的进程与网络连接</strong>，也不影响下次正常开机）；取消勾选 = 允许该软件在子会话中自启。
                </div>
                <button
                  type="button"
                  className="btn tiny"
                  disabled={startupLoading}
                  onClick={loadStartupItems}
                >
                  {startupLoading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                  重新扫描
                </button>
              </div>

              {startupLoading && !startupData ? (
                <div className="muted-sm">正在扫描本机登录计划任务与 HKCU / HKLM 自启项…</div>
              ) : startupData ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {[
                    {
                      title: '登录计划任务 (Task Scheduler LogonTrigger)',
                      items: (startupData.logonTasks || []).filter((x) => x.enabled),
                    },
                    {
                      title: '当前用户自启项 (HKCU\\Run · 免提权拦截)',
                      items: (startupData.hkcuRun || []).filter((x) => x.enabled),
                    },
                    {
                      title: '系统级自启项 (HKLM\\Run · 需管理员权限或勾选上方系统级同步拦截)',
                      items: (startupData.hklmRun || []).filter((x) => x.enabled),
                    },
                  ].map((group) => (
                    <div key={group.title}>
                      <div className="muted-sm" style={{ fontWeight: 600, marginBottom: 4 }}>
                        {group.title} ({group.items.length})
                      </div>
                      {group.items.length === 0 ? (
                        <div className="muted-sm" style={{ opacity: 0.7 }}>无已启用项</div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 190, overflowY: 'auto' }}>
                          {group.items.map((item) => {
                            const guarded = !excludedStartupItems.includes(item.id);
                            return (
                              <label
                                key={item.id}
                                className="row justify-between gap-8"
                                style={{
                                  padding: '5px 8px',
                                  borderRadius: 6,
                                  background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                                  cursor: 'pointer',
                                  alignItems: 'center',
                                }}
                              >
                                <div className="row gap-8" style={{ minWidth: 0, flex: 1, alignItems: 'center' }}>
                                  <input
                                    type="checkbox"
                                    checked={guarded}
                                    disabled={!cleanStartup || isRdpConnected || isRdpConnecting}
                                    onChange={(e) => handleToggleStartupItemGuard(item.id, e.target.checked)}
                                  />
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                      {item.name}
                                    </div>
                                    <div className="muted-sm" style={{ fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                      {item.command}
                                    </div>
                                  </div>
                                </div>
                                <div className="row gap-4" style={{ flexShrink: 0 }}>
                                  {item.isRunningNow && (
                                    <span className="cs-pill ok" style={{ fontSize: 10 }}>主会话运行中·不断网</span>
                                  )}
                                  {item.needsAdmin && !startupData.isAdmin && (
                                    <span className="cs-pill warn" style={{ fontSize: 10 }}>
                                      {guardAdminStartup ? '将提权拦截' : '需管理员权限'}
                                    </span>
                                  )}
                                  {(!item.needsAdmin || startupData.isAdmin) && (
                                    <span className="cs-pill ok" style={{ fontSize: 10 }}>免提权</span>
                                  )}
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </section>

        {/* Card 3: Collapsible Agent & Advanced Settings */}
        <section className="cs-card compact">
          <button
            type="button"
            className="cs-adv-toggle"
            onClick={() => setAdvOpen((v) => !v)}
          >
            <div className="row gap-6">
              {advOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <strong>子会话代理与高级 IPC 配置</strong>
            </div>
            <span className="muted-sm">
              启动项：{cur.autostartInstalled ? '已安装' : '未安装'} · 端口 {cur.config?.port || 39642}
            </span>
          </button>

          {advOpen && (
            <div className="cs-adv-body">
              <div className="grid-2 gap-10">
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>代理 IPC 端口 (127.0.0.1)</label>
                  <input
                    className="input"
                    type="number"
                    min={1024}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value) || 39642)}
                  />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>断线自动松键安全看门狗 (ms)</label>
                  <input
                    className="input"
                    type="number"
                    min={800}
                    max={30000}
                    value={watchdogMs}
                    onChange={(e) => setWatchdogMs(Number(e.target.value) || 2500)}
                  />
                </div>
              </div>
              <div className="row gap-8 mt-10" style={{ flexWrap: 'wrap' }}>
                <button type="button" className="btn small primary" disabled={savingCfg} onClick={handleSaveAdvanced}>
                  <Save size={12} /> {savingCfg ? '保存中…' : '保存配置'}
                </button>
                <button type="button" className="btn small" onClick={handleToggleAutostart}>
                  {cur.autostartInstalled ? '卸载子会话启动项' : '安装子会话启动项'}
                </button>
                <button type="button" className="btn small ghost" disabled={pinging} onClick={handlePing}>
                  {pinging ? <Loader2 size={12} className="spin" /> : <Radio size={12} />}
                  检测代理连通性
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
