'use strict';

/**
 * Game-agnostic Offline Mock-Image Replay Capture & No-Op Input Harness.
 *
 * Responsibility (Single Responsibility):
 *  - Replays a deterministic sequence of local image files or base64 frames into the native capture
 *    pipeline (`winhelper.import_capture`), allowing any Blueprint or Script flow to be regression-tested
 *    offline in milliseconds without launching any target application or sending OS input.
 */

const fs = require('node:fs');
const path = require('node:path');
const winhelper = require('./winhelper');

function createMockCaptureBackend(images = [], opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const loop = Boolean(o.loop);
  const items = (Array.isArray(images) ? images : []).filter(Boolean);
  let cursor = 0;
  let lastCap = null;
  const importedIds = [];

  async function nextCapture(fresh = true) {
    if (!fresh && lastCap) return lastCap;
    if (!items.length) throw new Error('离线回放未提供任何测试图片');
    const idx = cursor < items.length ? cursor : (loop ? cursor % items.length : items.length - 1);
    cursor += 1;
    const entry = items[idx];

    let payload;
    if (typeof entry === 'string') {
      const looksLikeBase64 = entry.startsWith('data:image/')
        || entry.startsWith('iVBORw0')
        || entry.startsWith('/9j/')
        || entry.startsWith('R0lGOD')
        || (entry.length > 512 && !fs.existsSync(entry));
      if (looksLikeBase64) {
        payload = { data: entry };
      } else {
        const full = path.resolve(entry);
        if (!fs.existsSync(full)) throw new Error(`离线回放图片不存在: ${full}`);
        payload = { data: fs.readFileSync(full).toString('base64') };
      }
    } else if (Buffer.isBuffer(entry)) {
      payload = { data: entry.toString('base64') };
    } else if (entry && typeof entry === 'object' && entry.base64) {
      payload = { data: entry.base64 };
    } else if (entry && typeof entry === 'object' && entry.path) {
      const full = path.resolve(entry.path);
      if (!fs.existsSync(full)) throw new Error(`离线回放图片不存在: ${full}`);
      payload = { data: fs.readFileSync(full).toString('base64') };
    } else {
      throw new Error('无效的离线回放图片项');
    }

    const res = await winhelper.call('import_capture', payload, 15000);
    const cap = {
      captureId: Number(res.captureId || 0),
      width: Number(res.width || 0),
      height: Number(res.height || 0),
      mockIndex: idx,
      backend: 'mock',
    };
    if (cap.captureId) importedIds.push(cap.captureId);
    lastCap = cap;
    return cap;
  }

  async function releaseAll() {
    for (const id of importedIds.splice(0)) {
      await winhelper.call('release_capture', { captureId: id }, 3000).catch(() => {});
    }
    lastCap = null;
  }

  return {
    name: 'mock',
    get cursor() { return cursor; },
    get totalFrames() { return items.length; },
    capture: nextCapture,
    releaseAll,
  };
}

function createNoOpInteractionRecorder() {
  const actions = [];
  const rec = (type, detail) => {
    actions.push({ type, ts: Date.now(), ...(detail || {}) });
    return { ok: true, simulated: true };
  };
  return {
    name: 'noop',
    actions,
    click: async (x, y, opts) => rec('click', { x, y, opts }),
    move: async (x, y) => rec('move', { x, y }),
    moveRelative: async (dx, dy, opts) => rec('moveRelative', { dx, dy, opts }),
    drag: async (x1, y1, x2, y2, opts) => rec('drag', { x1, y1, x2, y2, opts }),
    key: async (key, action) => rec('key', { key, action }),
    combo: async (keys) => rec('combo', { keys }),
    text: async (str) => rec('text', { text: str }),
    scroll: async (x, y, delta) => rec('scroll', { x, y, delta }),
  };
}

module.exports = { createMockCaptureBackend, createNoOpInteractionRecorder };
