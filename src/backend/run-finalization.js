'use strict';

// Optional sinks must never retain a device claim or strand the queue waiting on waitRun.
function noteFailure(run, label, error) {
  const message = label + '失败：' + (error?.message || String(error));
  run.record.warnings = [...(run.record.warnings || []), message];
  try { run.runtime?.emit({ type: 'log', level: 'warn', message }); }
  catch { console.warn(message); }
}

async function attempt(run, label, effect) {
  try { await effect(); }
  catch (error) { noteFailure(run, label, error); }
}

async function releaseRunDevices(run, { releaseRunCaptures, childSession, winhelper, shuttingDown }) {
  if (run.childHeartbeatTimer) {
    clearInterval(run.childHeartbeatTimer);
    run.childHeartbeatTimer = null;
  }
  const remote = run.childBridge && !run.record.dry_run;
  const cleanup = [attempt(run, '释放截图', () => releaseRunCaptures(run))];
  if (remote) cleanup.push(attempt(run, '释放子会话输入', () => run.childBridge.releaseAll()));
  if (run.mockCapture) cleanup.push(attempt(run, '释放回放截图', () => run.mockCapture.releaseAll()));
  if (!shuttingDown && run.usedHud) {
    cleanup.push(attempt(run, '隐藏运行面板', () => remote ? run.childBridge.hudHide() : winhelper.call('hud_hide', {}, 3000)));
  }
  if (!shuttingDown && run.usedOverlay) {
    cleanup.push(attempt(run, '清除标注', () => remote ? run.childBridge.clearOverlay() : winhelper.call('hud_clear_overlay', {}, 3000)));
  }
  await Promise.all(cleanup);
  run.mockCapture = null;
  run.usedHud = run.usedOverlay = false;
  if (remote) await attempt(run, '登记子会话结束', () => childSession?.notifyRunFinished?.());
}

function sendFinishedNotification(run, notifications, imageBase64) {
  const record = run.record;
  if (!notifications || record.dry_run) return;
  let config;
  try { config = notifications.getConfig(); }
  catch (error) { noteFailure(run, '读取通知配置', error); return; }
  if (!config?.enabled) return;
  void attempt(run, '发送结束通知', async () => {
    const name = record.flow_name || record.flow_id;
    let result;
    if (['error', 'failed'].includes(record.status) && config.notify_on_error) {
      result = await notifications.send('任务异常：' + name, String(record.error || '执行失败'), { level: 'error', imageBase64 });
    } else if (record.status === 'success' && config.notify_on_complete) {
      const seconds = Math.round((record.finished_at - record.started_at) / 1000);
      const status = record.acceptance?.status;
      const title = { passed: '验收通过', pending: '待人工核实', failed: '目标未达成' }[status] || '执行成功，目标未核验';
      const level = status === 'failed' ? 'error' : status === 'pending' ? 'warn' : 'success';
      result = await notifications.send(title + ' · ' + name, '耗时 ' + seconds + 's · 产出 ' + record.artifacts_count + ' 项', { level });
    }
    if (result?.ok === false) throw new Error(result.error || '未确认送达');
  });
}

module.exports = { noteFailure, releaseRunDevices, sendFinishedNotification };
