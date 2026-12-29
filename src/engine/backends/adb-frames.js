'use strict';

const { inspectChecks, STATIC_SCAN_KINDS, assertCheckResults } = require('../../shared/scan-contract');
const { scheduleDeadline } = require('../primitives');
const { PNG_LIMIT } = require('./adb-transport');

const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

function verifyAdbPng(data, source) {
  if (!Buffer.isBuffer(data) || data.length < 45 || data.length > PNG_LIMIT ||
      !data.subarray(0, 16).equals(pngHeader) || !data.subarray(-12).equals(pngEnd)) {
    throw new Error('ADB 采集未返回完整 PNG 或超过容量上限');
  }
  if (data.readUInt32BE(16) !== source.width || data.readUInt32BE(20) !== source.height) {
    throw new Error('ADB PNG 尺寸与设备视口不一致');
  }
}

// Public checks have already been compiled (including asset resolution).
// Validate points and regions in device pixels, never in desktop coordinates.
function validateNativeChecks(checks, source) {
  if (!Array.isArray(checks) || !checks.length || checks.length > 512 ||
      checks.some(c => !STATIC_SCAN_KINDS.includes(c?.kind))) throw new Error('ADB scan 需要 1–512 个静态单帧检查');
  // templateKey stores the original asset filename followed by its revision.
  // inspectChecks validates that name, not the compiled base64 image bytes.
  const specs = checks.map(c => c.kind === 'template'
    ? { ...c, image: c.templateKey?.split(':')[0] || c.image } : c);
  const errors = inspectChecks(specs, { still: true, requireId: true, frameSize: source });
  if (errors.length) throw new Error(errors.join('，'));
  for (const c of checks) {
    if (c.kind === 'template' && !c.image) throw new Error('ADB 模板尚未编译');
    if (!c.region) continue;
    const [x, y, w, h] = c.region.trim().split(/[,;\s]+/).map(Number);
    if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || x + w > source.width || y + h > source.height) {
      throw new Error('ADB 扫描区域超出目标屏');
    }
  }
}

function createAdbFrames(host) {
  const helper = host.call ? host : require('../winhelper');
  const owned = new Set();
  const releasing = new Map();
  // Native IDs are process-local integers. Pin the generation at the first
  // import (which may itself launch the helper), never at backend construction.
  let generation;
  const current = () => helper.restartCount?.() ?? 0;
  const alive = () => generation === undefined || (generation === current() && helper.isRunning?.() !== false);
  function verify() {
    if (!alive()) throw new Error('ADB 截图服务已重启或退出，旧 captureId 已失效，请重建实例');
  }
  async function releaseOne(id) {
    if (releasing.has(id)) return releasing.get(id);
    if (!owned.has(id)) throw new Error('ADB captureId 不属于本实例或已释放');
    let cancel;
    const timeout = new Promise((_, reject) => {
      cancel = scheduleDeadline(3000, () => reject(new Error('ADB 释放截图超时')));
    });
    const release = () => alive() ? helper.call('release_capture', { captureId: id }, 3000) : { discarded: true };
    const done = Promise.race([timeout, Promise.resolve().then(release)])
      .then(r => {
        if (r?.ok === false) throw new Error('ADB 释放截图失败');
        owned.delete(id);
        return !r?.discarded;
      })
      .finally(() => {
        cancel();
        releasing.delete(id);
      });
    releasing.set(id, done);
    return done;
  }

  return {
    verify,
    get size() { return owned.size; },
    async release(id) {
      const ids = id === undefined ? [...owned] : [id];
      const results = await Promise.allSettled(ids.map(releaseOne));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
      const released = results.filter(r => r.value).length;
      return { ok: true, released, discarded: ids.length - released };
    },
    async import(data, source, scope) {
      verify();
      if (owned.size >= 8 || (owned.size + 1) * source.width * source.height * 4 > 128 * 1024 * 1024) {
        throw new Error('ADB 未释放截图达到预算，请先释放');
      }
      verifyAdbPng(data, source);
      const pending = helper.call('import_capture', { data }, scope.remaining());
      generation ??= current();
      const res = await pending;
      verify();
      const id = res?.captureId;
      if (!Number.isSafeInteger(id) || id <= 0 || owned.has(id)) throw new Error('ADB 原生导入返回无效 captureId');
      owned.add(id);
      // Native imports can outlive a cancelled await. Reclaim their eventual ID.
      if (scope.signal.aborted || res.ok === false || res.width !== source.width || res.height !== source.height) {
        await releaseOne(id);
        scope.signal.throwIfAborted();
        throw new Error('ADB 原生导入尺寸与设备视口不一致');
      }
      return { captureId: id, width: source.width, height: source.height, import_backend: res.import_backend ?? null };
    },
    async scan(captureId, checks, scope) {
      verify();
      if (!owned.has(captureId)) throw new Error('ADB 采集帧已失效');
      const ret = await helper.call('scan', { captureId, checks, ephemeral: true }, scope.remaining());
      verify();
      if (ret?.ok === false) throw new Error(ret.error || 'ADB 扫描失败');
      assertCheckResults(checks, ret?.results, { exact: true, requirePixelCount: true });
      return ret.results;
    },
  };
}

module.exports = { createAdbFrames, validateNativeChecks, verifyAdbPng };
