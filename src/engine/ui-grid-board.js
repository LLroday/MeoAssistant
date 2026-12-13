'use strict';

/**
 * GAP-74: Universal 2D & Perspective/Isometric Grid Board Engine (`meo.ui.createGridBoard`)
 *
 * Strictly domain-agnostic grid geometry + single-frame cell sensing + verified drag/drop placement:
 * - Supports axis-aligned grids (`rect: { x, y, w, h }`) AND 4-corner perspective/isometric grids
 *   (`corners: { topLeft, topRight, bottomRight, bottomLeft }`) via exact projective homography.
 * - Maps `(row, col) <-> (screenX, screenY)` including multi-cell footprint centers.
 * - Scans all cells in ONE single `meo.scan` frame (`scanCells`) for occupancy/color/tile classification.
 * - Executes verified drag-to-cell placement (`placeItem`) with optional rotation key and visual diff check.
 */

function solveLinear8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col]; M[col] = M[pivot]; M[pivot] = tmp;
    }
    const div = M[col][col];
    for (let c = col; c <= n; c += 1) M[col][c] /= div;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c += 1) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

function computeHomography(srcPts, dstPts) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i += 1) {
    const [u, v] = srcPts[i];
    const [x, y] = dstPts[i];
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
    b.push(x);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
    b.push(y);
  }
  const h = solveLinear8(A, b);
  if (!h) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function applyHomography(H, u, v) {
  const w = H[6] * u + H[7] * v + H[8];
  const denom = Math.abs(w) < 1e-9 ? 1e-9 : w;
  return {
    x: (H[0] * u + H[1] * v + H[2]) / denom,
    y: (H[3] * u + H[4] * v + H[5]) / denom,
  };
}

function createGridBoard(sdk, cfg = {}) {
  const rows = Math.max(1, Math.round(Number(cfg.rows ?? 5)));
  const cols = Math.max(1, Math.round(Number(cfg.cols ?? 5)));
  const cellSampleSize = Math.max(8, Math.round(Number(cfg.cellSampleSize ?? 28)));

  let tl; let tr; let br; let bl;
  if (cfg.corners && typeof cfg.corners === 'object') {
    const c = cfg.corners;
    tl = c.topLeft || c.tl || [0, 0];
    tr = c.topRight || c.tr || [cols * 50, 0];
    br = c.bottomRight || c.br || [cols * 50, rows * 50];
    bl = c.bottomLeft || c.bl || [0, rows * 50];
  } else {
    const r = cfg.rect || { x: 0, y: 0, w: cols * 60, h: rows * 60 };
    tl = [Number(r.x || 0), Number(r.y || 0)];
    tr = [Number(r.x || 0) + Number(r.w || 300), Number(r.y || 0)];
    br = [Number(r.x || 0) + Number(r.w || 300), Number(r.y || 0) + Number(r.h || 300)];
    bl = [Number(r.x || 0), Number(r.y || 0) + Number(r.h || 300)];
  }

  const unitCorners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const screenCorners = [tl, tr, br, bl].map((p) => [Number(p[0]), Number(p[1])]);
  const H = computeHomography(unitCorners, screenCorners);
  const Hinv = computeHomography(screenCorners, unitCorners);

  const uvToScreen = (u, v) => {
    if (H) {
      const p = applyHomography(H, u, v);
      return { x: Math.round(p.x), y: Math.round(p.y) };
    }
    // Fallback bilinear interpolation
    const x = (1 - u) * (1 - v) * screenCorners[0][0]
      + u * (1 - v) * screenCorners[1][0]
      + u * v * screenCorners[2][0]
      + (1 - u) * v * screenCorners[3][0];
    const y = (1 - u) * (1 - v) * screenCorners[0][1]
      + u * (1 - v) * screenCorners[1][1]
      + u * v * screenCorners[2][1]
      + (1 - u) * v * screenCorners[3][1];
    return { x: Math.round(x), y: Math.round(y) };
  };

  const cellToScreen = (row, col, anchorX = 0.5, anchorY = 0.5) => {
    const u = (Number(col) + Number(anchorX)) / cols;
    const v = (Number(row) + Number(anchorY)) / rows;
    return uvToScreen(u, v);
  };

  const screenToCell = (x, y) => {
    if (!Hinv) return null;
    const uv = applyHomography(Hinv, Number(x), Number(y));
    const col = Math.floor(uv.x * cols);
    const row = Math.floor(uv.y * rows);
    const inBounds = row >= 0 && row < rows && col >= 0 && col < cols;
    return { row, col, u: uv.x, v: uv.y, inBounds };
  };

  const cellRegion = (row, col, size = cellSampleSize) => {
    const pt = cellToScreen(row, col);
    const s = Math.max(6, Math.round(Number(size) || cellSampleSize));
    const half = Math.floor(s / 2);
    return `${Math.max(0, pt.x - half)},${Math.max(0, pt.y - half)},${s},${s}`;
  };

  /**
   * Compute screen center for a multi-cell piece footprint (e.g. [[col, row], ...] or [{ row, col }]).
   */
  const footprintToScreen = (cells = []) => {
    const list = Array.isArray(cells) ? cells : [];
    if (list.length === 0) return cellToScreen(0, 0);
    let sx = 0;
    let sy = 0;
    for (const item of list) {
      const r = Array.isArray(item) ? Number(item[1]) : Number(item.row ?? item.y ?? 0);
      const c = Array.isArray(item) ? Number(item[0]) : Number(item.col ?? item.x ?? 0);
      const pt = cellToScreen(r, c);
      sx += pt.x;
      sy += pt.y;
    }
    return {
      x: Math.round(sx / list.length),
      y: Math.round(sy / list.length),
    };
  };

  /**
   * Inspect all (or selected) cells in a SINGLE `meo.scan` call!
   * predicates: Record<tagName, { kind?: 'hsv_ratio', hMin, hMax, sMin, sMax?, vMin, vMax?, minRatio? }>
   */
  const scanCells = async (predicates = {}, opts = {}) => {
    const preds = (predicates && typeof predicates === 'object') ? Object.entries(predicates) : [];
    const targetCells = Array.isArray(opts.cells)
      ? opts.cells
      : (() => {
        const all = [];
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) all.push([r, c]);
        }
        return all;
      })();

    const checks = [];
    const sampleSz = Math.max(6, Math.round(Number(opts.sampleSize || cellSampleSize)));
    for (const [r, c] of targetCells) {
      const reg = cellRegion(r, c, sampleSz);
      for (const [tag, spec] of preds) {
        const minR = Number(spec.minRatio ?? spec.threshold ?? 0.12);
        checks.push({
          id: `c_${r}_${c}_${tag}`,
          kind: spec.kind || 'hsv_ratio',
          region: reg,
          threshold: minR,
          ...spec,
        });
      }
    }

    const scanRes = checks.length > 0
      ? await sdk.scan(checks, { mode: opts.mode || 'fast_screen', ephemeral: true })
      : { results: {} };

    const gridOut = Array.from({ length: rows }, (_, r) => (
      Array.from({ length: cols }, (_, c) => ({
        row: r,
        col: c,
        ...cellToScreen(r, c),
        tags: {},
        matchedTags: [],
      }))
    ));

    for (const [r, c] of targetCells) {
      const cell = gridOut[r][c];
      for (const [tag, spec] of preds) {
        const res = scanRes.results?.[`c_${r}_${c}_${tag}`] || {};
        const hasNumericRatio = res.ratio !== undefined && res.ratio !== null && Number.isFinite(Number(res.ratio));
        const ratio = hasNumericRatio ? Number(res.ratio) : 0;
        const minR = Number(spec.minRatio ?? spec.threshold ?? 0.12);
        const hit = hasNumericRatio ? (ratio >= minR) : Boolean(res.matched);
        cell.tags[tag] = { ratio, matched: hit, raw: res };
        if (hit) cell.matchedTags.push(tag);
      }
    }

    return {
      rows,
      cols,
      cells: gridOut,
      captureMs: Number(scanRes.capture_ms || 0),
    };
  };

  /**
   * Place an item from (fromX, fromY) to a target cell or multi-cell footprint with optional
   * rotation and before/after visual verification.
   */
  const placeItem = async (opts = {}) => {
    const fromX = Math.round(Number(opts.fromX ?? 0));
    const fromY = Math.round(Number(opts.fromY ?? 0));
    const target = Array.isArray(opts.cells) && opts.cells.length > 0
      ? footprintToScreen(opts.cells)
      : cellToScreen(Number(opts.row ?? 0), Number(opts.col ?? 0));
    const dxOff = Math.round(Number(opts.offsetX || 0));
    const dyOff = Math.round(Number(opts.offsetY || 0));
    const toX = target.x + dxOff;
    const toY = target.y + dyOff;
    const rotations = Math.max(0, Math.round(Number(opts.rotations || 0)));
    const rotateKey = String(opts.rotateKey || 'r');
    const dragDuration = Math.max(0.12, Number(opts.dragDuration ?? 0.32));
    const holdEndMs = Math.max(0, Math.round(Number(opts.holdEndMs ?? 90)));
    const verify = opts.verify !== false && typeof sdk.capture === 'function' && typeof sdk.regionDiff === 'function';
    const minDiff = Math.max(0.5, Number(opts.minDiff ?? 3.0));
    const retries = Math.max(0, Math.min(3, Math.round(Number(opts.retries ?? 1))));
    const verifyRegion = `${Math.max(0, toX - 36)},${Math.max(0, toY - 36)},72,72`;
    // Fail-Loud: drag mode cannot rotate mid-drag; silently dropping rotations would place the wrong footprint.
    if (rotations > 0 && opts.mode !== 'click_place' && !opts.rotateBeforeDrag) {
      throw new Error('createGridBoard.placeItem: 拖拽模式下 rotations>0 需要 rotateBeforeDrag:true（先点选再按旋转键）或 mode:"click_place"；否则旋转会被忽略。若目标应用不支持旋转，请在求解器中关闭旋转（allowRotate:false）');
    }
    const verifyCaptureFail = (attempt, ox, oy) => ({
      ok: false, verified: false, attempts: attempt + 1, x: toX + ox, y: toY + oy, reason: 'verify_capture_failed',
    });

    const tryOffsets = [[0, 0], [0, -10], [10, 0], [-10, 0]];
    let lastMeanDiff = 0;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const [ox, oy] = tryOffsets[attempt % tryOffsets.length];
      let beforeCap = null;
      if (verify) {
        beforeCap = await sdk.capture(true).catch(() => null);
      }

      if (opts.mode === 'click_place') {
        await sdk.click(fromX, fromY, { after: 0.16 });
        for (let r = 0; r < rotations; r += 1) {
          if (rotateKey === 'right_click') await sdk.click(toX + ox, toY + oy, { button: 'right', after: 0.12 });
          else await sdk.key(rotateKey, { after: 0.12 });
        }
        await sdk.click(toX + ox, toY + oy, { after: 0.22 });
      } else {
        if (rotations > 0 && opts.rotateBeforeDrag) {
          await sdk.click(fromX, fromY, { after: 0.12 });
          for (let r = 0; r < rotations; r += 1) {
            await sdk.key(rotateKey, { after: 0.12 });
          }
        }
        await sdk.drag(fromX, fromY, toX + ox, toY + oy, dragDuration, 'left', {
          linear: true,
          jitterPx: 0,
          holdEndMs,
        });
        await sdk.sleep(0.18);
      }

      if (!verify) {
        return { ok: true, verified: false, attempts: attempt + 1, x: toX + ox, y: toY + oy };
      }
      if (!beforeCap?.captureId) return verifyCaptureFail(attempt, ox, oy);
      const afterCap = await sdk.capture(true).catch(() => null);
      if (!afterCap?.captureId) return verifyCaptureFail(attempt, ox, oy);
      const diff = await sdk.regionDiff(beforeCap.captureId, afterCap.captureId, verifyRegion).catch(() => ({ meanDiff: 0 }));
      const meanDiff = Number(diff?.meanDiff || 0);
      if (meanDiff >= minDiff) {
        return { ok: true, verified: true, meanDiff, diff: meanDiff, attempts: attempt + 1, x: toX + ox, y: toY + oy };
      }
      lastMeanDiff = meanDiff;
    }

    return { ok: false, verified: true, attempts: retries + 1, x: toX, y: toY, meanDiff: lastMeanDiff, diff: lastMeanDiff, reason: 'no_visual_change' };
  };

  /**
   * GAP-85: Closed-loop direct grid cell selector for tile-unlock / deployment / puzzle selection modals.
   * Iterates candidate `[row, col]` coordinates, clicks each candidate, and runs `verifySelected` (e.g. checking
   * whether a modal Confirm button lit up or cell highlight changed), recording rejected cells so already-owned
   * or unselectable cells never cause silent selection failures.
   */
  const selectCell = async (opts = {}) => {
    if (opts.verifySelected !== undefined && typeof opts.verifySelected !== 'function') {
      throw new Error('createGridBoard.selectCell: verifySelected 必须是函数 (async ({ row, col, x, y, attempt }) => boolean)');
    }
    const verifyFn = opts.verifySelected || null;
    const afterClickSec = Math.max(0.05, Number(opts.afterClickSec ?? 0.28));
    const skipSet = new Set();
    if (opts.skipCells instanceof Set) {
      for (const k of opts.skipCells) skipSet.add(String(k));
    } else if (Array.isArray(opts.skipCells)) {
      for (const item of opts.skipCells) {
        if (Array.isArray(item)) skipSet.add(`${Number(item[0])},${Number(item[1])}`);
        else skipSet.add(String(item));
      }
    }

    const rawCandidates = Array.isArray(opts.candidates)
      ? opts.candidates
      : (() => {
        const all = [];
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) all.push([r, c]);
        }
        return all;
      })();

    const queue = [];
    for (const item of rawCandidates) {
      const r = Array.isArray(item) ? Number(item[0]) : Number(item?.row ?? item?.r);
      const c = Array.isArray(item) ? Number(item[1]) : Number(item?.col ?? item?.c);
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= rows || c < 0 || c >= cols) {
        throw new Error(`createGridBoard.selectCell: 候选格坐标越界或非法 (${JSON.stringify(item)})，有效范围 row=0..${rows - 1}, col=0..${cols - 1}`);
      }
      if (!skipSet.has(`${r},${c}`)) queue.push([r, c]);
    }

    const maxTries = Math.max(1, Math.round(Number(opts.maxTries ?? Math.max(1, queue.length))));
    const rejected = [];
    let attempts = 0;
    for (const [r, c] of queue) {
      if (attempts >= maxTries) break;
      attempts += 1;
      const pt = cellToScreen(r, c);
      await sdk.click(pt.x, pt.y, { after: afterClickSec });
      const accepted = verifyFn ? Boolean(await verifyFn({ row: r, col: c, x: pt.x, y: pt.y, attempt: attempts })) : true;
      if (accepted) {
        return { ok: true, row: r, col: c, x: pt.x, y: pt.y, attempts, rejected };
      }
      rejected.push([r, c]);
    }
    return { ok: false, row: -1, col: -1, x: 0, y: 0, attempts, rejected, reason: queue.length === 0 ? 'no_candidates' : 'none_accepted' };
  };

  return {
    rows,
    cols,
    cellToScreen,
    screenToCell,
    cellRegion,
    footprintToScreen,
    scanCells,
    placeItem,
    selectCell,
  };
}

module.exports = {
  createGridBoard,
  computeHomography,
  applyHomography,
};
