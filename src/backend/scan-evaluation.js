'use strict';

const { buildScanChecks, evalWhen, scanFrame } = require('../engine/scan-utils');
const { createGridBoard } = require('../engine/ui-grid-board');

async function evaluateFrame(ctx, capInfo, opts = {}) {
  const rawChecks = opts.checks ?? [];
  if (!Array.isArray(rawChecks)) throw new Error('checks 必须为数组');
  const gridCfg = opts.grid;
  const sc = ctx.getCoordScale(capInfo);
  const refW = sc?.refW || capInfo.width;
  const refH = sc?.refH || capInfo.height;
  const allChecks = [...rawChecks];
  let gridMeta = null;
  const gridCellCheckIds = new Set();

  if (gridCfg) {
    if (gridCfg.cells !== undefined && !Array.isArray(gridCfg.cells)) throw new Error('grid.cells 应为格子坐标数组');
    for (const key of ['rows', 'cols']) {
      if (gridCfg[key] !== undefined && (!Number.isSafeInteger(gridCfg[key]) || gridCfg[key] < 1)) throw new Error('grid.' + key + ' 应为正整数');
    }
    const preds = (gridCfg.predicates && typeof gridCfg.predicates === 'object' && !Array.isArray(gridCfg.predicates))
      ? Object.entries(gridCfg.predicates)
      : [];
    if (preds.length === 0) {
      throw new Error('grid.predicates 不能为空');
    }
    const board = createGridBoard(null, gridCfg);
    if (![board.rows, board.cols].every(Number.isSafeInteger) || board.rows * board.cols * preds.length > 10000) {
      throw new Error('grid 行列必须有效且谓词总数不得超过 10000');
    }
    const defaultSz = Math.max(6, Math.round(Number(gridCfg.cellSampleSize ?? gridCfg.sampleSize ?? 28)));
    const GEOM_KEYS = new Set(['subRect', 'anchorX', 'anchorY', 'sampleSize', 'offsetX', 'offsetY', 'dx', 'dy', 'w', 'h', 'width', 'height']);
    const cellList = Array.isArray(gridCfg.cells)
      ? gridCfg.cells
      : (() => {
        const arr = [];
        for (let r = 0; r < board.rows; r += 1) {
          for (let c = 0; c < board.cols; c += 1) arr.push([r, c]);
        }
        return arr;
      })();

    if (!cellList.length || cellList.length * preds.length > 10000) throw new Error('grid 格子为空或检查数量超过 10000');
    for (const cell of cellList) {
      if (!Array.isArray(cell) || cell.length !== 2) throw new Error('grid.cells 每项应为 [行,列]');
      const [r, c] = cell;
      if (![r, c].every(Number.isInteger) || r < 0 || c < 0 || r >= board.rows || c >= board.cols) throw new Error('grid.cells 包含越界索引');
      for (const [tag, spec] of preds) {
        if (!tag.trim() || ['__proto__', 'constructor', 'prototype'].includes(tag) || !spec || typeof spec !== 'object' ||
            Array.isArray(spec) || ['id', 'when', 'region'].some(key => Object.hasOwn(spec, key)) || spec.enabled === false) {
          throw new Error('grid.predicates 非法项 ' + tag);
        }
        const kind = spec.kind ?? spec.type ?? 'hsv_ratio';
        if (!['color_ratio', 'hsv_ratio'].includes(String(kind).toLowerCase())) throw new Error('grid.predicates ' + tag + ' 不支持 kind ' + kind);
        const id = `__grid_${tag}_${r}_${c}`;
        const reg = board.cellSubRegion(r, c, spec, defaultSz);
        const cleanSpec = {};
        for (const [k, v] of Object.entries(spec || {})) {
          if (!GEOM_KEYS.has(k) && k !== 'threshold') cleanSpec[k] = v;
        }
        allChecks.push({
          id,
          kind,
          region: reg,
          minRatio: spec.minRatio ?? spec.threshold ?? 0.12,
          ...cleanSpec,
        });
        gridCellCheckIds.add(id);
      }
    }
    gridMeta = { rows: board.rows, cols: board.cols, preds, cellList };
  }

  const { nativeChecks, specList } = await buildScanChecks(ctx, allChecks, {
    still: true, requireId: true, frameSize: { width: refW, height: refH },
  });
  if (!nativeChecks.length) throw new Error('没有可执行的静态视觉规则');
  if (nativeChecks.length !== allChecks.length) throw new Error('部分静态视觉规则未执行');
  const t0 = Date.now();
  const { results } = await scanFrame(ctx, nativeChecks, { ephemeral: true, requirePixelCount: true });
  const scope = ctx.evalScope({ scan: results });
  const scaledResults = Object.fromEntries(specList.map(spec => [
    spec.id, { ...results[spec.id], matched: evalWhen(spec, results, scope) },
  ]));
  const evalMs = Date.now() - t0;
  let gridSummary = null;
  if (gridMeta) {
    gridSummary = {};
    const topK = Math.max(1, Math.min(20, Math.round(Number(opts.top_k ?? 5))));
    for (const [tag, spec] of gridMeta.preds) {
      const minR = Number(spec?.minRatio ?? spec?.threshold ?? 0.12);
      const matrix = Array.from({ length: gridMeta.rows }, () => Array(gridMeta.cols).fill(null));
      const entries = [];
      let matchedCount = 0;
      let sum = 0;
      for (const [r, c] of gridMeta.cellList) {
        const item = scaledResults[`__grid_${tag}_${r}_${c}`] || {};
        const hasNum = item.ratio !== undefined && item.ratio !== null && Number.isFinite(Number(item.ratio));
        const ratio = hasNum ? Math.round(Number(item.ratio) * 10000) / 10000 : (item.matched ? 1 : 0);
        const matched = item.matched;
        if (matched) matchedCount += 1;
        matrix[r][c] = Math.round(ratio * 1000) / 1000;
        sum += ratio;
        entries.push({ r, c, ratio, matched });
      }
      const sorted = [...entries].sort((a, b) => b.ratio - a.ratio);
      const asc = [...sorted].reverse();
      const mid = Math.floor(asc.length / 2);
      const p50 = asc.length === 0 ? 0 : (asc.length % 2 === 1 ? asc[mid].ratio : Math.round(((asc[mid - 1].ratio + asc[mid].ratio) / 2) * 10000) / 10000);
      gridSummary[tag] = {
        rows: gridMeta.rows,
        cols: gridMeta.cols,
        total_cells: entries.length,
        matched_count: matchedCount,
        threshold: minR,
        min: asc.length ? asc[0].ratio : 0,
        max: sorted.length ? sorted[0].ratio : 0,
        p50,
        mean: entries.length ? Math.round((sum / entries.length) * 10000) / 10000 : 0,
        top: sorted.slice(0, topK),
        bottom: asc.slice(0, topK),
        matrix,
      };
    }
  }

  const includeCellResults = Boolean(opts.include_cell_results);
  const outResults = {};
  for (const [k, v] of Object.entries(scaledResults)) {
    if (!includeCellResults && gridCellCheckIds.has(k)) continue;
    outResults[k] = v;
  }

  return {
    ok: true,
    source: capInfo.source || capInfo.mode,
    image_size: { width: capInfo.width, height: capInfo.height },
    reference_size: { width: refW, height: refH },
    scaled: Boolean(sc?.active),
    checks_requested: allChecks.length,
    checks_evaluated: Object.keys(scaledResults).length,
    evaluated_ids: Object.keys(scaledResults),
    eval_ms: evalMs,
    ...(Object.keys(outResults).length > 0 ? { results: outResults } : {}),
    ...(gridSummary ? { grid_summary: gridSummary } : {}),
  };
}

module.exports = { evaluateFrame };
