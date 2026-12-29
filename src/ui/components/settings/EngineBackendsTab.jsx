import React, { useEffect, useState } from 'react';
import { Bell, Monitor, RefreshCw, Send, Save, ShieldCheck, CheckCircle2, XCircle } from 'lucide-react';
import { api } from '../../api.js';

export default function EngineBackendsTab({ toast }) {
  const [notif, setNotif] = useState(null);
  const [savingNotif, setSavingNotif] = useState(false);
  const [testingNotif, setTestingNotif] = useState(false);

  const [backends, setBackends] = useState(null);
  const [probing, setProbing] = useState(false);

  const [child, setChild] = useState(null);
  const [savingChild, setSavingChild] = useState(false);

  const loadAll = async (transport = 'cli') => {
    setProbing(true);
    try {
      const [nRes, bRes, cRes] = await Promise.all([
        api.notificationsConfig().catch(() => null),
        api.deviceBackends(9222, transport).catch(e => ({ backends: { adb: { available: false, error: e.message } } })),
        api.childSessionStatus().catch(() => null),
      ]);
      if (nRes?.config) setNotif(nRes.config);
      if (bRes?.backends) setBackends(bRes.backends);
      if (cRes) setChild(cRes);
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => { void loadAll(); }, []);

  const saveNotif = async () => {
    if (!notif) return;
    setSavingNotif(true);
    try {
      const res = await api.saveNotificationsConfig(notif);
      setNotif(res.config);
      toast?.('通知通道配置已保存', 'success');
    } catch (e) {
      toast?.(`保存通知配置失败：${e.message}`, 'error');
    } finally {
      setSavingNotif(false);
    }
  };

  const testNotif = async () => {
    setTestingNotif(true);
    try {
      const res = await api.testNotification({ config: notif });
      const okCnt = (res?.results || []).filter((r) => r.ok).length;
      toast?.(okCnt > 0 ? `测试通知已发送（${okCnt} 个渠道成功）` : '未启用有效外部渠道，请先填写配置', okCnt > 0 ? 'success' : 'info');
    } catch (e) {
      toast?.(`测试发送失败：${e.message}`, 'error');
    } finally {
      setTestingNotif(false);
    }
  };

  const saveChild = async () => {
    if (!child?.config) return;
    setSavingChild(true);
    try {
      const res = await api.saveChildSessionConfig(child.config);
      setChild((prev) => ({ ...prev, config: res.config }));
      toast?.('子会话隔离桌面配置已保存', 'success');
    } catch (e) {
      toast?.(`保存子会话配置失败：${e.message}`, 'error');
    } finally {
      setSavingChild(false);
    }
  };

  const toggleAutostart = async () => {
    try {
      if (child?.autostartInstalled) {
        await api.removeChildSessionAutostart();
        toast?.('已移除子会话代理启动项', 'info');
      } else {
        await api.installChildSessionAutostart();
        toast?.('已安装子会话隔离代理启动项（仅在 Child/RDP 会话生效）', 'success');
      }
      const next = await api.childSessionStatus();
      setChild(next);
    } catch (e) {
      toast?.(`操作失败：${e.message}`, 'error');
    }
  };

  return (
    <div className="form-grid" style={{ gap: 16 }}>
      {/* 1. Multi-Channel Notification Pipeline */}
      <div className="card-box" style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--panel-2)' }}>
        <div className="row justify-between mb-8">
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Bell size={15} /> 多渠道异步通知管线（支持报错自动附带现场截图）
          </h3>
          <div className="row gap-6">
            <button className="btn tiny" disabled={testingNotif || !notif} onClick={testNotif}>
              <Send size={11} /> {testingNotif ? '发送中…' : '发送测试'}
            </button>
            <button className="btn tiny primary" disabled={savingNotif || !notif} onClick={saveNotif}>
              <Save size={11} /> {savingNotif ? '保存中…' : '保存通知'}
            </button>
          </div>
        </div>
        {notif && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="settings-toggle-grid">
              {[
                { key: 'enabled', label: '启用全局通知' },
                { key: 'notify_on_error', label: '任务异常自动推送' },
                { key: 'notify_on_complete', label: '任务完成推送' },
                { key: 'system_toast', label: 'Windows 桌面弹窗' },
              ].map((sw) => (
                <label key={sw.key} className="settings-toggle-pill">
                  <span className="meo-switch sm">
                    <input type="checkbox" checked={Boolean(notif[sw.key])} onChange={(e) => setNotif({ ...notif, [sw.key]: e.target.checked })} />
                    <span className="meo-switch-track" />
                  </span>
                  <span>{sw.label}</span>
                </label>
              ))}
            </div>
            <div className="grid-2 gap-8">
              <div className="field" style={{ marginBottom: 0 }}>
                <label>通用 Webhook URL（支持带图 JSON）</label>
                <input className="input" placeholder="https://..." value={notif.webhook_url || ''} onChange={(e) => setNotif({ ...notif, webhook_url: e.target.value })} />
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <label>企业微信机器人 Webhook</label>
                <input className="input" placeholder="https://qyapi.weixin.qq.com/..." value={notif.wecom_webhook || ''} onChange={(e) => setNotif({ ...notif, wecom_webhook: e.target.value })} />
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <label>Discord Webhook</label>
                <input className="input" placeholder="https://discord.com/api/webhooks/..." value={notif.discord_webhook || ''} onChange={(e) => setNotif({ ...notif, discord_webhook: e.target.value })} />
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <label>Bark 推送地址</label>
                <input className="input" placeholder="https://api.day.app/<your_key>" value={notif.bark_url || ''} onChange={(e) => setNotif({ ...notif, bark_url: e.target.value })} />
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <label>Telegram Bot Token / Chat ID</label>
                <div className="row gap-6">
                  <input className="input" placeholder="Bot Token" value={notif.telegram_bot_token || ''} onChange={(e) => setNotif({ ...notif, telegram_bot_token: e.target.value })} />
                  <input className="input" style={{ width: 120 }} placeholder="Chat ID" value={notif.telegram_chat_id || ''} onChange={(e) => setNotif({ ...notif, telegram_chat_id: e.target.value })} />
                </div>
              </div>
              <div className="field" style={{ marginBottom: 0 }}>
                <label>PushPlus Token</label>
                <input className="input" placeholder="PushPlus Token" value={notif.pushplus_token || ''} onChange={(e) => setNotif({ ...notif, pushplus_token: e.target.value })} />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 2. Pluggable Device Backends Probe */}
      <div className="card-box" style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--panel-2)' }}>
        <div className="row justify-between mb-8">
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Monitor size={15} /> 多后端采集与交互矩阵（Win32/HDR · Browser CDP · ADB · 离线回放）
          </h3>
          <button className="btn tiny" disabled={probing} onClick={() => loadAll()}>
            <RefreshCw size={11} /> {probing ? '探测中…' : '重新探测'}
          </button>
        </div>
        {backends && (
          <div className="grid-2 gap-8" style={{ fontSize: 12 }}>
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--panel)', border: '1px solid var(--border)' }}>
              <div className="row justify-between">
                <b>Win32 / WGC + HDR-to-SDR LUT</b>
                <span className="studio-pill cyan"><CheckCircle2 size={11} /> 就绪</span>
              </div>
              <div className="muted-sm mt-4">支持 AutoHDR 色调映射查表、防弹窗遮挡自检、鼠标穿透调试叠层与运行期防休眠。</div>
            </div>
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--panel)', border: '1px solid var(--border)' }}>
              <div className="row justify-between">
                <b>Browser / 云游戏 CDP (9222)</b>
                <span className={`studio-pill ${backends.browser?.available ? 'cyan' : ''}`}>
                  {backends.browser?.available ? `${backends.browser.targets?.length || 0} 个页面` : '未检测到'}
                </span>
              </div>
              <div className="muted-sm mt-4">支持无焦点 PointerLock 伪造与后台直连抓帧，适配浏览器及云游戏场景。</div>
            </div>
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--panel)', border: '1px solid var(--border)' }}>
              <div className="row justify-between">
                <b>Android ADB 模拟器/设备</b>
                <span className={`studio-pill ${backends.adb?.available ? 'cyan' : ''}`}>
                  {backends.adb?.available ? `${backends.adb.devices?.length || 0} 台设备` : '探测失败'}
                </span>
              </div>
              <div className="muted-sm mt-4">
                <button className="btn tiny" disabled={probing} onClick={() => loadAll('server')}>探测已运行的本机 ADB 服务</button>
                <div>本次通道 {backends.adb?.effective_backend || '未确认'} {backends.adb?.error}</div>
                {backends.adb?.devices?.map(d => <div key={d.serial}><code>{d.serial}</code> · {d.status}</div>)}
                <div>「Android 设备操作」节点按串号、包名、用户核验任务和屏幕。同帧检测可选已登记的项目渲染服务。此处探测不修改任务配置。</div>
              </div>
            </div>
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--panel)', border: '1px solid var(--border)' }}>
              <div className="row justify-between">
                <b>离线截图回放测试（MockCapture）</b>
                <span className="studio-pill cyan"><CheckCircle2 size={11} /> 就绪</span>
              </div>
              <div className="muted-sm mt-4">通过 <code>POST /api/runs/replay</code> 注入历史/报错截图序列，免启游戏离线回归测试。</div>
            </div>
          </div>
        )}
      </div>

      {/* 3. Windows Child Session (Isolated Virtual Desktop) */}
      <div className="card-box" style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--panel-2)' }}>
        <div className="row justify-between mb-8">
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <ShieldCheck size={15} /> Windows 子会话后台隔离桌面（Child Session / Local RDP）
          </h3>
          <div className="row gap-6">
            <span className={`studio-pill ${child?.connected ? 'cyan' : ''}`}>
              {child?.connected ? <><CheckCircle2 size={11} /> 代理在线</> : <><XCircle size={11} /> 未连接</>}
            </span>
            <button className="btn tiny" onClick={toggleAutostart}>
              {child?.autostartInstalled ? '卸载子会话启动项' : '安装子会话启动项'}
            </button>
            <button className="btn tiny primary" disabled={savingChild || !child?.config} onClick={saveChild}>
              <Save size={11} /> 保存
            </button>
          </div>
        </div>
        <p className="muted-sm" style={{ marginTop: 0 }}>
          在独立 Windows Local RDP 子会话内运行隔离代理，拥有独立虚拟显示器与输入队列，带断线自动松键安全看门狗；宿主桌面可正常使用键鼠办公互不干扰。
        </p>
        {child?.config && (
          <div className="grid-2 gap-8">
            <div className="field" style={{ marginBottom: 0 }}>
              <label>IPC 监听端口 (127.0.0.1)</label>
              <input className="input" type="number" value={child.config.port} onChange={(e) => setChild({ ...child, config: { ...child.config, port: Number(e.target.value) } })} />
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>断线自动松键看门狗超时 (ms)</label>
              <input className="input" type="number" value={child.config.watchdogTimeoutMs} onChange={(e) => setChild({ ...child, config: { ...child.config, watchdogTimeoutMs: Number(e.target.value) } })} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
