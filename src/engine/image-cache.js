'use strict';

const { isStopError } = require('./primitives');

// Conservative JS string accounting (UTF-16). Only retain the key and the reconstruction inputs.
class ImageCache {
  constructor(maxEntries = 64, maxBytes = 32 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.bytes = 0;
  }
  get size() { return this.entries.size; }
  clear() { this.entries.clear(); this.bytes = 0; }
  delete(key) {
    const old = this.entries.get(key);
    if (!old) return false;
    this.bytes -= old.bytes;
    return this.entries.delete(key);
  }
  get(key) {
    const old = this.entries.get(key);
    if (!old) return;
    this.entries.delete(key);
    this.entries.set(key, old);
    return old;
  }
  has(key) { return Boolean(this.get(key)); }
  add(key, params = {}, owner = '') {
    if (typeof key !== 'string' || !key) return false;
    this.delete(key);
    const spec = { key };
    if (typeof params.path === 'string' && params.path) spec.path = params.path;
    else if (typeof params.image === 'string' && params.image) spec.image = params.image;
    const bytes = 128 + 2 * (key.length + (spec.path || spec.image || '').length);
    if (bytes > this.maxBytes || this.maxEntries < 1) return false;
    while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      this.delete(this.entries.keys().next().value);
    }
    this.entries.set(key, { spec, bytes, owner });
    this.bytes += bytes;
    return true;
  }
}

function templateKeys() { return new ImageCache(256, 256 * 1024); }

// Cold registration and eviction recovery share one path. Each missing asset gets one retry.
async function invokeImageOperation({ invoke, method, payload, source, backend, image, templateKeys }) {
  const register = async () => {
    const result = await invoke('register_image', source.spec);
    if (!result?.ok) throw new Error(result?.error || '无法重新注册源图');
    source.owner = 'both';
  };
  if (source && source.owner !== backend && source.owner !== 'both') await register();
  let sourceRetried = false;
  let templateRetried = false;
  for (;;) {
    try {
      return await invoke(method, payload);
    } catch (e) {
      if (isStopError(e)) throw e;
      const reason = String(e?.message || '');
      if (!sourceRetried && source && reason.includes('source_not_cached')) {
        sourceRetried = true;
        await register();
      } else if (!templateRetried && image && !payload.image && reason.includes('template_not_cached')) {
        templateRetried = true;
        templateKeys?.delete(payload.templateKey);
        payload.image = image;
      } else {
        throw e;
      }
    }
  }
}

module.exports = { ImageCache, templateKeys, invokeImageOperation };
