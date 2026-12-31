'use strict';

const winhelper = require('./winhelper');
const vision = require('./vision-backend');
const { ocrFile, ocrShm, isShuttingDown, getShutdownEpoch } = require('./ocr');
const { withCaptureFrames } = require('./frame-lease');
const { isStopError } = require('./primitives');

function saveOcrCrop(captureId, region = '', scale = 0, pad, outPath = '', opts = {}) {
  const params = { captureId, region: region || '', scale: Number(scale) || 0 };
  if (pad != null && pad !== '') params.pad = Number(pad);
  if (outPath) params.outPath = outPath;
  if (opts?.preprocess) params.preprocess = String(opts.preprocess);
  if (opts?.invert) params.invert = true;
  if (Number(opts?.contrast) > 0) params.contrast = Number(opts.contrast);
  return winhelper.call('save_ocr_crop', params, 30000);
}

async function readCaptureOcr(settings, captureId, region = '', opts = {}) {
  const { scale = 0, pad, lang = '' } = opts;
  const startEpoch = typeof getShutdownEpoch === 'function' ? getShutdownEpoch() : 0;
  if (typeof isShuttingDown === 'function' && isShuttingDown()) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable' };
  }
  const config = {
    lang,
    backend: String(settings.ocr_backend || 'auto').trim().toLowerCase(),
    modelDir: settings.ocr_model_dir || '',
    accurateModelDir: settings.ocr_model_dir_accurate || '',
    visionProPath: settings.vision_pro_path || '',
    vlm: settings.ocr_vlm || null,
    profile: String(opts.profile || 'auto').trim().toLowerCase(),
    prompt: opts.prompt || '',
    strictProfile: Boolean(opts.strictProfile),
    singleLine: Boolean(opts.singleLine),
  };
  const useShm = opts.shm !== false && config.backend !== 'winrt' && config.profile !== 'vlm' &&
    vision.isProAvailable(config.visionProPath);
  let fallbackReason;
  if (useShm) {
    try {
      const res = await withCaptureFrames(async borrow => {
        const frame = await borrow(captureId, region, 'ocr');
        return ocrShm(frame.shmName, {
          ...config,
          offsetX: frame.offsetX, offsetY: frame.offsetY,
          scale: Number(scale) > 0 ? Number(scale) : (region && Math.min(frame.width, frame.height) < 60 ? 2 : 1),
          pad: pad != null && pad !== '' ? Number(pad) : (region ? 8 : 0),
          preprocess: opts.preprocess || '', invert: Boolean(opts.invert), contrast: Number(opts.contrast) || 0,
        });
      });
      if (res?.ok || res?.shutdown || (res && !res.skipped && config.strictProfile)) return res;
      if ((typeof isShuttingDown === 'function' && isShuttingDown())
        || (typeof getShutdownEpoch === 'function' && getShutdownEpoch() !== startEpoch)) {
        return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable' };
      }
      fallbackReason = res?.error || res?.reason || 'shm_unavailable';
    } catch (e) {
      if (isStopError(e)) throw e;
      if ((typeof isShuttingDown === 'function' && isShuttingDown())
        || (typeof getShutdownEpoch === 'function' && getShutdownEpoch() !== startEpoch)) {
        return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable' };
      }
      fallbackReason = e.message;
    }
  }
  if ((typeof isShuttingDown === 'function' && isShuttingDown())
    || (typeof getShutdownEpoch === 'function' && getShutdownEpoch() !== startEpoch)) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable' };
  }
  const crop = await saveOcrCrop(captureId, region, scale, pad, '', opts);
  if (!crop?.path) throw new Error(crop?.error || 'OCR 裁图失败');
  const res = await ocrFile(crop.path, {
    ...config, keepFile: false,
    offsetX: crop.offsetX, offsetY: crop.offsetY, scale: crop.scale, pad: crop.pad,
  });
  return fallbackReason ? { ...res, shmUsed: false, shmFallbackReason: fallbackReason } : res;
}

async function readCaptureLines(settings, captureId, region = '', opts = {}) {
  const res = await readCaptureOcr(settings, captureId, region, { scale: 2, ...opts });
  if (!res?.ok || !Array.isArray(res.lines)) throw new Error(res?.error || 'OCR 未返回有效结果');
  return res.lines;
}

module.exports = { saveOcrCrop, readCaptureOcr, readCaptureLines };
