'use strict';

const path = require('node:path');
const wh = require('../engine/winhelper');
const { runScriptBody } = require('../engine/sandbox');
const { isStopError } = require('../engine/primitives');
const { safeValue } = require('../shared/util');
const { evaluateFrame } = require('./scan-evaluation');
const { createOfflineContext, coordinates } = require('./offline-context');

function frameSource(opts) {
  return {
    imageBase64: String(opts.image_base64 || opts.image || '').replace(/^data:[^;]+;base64,/, '').trim(),
    filePath: String(opts.file_path || opts.filePath || '').trim(),
    captureName: String(opts.capture_name || opts.captureName || '').trim(),
  };
}

function gridMatches(grid, assertions) {
  if (assertions == null) return [];
  if (!grid || !Array.isArray(assertions) || !assertions.length) throw new Error('grid.assertions 应为非空数组且需要 grid');
  return assertions.map((item, idx) => {
    const tag = item?.tag;
    const row = Object.hasOwn(grid, tag) ? grid[tag] : null;
    const fail = why => { throw new Error('grid.assertions[' + idx + '] ' + why); };
    if (!row) fail('未知谓词 ' + tag);
    if (Object.values(item).includes(null)) fail('不能使用空值');
    if (Object.keys(item).some(k => !['tag','matched_count','min_matches','max_matches'].includes(k))) fail('包含未知参数');
    const exact = item.matched_count;
    if (exact === undefined && item.min_matches === undefined && item.max_matches === undefined) fail('需要 matched_count 或 min_matches / max_matches');
    if (exact !== undefined && (item.min_matches !== undefined || item.max_matches !== undefined)) fail('精确值和范围不能混用');
    const low = exact ?? item.min_matches ?? 0;
    const high = exact ?? item.max_matches ?? row.total_cells;
    if (![low,high].every(Number.isInteger) || low < 0 || high > row.total_cells || high < low) fail('命中数量不合法');
    return row.matched_count >= low && row.matched_count <= high;
  });
}

async function evaluateText(ctx, frame, regions, parseRegion, ids) {
  const out = [];
  for (const [idx, spec] of regions.entries()) {
    const id = String(spec?.id ?? 'ocr_' + (idx + 1));
    if (!spec || typeof spec !== 'object' || !id.trim() || ids.has(id)) throw new Error('OCR 项无效或重复 id ' + id);
    ids.add(id);
    const parsed = parseRegion(spec.region);
    if (spec.region && !parsed) throw new Error(id + ' OCR region 无效');
    const pattern = spec.expect_regex ? new RegExp(String(spec.expect_regex), 'i') : null;
    const lines = await ctx.ocr(frame, parsed?.str || '', Number(spec.scale || 0), spec.pad, spec.lang || '', {
      profile: spec.profile || 'auto', strictProfile: Boolean(spec.strictProfile), singleLine: Boolean(spec.singleLine),
      preprocess: spec.preprocess, contrast: spec.contrast, invert: spec.invert,
    });
    const text = lines.map(l => l.text).join(' ').trim();
    const matched = Boolean(text && (!pattern || pattern.test(text)) &&
      (!spec.expect_contains || text.toLowerCase().includes(String(spec.expect_contains).toLowerCase())));
    out.push({ id, ok: true, matched, text, lines: lines.slice(0, 15) });
  }
  return out;
}

function createVisionLab({ storage, configStore, acquireExploreCapture, parseExploreRegion }) {
  const context = (frame, opts, flow, logs) => createOfflineContext({ storage, configStore, frame, opts, flow, logs });
  async function withFrame(opts, callback, { allowLive = false, optional = false } = {}) {
    const source = frameSource(opts);
    if (!Object.values(source).some(Boolean) && !allowLive) {
      if (optional) return callback(null);
      throw new Error(opts.source_error || '样本缺少 capture_name / file_path / image_base64');
    }
    const frame = await acquireExploreCapture({
      ...source, windowTitle: String(opts.window_title || opts.windowTitle || '').trim(),
      className: opts.class_name || opts.className || '', processName: opts.process_name || opts.processName || '',
      hwnd: opts.hwnd || 0, exactTitle: Boolean(opts.exact_title || opts.exactTitle),
      allowIdeWindows: Boolean(opts.allow_ide_windows || opts.allowIdeWindows),
      executionMode: opts.execution_mode || opts.executionMode || 'local', allowScreen: Boolean(opts.allow_screen),
    });
    try {
      if (!(frame?.captureId > 0 && frame.width > 0 && frame.height > 0)) throw new Error('未取得有效图像帧');
      return await callback(frame);
    } finally {
      if (frame?.captureId > 0 && wh.isRunning()) await wh.call('release_capture', { captureId: frame.captureId }, 3000);
    }
  }

  async function evaluateScanOnCapture(opts = {}) {
    if (!opts.checks?.length && !opts.grid) return { ok: false, error: '需要 checks 或 grid' };
    try {
      return await withFrame(opts, frame => evaluateFrame(context(frame, opts), frame, opts), { allowLive: true });
    } catch (e) {
      if (isStopError(e)) throw e;
      return { ok: false, error: e.message, checks_requested: opts.checks?.length || 0, checks_evaluated: 0 };
    }
  }

  async function testVisionOffline(opts = {}) {
    const { samples: input, checks = [], grid, ocr_regions: regions = [] } = opts;
    if (!Array.isArray(input) || !input.length || input.length > 16) return { ok: false, error: 'samples 需要 1~16 个样本' };
    if (!Array.isArray(checks) || !Array.isArray(regions) || (!checks.length && !grid && !regions.length)) {
      return { ok: false, error: '请检查 checks、grid 和 ocr_regions' };
    }
    const samples = [];
    for (const [index, raw] of input.entries()) {
      const s = raw || {};
      const label = String(s.label || s.capture_name || (s.file_path && path.basename(String(s.file_path))) || 'sample_' + (index + 1));
      const t0 = Date.now();
      const row = { index, label, expected_match: s.expected_match ?? true };
      try {
        if (s.expected_match !== undefined && typeof s.expected_match !== 'boolean') throw new Error('expected_match 必须是布尔值');
        await withFrame(s, async frame => {
          const ctx = context(frame, coordinates(s, coordinates(opts)));
          const scan = checks.length || grid ? await evaluateFrame(ctx, frame, { ...opts, include_cell_results: false }) : null;
          if (scan) {
            row.scan = scan.results || scan.grid_summary;
            row.grid_summary = scan.grid_summary;
            row.checks_requested = scan.checks_requested;
            row.checks_evaluated = scan.checks_evaluated;
            row.evaluated_ids = scan.evaluated_ids;
          }
          row.image_size = { width: frame.width, height: frame.height };
          const tests = Object.values(scan?.results || {}).map(item => item.matched);
          tests.push(...gridMatches(scan?.grid_summary, s.grid_assertions ?? grid?.assertions));
          if (regions.length) {
            row.ocr = await evaluateText(ctx, frame, regions, parseExploreRegion, new Set(scan?.evaluated_ids));
            tests.push(...row.ocr.map(item => item.matched));
          }
          if (!tests.length) throw new Error('仅提供网格统计不能判定通过，请设置 grid.assertions 或样本 grid_assertions');
          row.matched = tests.every(Boolean);
          row.passed = row.matched === row.expected_match;
          row.ok = true;
          row.status = row.passed ? 'passed' : 'failed';
        });
      } catch (e) {
        if (isStopError(e)) throw e;
        Object.assign(row, { ok: false, status: 'invalid', passed: false, matched: null, error: e.message, scan_error: e.message });
      }
      row.elapsed_ms = Date.now() - t0;
      samples.push(row);
    }
    const valid = samples.filter(r => r.ok);
    const passed = valid.filter(r => r.passed).length;
    const summary = {
      total_samples: samples.length, valid_samples: valid.length, invalid_samples: samples.length - valid.length,
      passed_samples: passed, failed_samples: valid.length - passed,
      false_positives: valid.filter(r => r.matched && !r.expected_match).length,
      false_negatives: valid.filter(r => !r.matched && r.expected_match).length,
      pass_rate: Math.round(passed / samples.length * 1000) / 10,
      avg_ms: Math.round(samples.reduce((n, r) => n + r.elapsed_ms, 0) / samples.length),
    };
    return { ok: passed === samples.length, summary, samples };
  }

  async function evalFlowSnippet(opts = {}) {
    const script = String(opts.script || '').trim();
    if (!script) return { ok: false, error: '缺少 script 脚本代码片段' };
    const timeoutMs = Math.max(500, Math.min(15000, Math.trunc(Number(opts.timeout_ms) || 8000)));
    const t0 = Date.now();
    const logs = [];
    try {
      const flow = opts.flow_id ? await storage.loadFlow(opts.flow_id) : null;
      if (opts.flow_id && !flow) throw new Error('找不到流程 ' + opts.flow_id);
      return await withFrame(opts, async frame => {
        const ctx = context(frame, opts, flow, logs);
        const out = await runScriptBody(ctx, script, {
          timeoutMs, inputs: opts.inputs && typeof opts.inputs === 'object' ? opts.inputs : {},
        });
        return {
          ok: true, result: safeValue(out?.outputs?.result ?? null), data: safeValue(out?.outputs?.data ?? null),
          vars: safeValue(ctx.vars), logs, elapsed_ms: Date.now() - t0,
          ...(frame ? { image_size: { width: frame.width, height: frame.height } } : {}),
        };
      }, { optional: true });
    } catch (e) {
      if (isStopError(e)) throw e;
      return { ok: false, error: e.message, logs, elapsed_ms: Date.now() - t0 };
    }
  }

  return { testVisionOffline, evaluateScanOnCapture, evalFlowSnippet };
}

module.exports = { createVisionLab };
