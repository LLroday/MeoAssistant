'use strict';

/**
 * GAP-142: Sandboxed project module loader for MeoScript (meo.require).
 * Loads read-only .js / .json CommonJS modules strictly from data/user-data/scripts/,
 * isolated inside the script VM context with per-run caching, cycle safety, and deadline enforcement.
 */

const vm = require('node:vm');
const { NodeError, isStopError } = require('./primitives');
const {
  MAX_MODULE_BYTES,
  MAX_CACHED_MODULES,
  resolveModuleCandidates,
  dirOfScriptModule,
} = require('../shared/script-module-contract');

function createModuleLoader({ readModuleText, getSdk, getVmContext, getConsole, getDeadline, checkStop }) {
  const cache = new Map(); // canonicalPath ("scripts/...") -> module record
  let fallbackContext = null;

  function ensureContext() {
    const provided = typeof getVmContext === 'function' ? getVmContext() : null;
    if (provided) return provided;
    if (!fallbackContext) {
      const sdk = typeof getSdk === 'function' ? getSdk() : {};
      const con = typeof getConsole === 'function' ? getConsole() : console;
      fallbackContext = vm.createContext({ meo: sdk, console: con });
    }
    return fallbackContext;
  }

  function loadModule(specifier, fromDir = '') {
    if (typeof checkStop === 'function') checkStop();
    const resolved = resolveModuleCandidates(specifier, fromDir);
    if (!resolved.ok) {
      throw new NodeError(resolved.error);
    }

    let foundPath = '';
    let source = null;
    for (const candidate of resolved.candidates) {
      if (cache.has(candidate)) {
        return cache.get(candidate).exports;
      }
      const text = readModuleText(candidate);
      if (typeof text === 'string') {
        foundPath = candidate;
        source = text;
        break;
      }
    }

    if (!foundPath || source === null) {
      throw new NodeError(`meo.require 找不到模块「${specifier}」（已查找：${resolved.candidates.join(', ')}）`);
    }

    const byteLen = Buffer.byteLength(source, 'utf8');
    if (byteLen > MAX_MODULE_BYTES) {
      throw new NodeError(`meo.require 模块「${foundPath}」体积超出限制（${byteLen} > ${MAX_MODULE_BYTES} 字节）`);
    }
    if (cache.size >= MAX_CACHED_MODULES) {
      throw new NodeError(`meo.require 已达到单次运行最大缓存模块数上限（${MAX_CACHED_MODULES}）`);
    }

    const mod = {
      id: foundPath,
      filename: foundPath,
      exports: {},
      loaded: false,
    };

    if (foundPath.toLowerCase().endsWith('.json')) {
      try {
        mod.exports = JSON.parse(source);
        mod.loaded = true;
        cache.set(foundPath, mod);
        return mod.exports;
      } catch (e) {
        throw new NodeError(`meo.require 解析 JSON 模块「${foundPath}」失败：${e.message || e}`);
      }
    }

    // Register before execution for standard CommonJS circular-dependency support
    cache.set(foundPath, mod);
    const modDir = dirOfScriptModule(foundPath);
    const scopedRequire = (subSpec) => loadModule(subSpec, modDir);
    const sdk = typeof getSdk === 'function' ? getSdk() : {};
    const con = typeof getConsole === 'function' ? getConsole() : console;
    const deadline = typeof getDeadline === 'function' ? Number(getDeadline() || 0) : 0;

    try {
      const wrapped = `(function(exports, require, module, meo, console, __filename, __dirname) { "use strict";\n${source}\n})`;
      const script = new vm.Script(wrapped, { filename: `meo-module:${foundPath}` });
      const vmCtx = ensureContext();
      const timeoutOpts = deadline > 0 ? { timeout: Math.max(1, deadline - Date.now()) } : {};
      const fn = script.runInContext(vmCtx, timeoutOpts);
      fn(mod.exports, scopedRequire, mod, sdk, con, foundPath, modDir);
      mod.loaded = true;
      return mod.exports;
    } catch (e) {
      cache.delete(foundPath);
      if (isStopError(e) || e instanceof NodeError) throw e;
      throw new NodeError(`meo.require 加载模块「${foundPath}」出错：${e.message || e}`);
    }
  }

  return {
    require: (specifier) => loadModule(specifier, ''),
    clear: () => cache.clear(),
    listLoaded: () => [...cache.keys()],
  };
}

module.exports = { createModuleLoader };
