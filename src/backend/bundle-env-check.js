'use strict';

const { nowIso } = require('../shared/util');

const PATH_KEY_HINT_RE = /(?:^|_)(?:path|exe|lnk|cmd|command|launcher|client_cmd|shortcut|program|binary|executable)(?:$|_)/i;
const PATH_LABEL_HINT_RE = /(?:启动命令|启动路径|客户端路径|快捷方式|程序路径|安装路径|可执行文件)/;

function isLikelyIdeOrSelfWindow(w) {
  const title = String(w?.title || '').trim();
  const proc = String(w?.process_name || '').toLowerCase();
  if (!title) return true;
  if (title.includes('妙妙助手') || title.includes('MeoAssistant')) return true;
  if (['code', 'code.exe', 'cursor', 'cursor.exe', 'antigravity', 'antigravity.exe', 'electron', 'electron.exe'].includes(proc)) return true;
  return false;
}

function collectEmptyLocalPathItems(flows, strippedFromBundle = []) {
  const items = [];
  const seen = new Set();

  // First include explicitly stripped keys from bundle sanitization metadata if still empty
  const flowMap = new Map(flows.map((f) => [f.id, f]));
  for (const s of (Array.isArray(strippedFromBundle) ? strippedFromBundle : [])) {
    if (!s || !s.flow_id || !s.key) continue;
    const fl = flowMap.get(s.flow_id);
    if (!fl) continue;
    const curVal = s.scope?.includes('param')
      ? (fl.param_values?.[s.key] ?? '')
      : (fl.option_values?.[s.key] ?? '');
    if (String(curVal || '').trim()) continue; // Recipient already configured their own path!
    const sig = `${s.flow_id}::${s.key}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    items.push({
      flow_id: fl.id,
      flow_name: fl.name || fl.id,
      key: s.key,
      label: s.label || s.key,
      source: 'sanitized',
    });
  }

  // Also scan options/params that look like launcher/client file paths and are currently empty
  for (const fl of flows) {
    for (const opt of (Array.isArray(fl.options) ? fl.options : [])) {
      if (!opt || !opt.key || (opt.type && !['string', 'text', 'file', 'path'].includes(opt.type))) continue;
      if (!PATH_KEY_HINT_RE.test(opt.key) && !PATH_LABEL_HINT_RE.test(String(opt.label || ''))) continue;
      const val = fl.option_values?.[opt.key] !== undefined ? fl.option_values[opt.key] : (opt.default ?? '');
      if (String(val || '').trim()) continue;
      const sig = `${fl.id}::${opt.key}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      items.push({
        flow_id: fl.id,
        flow_name: fl.name || fl.id,
        key: opt.key,
        label: opt.label || opt.key,
        source: 'schema',
      });
    }
    for (const p of (Array.isArray(fl.params) ? fl.params : [])) {
      if (!p || !p.key || (p.type && !['string', 'text', 'file', 'path'].includes(p.type))) continue;
      if (!PATH_KEY_HINT_RE.test(p.key) && !PATH_LABEL_HINT_RE.test(String(p.label || ''))) continue;
      const val = fl.param_values?.[p.key] !== undefined ? fl.param_values[p.key] : (p.default ?? '');
      if (String(val || '').trim()) continue;
      const sig = `${fl.id}::${p.key}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      items.push({
        flow_id: fl.id,
        flow_name: fl.name || fl.id,
        key: p.key,
        label: p.label || p.key,
        source: 'schema',
      });
    }
  }
  return items;
}

/**
 * Cross-device environment readiness & compatibility check for imported (or selected) flows/project.
 * Purely generic — inspects live engine readiness, elevation/UIPI, target window aspect ratio,
 * child-session capability, unconfigured local paths, and bundle integrity warnings.
 */
async function runBundleEnvCheck({
  runner = null,
  childSession = null,
  storage = null,
  projectStore = null,
  autoTaskManager = null,
}, {
  projectId = '',
  flowIds = [],
  autoTaskIds = [],
  importResult = null,
} = {}) {
  const checks = [];
  const queueFlows = new Set();
  const queueTitles = new Set();
  let queueUsesChild = false;
  if (autoTaskManager?.preview) {
    function visit(items) {
      for (const item of items || []) {
        if (item.flow_id) queueFlows.add(item.flow_id);
        if (item.target) queueTitles.add(item.target);
        if (item.children) visit(item.children);
      }
    }
    for (const id of autoTaskIds || []) {
      try {
        const plan = await autoTaskManager.preview(id);
        queueUsesChild ||= Boolean(plan.usesChild);
        visit(plan.items);
      } catch (e) {
        checks.push({ id: 'task_' + id, title: '无法检查队列 ' + id, status: 'warn', summary: e.message });
      }
    }
  }

  // Resolve target flows to inspect
  const flows = [];
  if (storage) {
    const ids = new Set(Array.isArray(flowIds) ? flowIds.filter(Boolean) : []);
    for (const id of queueFlows) ids.add(id);
    if (!ids.size && projectId) {
      const list = await storage.listFlows().catch(() => []);
      for (const f of list) {
        if ((f.project || 'global') === projectId) ids.add(f.id);
      }
    }
    for (const fid of ids) {
      const f = await storage.loadFlow(fid).catch(() => null);
      if (f) flows.push(f);
    }
  }
  const project = (projectId && projectStore?.get) ? projectStore.get(projectId) : null;

  // Gather live host telemetry (fail-soft so check never crashes)
  const [health, winRes] = await Promise.all([
    runner && typeof runner.healthInfo === 'function' ? runner.healthInfo().catch(() => null) : Promise.resolve(null),
    runner && typeof runner.listWindows === 'function' ? runner.listWindows().catch(() => null) : Promise.resolve(null),
  ]);
  const windows = Array.isArray(winRes?.windows) ? winRes.windows : (Array.isArray(winRes) ? winRes : []);
  const csStatus = (childSession && typeof childSession.getStatus === 'function')
    ? await Promise.resolve().then(() => childSession.getStatus()).catch(() => null)
    : null;

  // Determine target window titles & reference resolution from flows/project
  const titleSet = new Set(queueTitles);
  if (project?.window_title) titleSet.add(String(project.window_title).trim());
  let refW = 0;
  let refH = 0;
  let anyUsesChildSession = queueUsesChild;
  for (const f of flows) {
    const wt = String(f?.target?.window_title || '').trim();
    if (wt && !wt.startsWith('=')) {
      titleSet.add(wt);
    } else if (wt.startsWith('=')) {
      // Dynamic window_title expression (e.g. =opt.branch == "local" ? param.local_window_title : ...)
      for (const p of (Array.isArray(f.params) ? f.params : [])) {
        if (!p?.key || !/window_title/i.test(p.key)) continue;
        const pv = String((f.param_values && f.param_values[p.key] !== undefined ? f.param_values[p.key] : p.default) || '').trim();
        if (pv && !pv.startsWith('=')) titleSet.add(pv);
      }
    }
    if (!refW && Number(f?.target?.reference_width) > 0 && Number(f?.target?.reference_height) > 0) {
      refW = Number(f.target.reference_width);
      refH = Number(f.target.reference_height);
    }
    if (f?.settings?.execution_mode === 'child_session') anyUsesChildSession = true;
  }
  if (autoTaskManager && Array.isArray(autoTaskIds) && autoTaskIds.length) {
    for (const tid of autoTaskIds) {
      const t = autoTaskManager.get?.(tid);
      if (t?.execution_mode === 'child_session') anyUsesChildSession = true;
    }
  }
  const targetTitles = [...titleSet].filter(Boolean);

  // Match live windows against targetTitles
  const matchedWindows = targetTitles.length > 0
    ? windows.filter((w) => {
      if (isLikelyIdeOrSelfWindow(w)) return false;
      const wt = String(w?.title || '').toLowerCase();
      return targetTitles.some((q) => wt.includes(q.toLowerCase()));
    })
    : [];

  // 1. Admin privilege & UIPI check
  const sampleWin = windows.find((w) => typeof w?.self_elevated === 'boolean') || null;
  const selfElevated = sampleWin
    ? Boolean(sampleWin.self_elevated)
    : (typeof csStatus?.env?.isAdmin === 'boolean' ? csStatus.env.isAdmin : null);
  const blockedWin = matchedWindows.find((w) => w.uipi_blocked);
  if (blockedWin) {
    checks.push({
      id: 'admin_privilege',
      title: '管理员权限与 UIPI 拦截检测',
      status: 'error',
      summary: `目标窗口「${blockedWin.title}」以管理员权限运行，当前妙妙助手为普通权限，键鼠点击会被系统静默拦截`,
      detail: '请点击右侧「以管理员身份重启」按钮提权，否则任务流无法向目标窗口发送任何点击或按键。',
      action: { type: 'relaunch_admin', label: '以管理员重启' },
    });
  } else if (selfElevated === true) {
    checks.push({
      id: 'admin_privilege',
      title: '管理员权限与 UIPI 拦截检测',
      status: 'ok',
      summary: '当前已以管理员权限运行，可稳定操控高权限窗口',
      detail: '无需额外提权，前台穿透与底层键鼠通道均不受 UIPI 限制。',
    });
  } else if (selfElevated === false) {
    checks.push({
      id: 'admin_privilege',
      title: '管理员权限与 UIPI 拦截检测',
      status: 'warn',
      summary: '当前为普通用户权限运行',
      detail: '大多数桌面游戏/反作弊启动器以管理员权限运行；若实际运行点击无效，请点击「以管理员重启」后再执行任务流。',
      action: { type: 'relaunch_admin', label: '以管理员重启' },
    });
  } else {
    checks.push({
      id: 'admin_privilege',
      title: '管理员权限与 UIPI 拦截检测',
      status: 'warn',
      summary: '未能探测当前进程提权状态',
      detail: '若目标程序以管理员权限运行，请确保妙妙助手同样以管理员身份启动。',
    });
  }

  // 2. Full-power Vision Pro (OpenCV) & Local ONNX OCR check
  if (health) {
    const proOk = Boolean(health.vision?.pro_available && health.vision?.effective_backend === 'pro');
    const ocrFastOk = health.ocr_detail?.effective_backend === 'onnx' && Boolean(health.ocr_detail?.profiles?.fast?.ready);
    const ocrAccOk = Boolean(health.ocr_detail?.profiles?.accurate?.ready);
    const degs = Array.isArray(health.readiness?.degradations) ? health.readiness.degradations : [];

    if (health.readiness?.status !== 'full_power' || degs.some(d => ['warn','error'].includes(d.severity))) {
      checks.push({
        id: 'engine_readiness', title: '引擎运行条件',
        status: degs.some(d => d.severity === 'error') ? 'error' : 'warn',
        summary: degs.map(d => d.reason).filter(Boolean).join('，') || '未确认完整运行能力',
        detail: degs.map(d => d.hint).filter(Boolean).join('，'),
      });
    }
    if (proOk && ocrFastOk && ocrAccOk) {
      checks.push({
        id: 'vision_ocr_full_power',
        title: '视觉与 OCR 满血引擎状态',
        status: 'ok',
        summary: 'OpenCV Pro + 本地 ONNX OCR（高速 v4 + 高精度 v5）已全部满血就绪',
        detail: `找图与小地图定位均运行在原生高速内核，无需额外配置模型。`,
      });
    } else if (proOk && ocrFastOk && !ocrAccOk) {
      checks.push({
        id: 'vision_ocr_full_power',
        title: '视觉与 OCR 满血引擎状态',
        status: 'warn',
        summary: 'OpenCV Pro 与 ONNX 高速档（v4）已就绪，缺少高精度档（v5）模型',
        detail: '常规场景可正常运行；涉及极小字体/艺术字高精度识别时会自动回退到 v4。可在设置 → 性能与基准查看模型目录。',
        action: { type: 'open_settings', label: '查看引擎诊断' },
      });
    } else {
      const reasons = degs.filter((d) => d.severity === 'error' || d.severity === 'warn').map((d) => d.reason).join('；');
      checks.push({
        id: 'vision_ocr_full_power',
        title: '视觉与 OCR 满血引擎状态',
        status: 'error',
        summary: `引擎处于降级状态（${reasons || '缺少原生 OpenCV Pro 或 ONNX OCR 模型'}）`,
        detail: degs.map((d) => d.hint).filter(Boolean).join('；') || '请确认使用的是完整版桌面安装包，或前往设置 → 性能与基准排查。',
        action: { type: 'open_settings', label: '打开引擎诊断' },
      });
    }
  } else {
    checks.push({
      id: 'vision_ocr_full_power',
      title: '视觉与 OCR 满血引擎状态',
      status: 'warn',
      summary: '暂未获取到引擎健康状态',
      detail: '稍后可点击「重新体检」复核 OpenCV Pro 与 ONNX OCR 就绪状态。',
    });
  }

  // 3. Target window detection & aspect ratio check
  const absent = targetTitles.filter(q => !matchedWindows.some(w => String(w.title || '').toLowerCase().includes(q.toLowerCase())));
  if (absent.length && matchedWindows.length) {
    checks.push({
      id: 'other_windows', title: '其他目标窗口待核实', status: 'warn',
      summary: '未检测到 ' + absent.join('、'), detail: '请逐个打开目标窗口，子会话请在对应会话内核实。',
    });
  }
  if (matchedWindows.length > 0) {
    const w = matchedWindows[0];
    const cw = Number(w.client_width || w.width || 0);
    const ch = Number(w.client_height || w.height || 0);
    if (w.minimized || cw <= 0 || ch <= 0) {
      checks.push({
        id: 'target_window_geometry',
        title: '目标窗口分辨率与比例检测',
        status: 'warn',
        summary: `已检测到目标窗口「${w.title}」，但当前处于最小化状态`,
        detail: '运行前请先将目标窗口还原（不要最小化），并确保采用窗口化或无边框全屏（避免独占全屏与 Windows HDR）。',
      });
    } else if (refW > 0 && refH > 0) {
      const refRatio = refW / refH;
      const curRatio = cw / ch;
      const diffPct = Math.abs(curRatio - refRatio) / refRatio;
      if (diffPct > 0.06) {
        checks.push({
          id: 'target_window_geometry',
          title: '目标窗口分辨率与比例检测',
          status: 'warn',
          summary: `目标窗口「${w.title}」当前为 ${cw}×${ch}，宽高比与基准 ${refW}×${refH} 偏差 ${(diffPct * 100).toFixed(1)}%`,
          detail: `建议将目标程序切换为与 ${refW}×${refH} 同比例的窗口化/无边框模式（如 16:9 的 1920×1080、1600×900 或 1280×720），避免固定裁剪区偏移或模板匹配精度下降；同时建议关闭 Windows HDR 与第三方滤镜。`,
        });
      } else {
        checks.push({
          id: 'target_window_geometry',
          title: '目标窗口分辨率与比例检测',
          status: 'ok',
          summary: `已命中「${w.title}」（客户区 ${cw}×${ch}），宽高比与基准 ${refW}×${refH} 匹配`,
          detail: '引擎将自动完成跨分辨率坐标映射；请同时确认目标程序未开启独占全屏、Windows HDR 或画面滤镜。',
        });
      }
    } else {
      checks.push({
        id: 'target_window_geometry',
        title: '目标窗口分辨率与比例检测',
        status: 'ok',
        summary: `已命中目标窗口「${w.title}」（${cw}×${ch}）`,
        detail: '窗口状态正常。',
      });
    }
  } else if (targetTitles.length > 0) {
    checks.push({
      id: 'target_window_geometry',
      title: '目标窗口分辨率与比例检测',
      status: 'warn',
      summary: `当前未检测到目标窗口（匹配标题：${targetTitles.slice(0, 3).join(' / ')}）`,
      detail: refW > 0 && refH > 0
        ? `启动目标程序后点击右上角「重新体检」即可核验分辨率与权限。推荐使用 ${refW}×${refH} 同比例（如 16:9）窗口化/无边框模式，避免独占全屏与 HDR。`
        : '启动目标程序后可点击右上角「重新体检」核验窗口与权限状态。',
    });
  }

  // 4. Local paths cleared during sanitization or missing required paths
  const strippedPaths = importResult?.sanitized_source?.stripped_local_paths || [];
  const missingLocalPaths = collectEmptyLocalPathItems(flows, strippedPaths);
  if (missingLocalPaths.length > 0) {
    checks.push({
      id: 'local_paths_to_configure',
      title: '待补填的本机启动路径',
      status: 'warn',
      summary: `检测到 ${missingLocalPaths.length} 项本机路径已脱敏留空（若手动打开目标程序可忽略）`,
      detail: '分享包已自动剥离原作者本机盘符与用户名路径；若希望自动启动拉起客户端，请前往对应任务流配置填入你本机的安装路径。',
      items: missingLocalPaths.slice(0, 8),
    });
  } else {
    checks.push({
      id: 'local_paths_to_configure',
      title: '待补填的本机启动路径',
      status: 'ok',
      summary: '未发现需要手动补填的本机文件路径',
      detail: '所有路径参数已就绪或不需要本机绝对路径。',
    });
  }

  // 5. Child session check (only relevant when child_session is configured)
  if (anyUsesChildSession) {
    const canCs = Boolean(csStatus?.connected || csStatus?.rdpConnected || csStatus?.env?.canConnect);
    checks.push({
      id: 'child_session_support',
      title: 'Windows 子会话真后台能力',
      status: canCs ? 'ok' : 'warn',
      summary: canCs ? '当前系统支持并已就绪子会话后台运行' : '部分导入任务配置了「子会话运行」，但本机子会话尚未连接或未完成环境检查',
      detail: canCs
        ? '可直接在隔离后台桌面无感执行，不抢占本机键鼠。'
        : '请先前往顶部「子会话」工作台执行一键环境诊断与连接（Windows 家庭版不支持子会话时，可在任务卡片上切换为「本机运行」）。',
      ...(!canCs ? { action: { type: 'open_child_session', label: '前往子会话检查' } } : {}),
    });
  }

  // 6. Bundle integrity, engine version compatibility & paused timers
  if (importResult) {
    const issues = [];
    if (importResult.engine_compatible === false) {
      issues.push(`资源包要求引擎 >= v${importResult.min_engine_version}，当前为 v${importResult.engine_version}`);
    }
    if (Array.isArray(importResult.missing_external_files) && importResult.missing_external_files.length > 0) {
      issues.push(`缺少 ${importResult.missing_external_files.length} 个未内嵌的超大外部文件`);
    }
    if (Array.isArray(importResult.dependency_warnings) && importResult.dependency_warnings.length > 0) {
      issues.push(...importResult.dependency_warnings);
    }
    const pausedTimers = Number(importResult.disabled_auto_task_triggers || 0);
    if (issues.length > 0) {
      checks.push({
        id: 'bundle_integrity',
        title: '资源包完整性与版本兼容',
        status: 'error',
        summary: `发现 ${issues.length} 项兼容性或缺失依赖告警`,
        detail: issues.join('；'),
      });
    } else if (pausedTimers > 0) {
      checks.push({
        id: 'bundle_integrity',
        title: '资源包完整性与安全定时保护',
        status: 'info',
        summary: `全部依赖校验通过；已自动暂停导入包内 ${pausedTimers} 个自动定时开关以防误触发`,
        detail: '确认配置与环境体检无误后，可在「自动任务中心」手动开启需要的定时调度。',
      });
    } else {
      checks.push({
        id: 'bundle_integrity',
        title: '资源包完整性与版本兼容',
        status: 'ok',
        summary: `版本兼容（要求 >= v${importResult.min_engine_version || '0.1.0'}），无缺失子流程或外部文件`,
        detail: '所有任务流、界面路由图、素材模板与沙盒数据依赖均已完整落盘。',
      });
    }
  }

  const counts = { ok: 0, warn: 0, error: 0, info: 0 };
  for (const c of checks) counts[c.status] = (counts[c.status] || 0) + 1;
  const overall = counts.error > 0 ? 'error' : (counts.warn > 0 ? 'warn' : 'ok');

  return {
    checked_at: nowIso(),
    overall,
    summary_counts: counts,
    target_titles: targetTitles,
    reference_resolution: refW > 0 && refH > 0 ? `${refW}×${refH}` : '',
    checks,
  };
}

module.exports = { runBundleEnvCheck };
