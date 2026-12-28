'use strict';

const wh = require('../engine/winhelper');
const vision = require('../engine/vision-backend');
const { readCaptureOcr } = require('../engine/capture-ocr');
const { resolveOcrProfileDir } = require('../engine/ocr');
const { isStopError } = require('../engine/primitives');
const { templateKeys } = require('../engine/image-cache');
const { isAssetName } = require('../shared/util');

// Pixel operations shared by live execution, recorded frames and the read-only snippet host.
// A fixed capture never permits sourcing another frame, another window or a registered source.
function createPerceptionHost({ storage, configStore, fixed, useShm = () => true, templates = templateKeys() }) {
  const getSettings = () => configStore.getSettings?.() || {};
  function checkId(id) {
    if (fixed !== undefined && (!fixed?.captureId || Number(id) !== fixed.captureId)) {
      throw new Error('[只读沙盒] 只能读取当前绑定的离线截图');
    }
    return id;
  }
  function checkSource(params) {
    if (fixed === undefined) return;
    checkId(params?.captureId);
    if (params.sourceKey || params.sourceImage || params.sourcePath || params.sourceShm || params.templateCaptureId) {
      throw new Error('[只读沙盒] 仅支持本次截图和本地模板素材');
    }
  }
  function options(params) {
    const settings = getSettings();
    return { mode: params?.backend || settings.vision_backend || 'auto', customPath: settings.vision_pro_path || '' };
  }
  const call = (method, id, params) => wh.call(method, { ...params, captureId: checkId(id) }, 30000);
  return {
    async readAsset(name) {
      if (!isAssetName(name)) throw new Error('素材名称无效，请使用 list_assets 返回的文件名，不能传入路径或别名');
      return storage.readAsset(name);
    },
    findColor: (id, color, tolerance, region) => call('find_color', id, { color, tolerance, region }),
    colorRatio: (id, color, tolerance, region, minRatio, minCount) =>
      call('color_ratio', id, { color, tolerance, region, minRatio, minCount }),
    checkPixels: (id, points, mode = 'all') => call('check_pixels', id, { points, mode }),
    readPixel: (id, x, y) => call('read_pixel', id, { x, y }),
    compare: (id, image, region) => call('compare', id, { image, region }),
    async encodeCapture(id, region, maxWidth, format, quality) {
      const res = await call('encode', id, { region: region || '', maxWidth: maxWidth || 0, format: format || 'png', quality: quality || 90 });
      return { data: res.png, width: res.width, height: res.height };
    },
    async ocrCapture(id, region = '', scale = 0, pad, lang = '', opts = {}) {
      if (fixed !== undefined && opts?.profile === 'vlm') throw new Error('[只读沙盒] 离线截图不能发往外部 OCR 服务');
      return readCaptureOcr(getSettings(), checkId(id), region, { ...opts, scale, pad, lang, shm: useShm() });
    },
    async hsvBlobAnalyze(params) {
      checkSource(params);
      return vision.hsvBlobAnalyze(params, options(params));
    },
    async featureMatch(params) {
      checkSource(params);
      return vision.featureMatch(params, options(params));
    },
    async matchTemplates(params) {
      checkSource(params);
      return vision.matchTemplates(params, options(params));
    },
    async visionPipeline(params) {
      checkSource(params);
      const payload = { ...(params || {}) };
      if (payload.head && typeof payload.head === 'object' && String(payload.head.kind || payload.head.type || '').toLowerCase() === 'ocr') {
        const settings = getSettings();
        payload.head = { ...payload.head };
        if (!payload.head.modelDir) {
          const prof = String(payload.head.profile || 'fast').trim().toLowerCase();
          payload.head.modelDir = resolveOcrProfileDir(prof === 'accurate' ? 'accurate' : 'fast', {
            modelDir: settings.ocr_model_dir || '',
            accurateModelDir: settings.ocr_accurate_model_dir || '',
          });
        }
      }
      return vision.visionPipeline(payload, options(params));
    },
    async matchTemplate(params) {
      checkSource(params);
      const opts = options(params);
      const key = params?.templateKey;
      if (key && params.image && opts.mode === 'builtin' && templates.has(key)) {
        const stripped = { ...params };
        delete stripped.image;
        try { return await vision.matchTemplate(stripped, opts); }
        catch (e) {
          if (isStopError(e) || !String(e?.message).includes('template_not_cached')) throw e;
          templates.delete(key);
        }
      }
      const res = await vision.matchTemplate(params, opts);
      if (key && params?.image && opts.mode === 'builtin') templates.add(key);
      return res;
    },
  };
}

module.exports = { createPerceptionHost };
