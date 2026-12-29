'use strict';

function describeReadiness({ settings, ocr, status, captureStatus = null }) {
  const helper = Boolean(status?.tier0?.ok);
  const pro = status?.tier1 || {};
  const info = pro.info;
  const supports = name => Array.isArray(info?.capabilities) && info.capabilities.includes(name);
  const backend = status?.effective_backend || 'unavailable';
  const leases = Boolean(status?.tier0?.shmLeases);
  const vision = {
    mode: settings.vision_backend || 'auto',
    pro_available: Boolean(pro.available),
    pro_running: Boolean(pro.running),
    pro_idle_released: Boolean(pro.idle_released),
    effective_backend: backend,
    match_backend: backend,
    onnx_directml_compiled: Boolean(info?.onnx_directml_compiled),
    shm_ocr: leases && supports('shm_ocr'),
    shm_frame: leases && supports('shm_frame'),
    active_onnx_providers: info?.active_onnx_providers || {},
  };
  const degradations = [];
  const warn = (area, reason, hint, severity = 'warn') => degradations.push({ area, severity, reason, hint });
  if (!helper) warn('helper', status?.tier0?.error || status?.error || 'winhelper 未就绪', '请检查 native/winhelper.exe', 'error');
  if (backend !== 'pro') {
    warn('vision_pro', pro.error || status?.error || 'OpenCV/ONNX 高速内核未启用，找图使用内置通道',
      '运行 npm run build:visionpro 并将 vision_backend 保持 auto/pro');
  } else if (!vision.shm_ocr || !vision.shm_frame) {
    warn('shm', '截图共享内存或按请求持有帧的能力缺失，将使用 PNG 传输', '同时更新本机助手与视觉内核');
  }
  if (!ocr?.profiles) warn('ocr_probe', ocr?.error || 'OCR 状态探测失败', '检查模型目录和视觉内核', 'error');
  for (const key of ['fast', 'accurate']) {
    const profile = ocr?.profiles?.[key];
    if (!profile?.ready || (key === 'fast' && ocr.effective_backend !== 'onnx')) {
      const reason = profile?.error || (profile?.singleLineReady && !profile?.hasDet
        ? '仅单行识别可用，缺少文本检测模型 det.onnx'
        : (profile?.missing?.length ? '缺少 ' + profile.missing.join(', ') : '当前通道为 ' + (ocr?.effective_backend || 'unavailable')));
      warn('ocr_' + key, key + ' OCR 降级，' + reason, '检查模型及 OCR 设置 ' + (profile?.modelDir || ''));
    }
  }
  if (ocr?.text_variant?.ok === false) {
    warn('ocr_text_variant', '已设置 MEO_OCR_TEXT_VARIANT 但繁转简未生效，OCR 结果保持原字形：' + ocr.text_variant.error,
      '执行 npm install 确认 opencc-js 已安装，或把 MEO_OCR_TEXT_VARIANT 改为 zh-Hans；修改后需重启');
  }
  const capture = settings.capture_mode || 'auto';
  if (/^print_?window$/i.test(capture)) {
    warn('capture', '已配置 PrintWindow 兼容截图', '检查目标窗口是否支持快速截图');
  }
  if (captureStatus?.fallback_reason) {
    warn('capture', captureStatus.requested_backend + ' → ' + captureStatus.effective_backend + '，' + captureStatus.fallback_reason,
      '检查目标窗口、采集权限及驱动，重新采样后核对实际来源');
  }
  const readiness = {
    status: degradations.length ? 'degraded' : 'full_power',
    ocr_effective_backend: ocr?.effective_backend || 'unavailable',
    ocr_engine: ocr?.engine || 'OCR 不可用',
    ocr_profiles: ocr?.profiles || null,
    ocr_default_profile: ocr?.default_profile || 'auto',
    ocr_text_variant: ocr?.text_variant || null,
    ocr_shm_enabled: Boolean(vision.shm_ocr && ocr?.effective_backend === 'onnx'),
    vision_effective_backend: backend,
    match_backend: backend,
    onnx_directml_compiled: vision.onnx_directml_compiled,
    onnx_providers: vision.active_onnx_providers,
    capture_mode: capture,
    capture: captureStatus,
    degradations,
  };
  return { helper, ocr: Boolean(ocr?.ok), ocr_detail: ocr, vision, readiness };
}

module.exports = { describeReadiness };
