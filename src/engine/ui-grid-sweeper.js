'use strict';

/**
 * GAP-96: Universal Scrolling Grid Shop / Shelf Sweeper (`meo.ui.sweepGridShop`)
 *
 * Strictly domain-agnostic sweep of a **scrolling grid of item cells** (shop shelves, card racks,
 * material exchangers, warehouse grids, desktop file tiles ...):
 *
 *  - Geometry (Perception layer input): either a regular `{ cols, rows, originX, originY, cellW,
 *    cellH, gapX, gapY }` lattice OR an explicit `{ cells: [{ x, y, w, h }] }` list (irregular grids).
 *  - Cell classification (Perception): delegated to caller `inspectCell(cellCtx)` which returns
 *    `{ status: 'available'|'sold_out'|'locked'|'empty'|'skip', key?, label?, price?, meta? }`.
 *  - Purchase (Actuator): delegated to a `purchaseCell(cellCtx, info)` callback OR a declarative
 *    recipe `{ clickOffset?, maxButton?, confirmButton?, dismissPoint?, afterClickSec? }`.
 *  - Policy: `batchToggle`, `budgetLimit`, `maxPurchases`, `filter(item)`, `skipStatuses`,
 *    `dryRun`, plus optional post-purchase re-inspection verification (`verifyAfterPurchase`).
 *  - Paging: `advance` (drag / scroll / click / custom fn) guarded by BOTH a before/after frame
 *    `regionDiff` check (defeats swallowed drags) and a page element-signature stability check
 *    (identifies the true bottom of the list), with cross-page de-duplication by `key`/`label`.
 *
 * Fail-Loud: missing `inspectCell`, malformed `grid` geometry, unknown `status` values and
 * unverifiable budgets all throw explicit errors instead of silently skipping work.
 */

const { StopRun } = require('./primitives');

function isStopError(err) {
  return Boolean(err && (err instanceof StopRun || err.name === 'StopRun'));
}

const DEFAULT_SKIP_STATUSES = ['sold_out', 'locked', 'empty', 'skip'];
const VALID_STATUSES = new Set(['available', 'sold_out', 'locked', 'empty', 'skip']);

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function makeCell(index, row, col, x, y, w, h) {
  const cw = Math.round(w);
  const ch = Math.round(h);
  if (!(cw > 0) || !(ch > 0)) {
    throw new Error(`meo.ui.sweepGridShop 第 ${index} 个网格单元尺寸非法 (w=${w}, h=${h})，cellW/cellH 必须为正数`);
  }
  const left = Math.round(x);
  const top = Math.round(y);
  return {
    index,
    row,
    col,
    x: left,
    y: top,
    w: cw,
    h: ch,
    centerX: Math.round(left + cw / 2),
    centerY: Math.round(top + ch / 2),
    rect: { x: left, y: top, w: cw, h: ch },
    region: `${left},${top},${cw},${ch}`,
  };
}

/**
 * Resolve `grid` into a flat ordered list of screen cells.
 * `originX`/`originY` are the TOP-LEFT corner of cell (0,0) — consistent with
 * `meo.vision.detectSlotOccupancy({ originX, originY, ... })`.
 */
function buildGridCells(grid) {
  if (!grid || typeof grid !== 'object' || Array.isArray(grid)) {
    throw new Error('meo.ui.sweepGridShop 需要 grid 对象：{ cols, rows, originX, originY, cellW, cellH, gapX?, gapY? } 或 { cells: [{ x, y, w, h }] }');
  }

  if (Array.isArray(grid.cells)) {
    if (grid.cells.length === 0) {
      throw new Error('meo.ui.sweepGridShop 的 grid.cells 不能为空数组（如需规则网格请改用 cols/rows/originX/originY/cellW/cellH）');
    }
    const colsHint = Math.round(finiteOr(grid.cols, 0));
    return grid.cells.map((item, index) => {
      let x; let y; let w; let h; let row; let col;
      if (Array.isArray(item)) {
        [x, y, w, h] = item.map((v) => Number(v));
      } else if (item && typeof item === 'object') {
        w = finiteOr(item.w ?? item.width ?? item.cellW, NaN);
        h = finiteOr(item.h ?? item.height ?? item.cellH, NaN);
        if (item.centerX !== undefined || item.cx !== undefined) {
          x = finiteOr(item.centerX ?? item.cx, 0) - w / 2;
          y = finiteOr(item.centerY ?? item.cy, 0) - h / 2;
        } else {
          x = finiteOr(item.x ?? item.left ?? item.originX, NaN);
          y = finiteOr(item.y ?? item.top ?? item.originY, NaN);
        }
        if (item.row !== undefined) row = Math.round(finiteOr(item.row, NaN));
        if (item.col !== undefined) col = Math.round(finiteOr(item.col, NaN));
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
        throw new Error(`meo.ui.sweepGridShop 的 grid.cells[${index}] 缺少有效几何字段（需要 { x, y, w, h } 或 { centerX, centerY, w, h }）`);
      }
      const cols = colsHint > 0 ? colsHint : grid.cells.length;
      if (!Number.isFinite(row)) row = Math.floor(index / cols);
      if (!Number.isFinite(col)) col = index % cols;
      return makeCell(index, row, col, x, y, w, h);
    });
  }

  const cols = Math.round(finiteOr(grid.cols, NaN));
  if (!Number.isFinite(cols) || cols < 1) {
    throw new Error(`meo.ui.sweepGridShop 的 grid.cols 非法（收到 ${JSON.stringify(grid.cols)}），必须为正整数`);
  }
  const rows = Math.round(finiteOr(grid.rows, NaN));
  if (!Number.isFinite(rows) || rows < 1) {
    throw new Error(`meo.ui.sweepGridShop 的 grid.rows 非法（收到 ${JSON.stringify(grid.rows)}），必须为正整数`);
  }
  const cellW = finiteOr(grid.cellW ?? grid.w, NaN);
  const cellH = finiteOr(grid.cellH ?? grid.h, NaN);
  if (!Number.isFinite(cellW) || cellW <= 0) {
    throw new Error(`meo.ui.sweepGridShop 的 grid.cellW 非法（收到 ${JSON.stringify(grid.cellW)}），必须为正数像素宽度`);
  }
  if (!Number.isFinite(cellH) || cellH <= 0) {
    throw new Error(`meo.ui.sweepGridShop 的 grid.cellH 非法（收到 ${JSON.stringify(grid.cellH)}），必须为正数像素高度`);
  }
  const originX = finiteOr(grid.originX ?? grid.x, NaN);
  const originY = finiteOr(grid.originY ?? grid.y, NaN);
  if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
    throw new Error('meo.ui.sweepGridShop 的 grid.originX / grid.originY 非法，必须给出第一个网格单元左上角的像素坐标');
  }

  let gapX;
  let gapY;
  if (grid.stepX !== undefined || grid.stepY !== undefined) {
    gapX = finiteOr(grid.stepX, cellW) - cellW;
    gapY = finiteOr(grid.stepY, cellH) - cellH;
  } else {
    gapX = finiteOr(grid.gapX, 0);
    gapY = finiteOr(grid.gapY, 0);
  }
  const pitchX = cellW + gapX;
  const pitchY = cellH + gapY;

  const cells = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      cells.push(makeCell(cells.length, r, c, originX + c * pitchX, originY + r * pitchY, cellW, cellH));
    }
  }
  return cells;
}

function pointOrNull(v) {
  if (!v) return null;
  let x; let y;
  if (Array.isArray(v)) { x = Number(v[0]); y = Number(v[1]); } else if (typeof v === 'object') { x = Number(v.x); y = Number(v.y); }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

function normalizeCellInfo(raw, cell) {
  if (raw === null || raw === undefined) {
    return { status: 'empty', key: '', label: '', price: NaN, meta: null };
  }
  if (typeof raw !== 'object') {
    throw new Error(`meo.ui.sweepGridShop: inspectCell 必须返回对象 { status, key?, label?, price?, meta? }，但在 ${cell.region} 收到 ${JSON.stringify(raw)}`);
  }
  const status = String(raw.status ?? 'available').trim().toLowerCase() || 'available';
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`meo.ui.sweepGridShop: inspectCell 在 ${cell.region} 返回了未知 status「${raw.status}」（合法值：available / sold_out / locked / empty / skip）`);
  }
  const key = raw.key !== undefined && raw.key !== null ? String(raw.key).trim() : '';
  const label = raw.label !== undefined && raw.label !== null ? String(raw.label).trim() : '';
  return {
    status,
    key,
    label,
    price: raw.price === undefined || raw.price === null || raw.price === '' ? NaN : Number(raw.price),
    meta: raw.meta ?? null,
  };
}

async function sweepGridShop(sdk, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {};
  if (typeof options.inspectCell !== 'function') {
    throw new Error('meo.ui.sweepGridShop 需要 inspectCell(cellCtx) 回调，返回 { status: "available"|"sold_out"|"locked"|"empty"|"skip", key?, label?, price?, meta? }');
  }
  const cells = buildGridCells(options.grid);

  const dryRun = Boolean(options.dryRun ?? sdk?.dryRun ?? false);
  const purchaseOpt = options.purchaseCell;
  const purchaseFn = typeof purchaseOpt === 'function' ? purchaseOpt : null;
  const purchaseRecipe = (purchaseOpt && typeof purchaseOpt === 'object') ? purchaseOpt : null;
  if (purchaseOpt !== undefined && purchaseOpt !== null && !purchaseFn && !purchaseRecipe) {
    throw new Error('meo.ui.sweepGridShop 的 purchaseCell 类型非法：必须是函数或声明式配置对象');
  }
  if (!dryRun && !purchaseFn && !purchaseRecipe) {
    throw new Error('meo.ui.sweepGridShop 在非 dryRun 模式下需要 purchaseCell：可以是函数 (cellCtx, info) => ({ ok?, spend?, reason? }) 或声明式 { clickOffset?, maxButton?, confirmButton?, dismissPoint?, afterClickSec? }');
  }

  const maxPages = Math.max(1, Math.min(50, Math.round(finiteOr(options.maxPages, 1))));
  const maxPurchasesRaw = Math.round(finiteOr(options.maxPurchases, 0));
  const maxPurchases = maxPurchasesRaw > 0 ? maxPurchasesRaw : Infinity;
  const budgetLimit = Math.max(0, finiteOr(options.budgetLimit, 0));
  const filterFn = typeof options.filter === 'function' ? options.filter : null;
  const verifyAfterPurchase = options.verifyAfterPurchase;
  const verifyFn = typeof verifyAfterPurchase === 'function' ? verifyAfterPurchase : null;
  const verifyEnabled = verifyFn !== null || Boolean(verifyAfterPurchase);
  const purchaseRetries = Math.max(0, Math.min(3, Math.round(finiteOr(options.purchaseRetries, 0))));
  const settleSec = Math.max(0.05, finiteOr(options.settleSec, 0.55));
  const retryAdvance = Math.max(0, Math.min(3, Math.round(finiteOr(options.retryAdvance, 1))));
  const minAdvanceDiff = Math.max(0.2, finiteOr(options.minAdvanceDiff, 1.5));
  const pageDiffRegion = String(options.pageDiffRegion || options.verifyRegion || '');
  const maxStallPages = Math.max(1, Math.min(6, Math.round(finiteOr(options.maxStallPages, 2))));
  const afterClickSec = Math.max(0.05, finiteOr(options.afterClickSec, 0.42));

  let skipStatuses = DEFAULT_SKIP_STATUSES;
  if (Array.isArray(options.skipStatuses)) skipStatuses = options.skipStatuses.map((s) => String(s).toLowerCase());
  else if (typeof options.skipStatuses === 'string' && options.skipStatuses.trim()) skipStatuses = [options.skipStatuses.trim().toLowerCase()];
  const skipSet = new Set(skipStatuses);

  const log = (msg, level = 'info') => {
    if (typeof sdk?.log === 'function') sdk.log(`[GridSweeper] ${msg}`, level);
  };
  const checkStop = () => { if (typeof sdk?.checkStop === 'function') sdk.checkStop(); };
  const sleep = async (sec) => {
    if (typeof sdk?.sleep === 'function') await sdk.sleep(sec);
  };

  // ── Optional batch-mode toggle guard (Fail-Loud when it cannot be turned on) ──
  let batchEnabled = null;
  if (options.batchToggle && typeof options.batchToggle === 'object') {
    const bt = options.batchToggle;
    const isOn = typeof bt.isOn === 'function' ? bt.isOn : null;
    const enable = typeof bt.enable === 'function' ? bt.enable : null;
    const required = bt.required !== false;
    if (isOn) {
      let on = Boolean(await isOn());
      if (!on && enable) {
        log('批量模式未开启，正在尝试开启…', 'info');
        await enable();
        await sleep(Math.max(0.1, finiteOr(bt.afterSec, 0.5)));
        on = Boolean(await isOn());
      }
      batchEnabled = on;
      if (!on) {
        const msg = 'batchToggle 校验失败：批量模式仍为关闭状态';
        if (required) throw new Error(`meo.ui.sweepGridShop ${msg}（可传 batchToggle.required:false 仅告警继续）`);
        log(msg, 'warn');
      } else {
        log('批量模式已确认开启', 'info');
      }
    }
  }

  const performAdvance = async (attemptIdx) => {
    const adv = options.advance;
    if (typeof adv === 'function') { await adv(attemptIdx); return; }
    if (!adv || typeof adv !== 'object') return;
    const type = String(adv.type || 'drag').toLowerCase();
    if (type === 'click') {
      await sdk.click(finiteOr(adv.x, 0), finiteOr(adv.y, 0), { after: settleSec });
      return;
    }
    if (type === 'scroll') {
      await sdk.scroll(
        finiteOr(adv.amount, -5),
        Boolean(adv.horizontal),
        adv.x ?? null,
        adv.y ?? null,
      );
      await sleep(settleSec);
      return;
    }
    const dur = Math.max(0.2, finiteOr(adv.duration, 0.5) + attemptIdx * 0.12);
    await sdk.drag(
      finiteOr(adv.x1, 1300), finiteOr(adv.y1, 450),
      finiteOr(adv.x2, 300), finiteOr(adv.y2, 450),
      dur, 'left',
      {
        linear: true,
        jitterPx: 0,
        holdEndMs: Math.max(60, finiteOr(adv.holdEndMs, 140)),
        ...(adv.mode ? { mode: String(adv.mode) } : {}),
      },
    );
    await sleep(settleSec);
  };

  const runPurchase = async (cell, info) => {
    if (purchaseFn) {
      const res = await purchaseFn({ ...cell, page: pageNo }, info);
      if (res === false) return { ok: false, reason: 'purchase_callback_false' };
      if (res && typeof res === 'object' && res.ok === false) {
        return { ok: false, reason: String(res.reason || 'purchase_callback_failed') };
      }
      const spend = Number(res?.spend ?? res?.cost ?? Number.NaN);
      return { ok: true, spend: Number.isFinite(spend) ? spend : Number.NaN };
    }
    const offset = pointOrNull(purchaseRecipe.clickOffset) || { x: 0, y: 0 };
    const after = Math.max(0.05, finiteOr(purchaseRecipe.afterClickSec, afterClickSec));
    await sdk.click(cell.centerX + offset.x, cell.centerY + offset.y, { after });
    const maxBtn = pointOrNull(purchaseRecipe.maxButton);
    if (maxBtn) await sdk.click(maxBtn.x, maxBtn.y, { after });
    const confirmBtn = pointOrNull(purchaseRecipe.confirmButton);
    if (confirmBtn) await sdk.click(confirmBtn.x, confirmBtn.y, { after: Math.max(after, finiteOr(purchaseRecipe.confirmAfterSec, 0.6)) });
    const dismiss = pointOrNull(purchaseRecipe.dismissPoint);
    if (dismiss) await sdk.click(dismiss.x, dismiss.y, { after: Math.max(after, finiteOr(purchaseRecipe.dismissAfterSec, 0.5)) });
    return { ok: true, spend: Number.NaN };
  };

  const items = [];
  const pages = [];
  const seen = new Map();
  let pageNo = 0;
  let pagesScanned = 0;
  let inspected = 0;
  let purchased = 0;
  let skipped = 0;
  let failed = 0;
  let unverified = 0;
  let duplicates = 0;
  let totalSpent = 0;
  let remainingBudget = budgetLimit > 0 ? budgetLimit : Infinity;
  let endReason = 'completed';
  let prevSignature = '';
  let stallPages = 0;
  const startedAt = Date.now();

  for (let page = 1; page <= maxPages; page += 1) {
    checkStop();
    pageNo = page;
    pagesScanned += 1;
    const pageKeys = [];
    const signatureCells = [];
    let addedKeys = 0;
    let hardStop = '';

    for (const cell of cells) {
      checkStop();
      const cellCtx = { ...cell, page };
      const raw = await options.inspectCell(cellCtx);
      inspected += 1;
      const info = normalizeCellInfo(raw, cell);

      const identity = info.key || info.label;
      const identityFrom = info.key ? 'key' : (info.label ? 'label' : 'position');
      const dedupeKey = identity || `__pos_${page}_${cell.row}_${cell.col}`;
      // Page signature uses a page-independent identity so a fully-scrolled page reproduces the
      // previous signature exactly (bottom-of-list detection).
      signatureCells.push(identity || `#${cell.row}_${cell.col}`);
      if (seen.has(dedupeKey)) {
        duplicates += 1;
        skipped += 1;
        const prev = seen.get(dedupeKey);
        if (prev && Array.isArray(prev.seenOnPages) && !prev.seenOnPages.includes(page)) prev.seenOnPages.push(page);
        continue;
      }
      pageKeys.push(dedupeKey);
      // Only identity-bearing cells count as "new content": keyless cells (empty / locked slot
      // placeholders) are recorded for diagnostics but must never keep the sweeper scrolling forever.
      if (identityFrom !== 'position') addedKeys += 1;

      const item = {
        key: dedupeKey,
        identityFrom,
        label: info.label,
        status: info.status,
        price: Number.isFinite(info.price) ? info.price : null,
        meta: info.meta,
        page,
        row: cell.row,
        col: cell.col,
        index: cell.index,
        centerX: cell.centerX,
        centerY: cell.centerY,
        region: cell.region,
        action: 'skipped',
        reason: '',
        verified: null,
        spend: 0,
        seenOnPages: [page],
      };
      seen.set(dedupeKey, item);
      items.push(item);

      if (skipSet.has(info.status)) {
        item.action = 'skipped';
        item.reason = `status:${info.status}`;
        skipped += 1;
        continue;
      }
      if (filterFn) {
        let keep = false;
        try {
          keep = Boolean(await filterFn(item, cellCtx));
        } catch (e) {
          if (isStopError(e)) throw e;
          item.action = 'filtered';
          item.reason = `filter_error:${e?.message || e}`;
          skipped += 1;
          log(`filter 回调对 ${item.key} 抛出异常：${e?.message || e}`, 'warn');
          continue;
        }
        if (!keep) {
          item.action = 'filtered';
          item.reason = 'filter_rejected';
          skipped += 1;
          continue;
        }
      }
      if (budgetLimit > 0) {
        if (!Number.isFinite(info.price)) {
          item.action = 'over_budget';
          item.reason = 'price_unknown';
          skipped += 1;
          log(`已设置 budgetLimit=${budgetLimit}，但 ${item.key} 未返回有效 price，无法核验预算，已跳过`, 'warn');
          continue;
        }
        if (info.price > remainingBudget) {
          item.action = 'over_budget';
          item.reason = 'over_budget';
          skipped += 1;
          continue;
        }
      }
      if (purchased >= maxPurchases) {
        item.action = 'skipped';
        item.reason = 'max_purchases';
        skipped += 1;
        hardStop = 'max_purchases';
        break;
      }
      if (dryRun) {
        item.action = 'skipped';
        item.reason = 'dry_run';
        skipped += 1;
        continue;
      }

      // ── Purchase with optional retries + closed-loop re-inspection verification ──
      let attempt = 0;
      let ok = false;
      let spend = Number.NaN;
      let failReason = '';
      while (attempt <= purchaseRetries) {
        attempt += 1;
        checkStop();
        const res = await runPurchase(cell, item).catch((e) => {
          if (isStopError(e)) throw e;
          return { ok: false, reason: `exception:${e?.message || e}` };
        });
        ok = Boolean(res?.ok);
        if (ok) {
          spend = Number(res?.spend);
          if (verifyEnabled) {
            const afterRaw = await options.inspectCell({ ...cell, page, verify: true });
            const afterInfo = normalizeCellInfo(afterRaw, cell);
            let verified;
            if (verifyFn) {
              verified = Boolean(await verifyFn(item, { ...afterInfo, status: afterInfo.status, key: afterInfo.key || item.key, label: afterInfo.label }, cellCtx));
            } else {
              verified = afterInfo.status !== 'available';
            }
            if (!verified) {
              ok = false;
              failReason = `verify_unchanged(status=${afterInfo.status})`;
              log(`${item.key||item.label} 购买后复检状态未变化(status=${afterInfo.status})，第 ${attempt} 次尝试判为未生效`, 'warn');
              continue;
            }
          }
          break;
        }
        failReason = String(res?.reason || 'purchase_failed');
        log(`${item.key||item.label} 购买失败(${failReason})，第 ${attempt} 次尝试`, 'warn');
      }

      if (ok) {
        const realSpend = Number.isFinite(spend) ? spend : (Number.isFinite(info.price) ? info.price : 0);
        item.action = 'purchased';
        item.reason = '';
        item.verified = verifyEnabled ? true : null;
        item.spend = realSpend;
        totalSpent += realSpend;
        if (budgetLimit > 0) remainingBudget -= realSpend;
        purchased += 1;
        log(`✅ 已扫空 ${item.key || item.label || item.region}（花费 ${realSpend}，累计 ${totalSpent}）`, 'success');
        if (purchased >= maxPurchases) { hardStop = 'max_purchases'; break; }
      } else {
        item.action = 'purchase_failed';
        item.reason = failReason || 'purchase_failed';
        item.verified = verifyEnabled ? false : null;
        failed += 1;
        if (verifyEnabled) unverified += 1;
      }
    }

    const signature = signatureCells.join('|');
    const signatureStable = page > 1 && signature === prevSignature;
    pages.push({
      page,
      cells: cells.length,
      inspectedCells: pageKeys.length,
      newKeys: addedKeys,
      signature,
      signatureStable,
    });
    prevSignature = signature;

    if (hardStop) {
      endReason = hardStop;
      break;
    }

    // ── Bottom detection: visual frame-diff (above) + element-signature stability (here) ──
    if (page > 1 && addedKeys === 0) {
      if (signatureStable) {
        // 翻页后整页元素签名完全一致 → 已触底（或列表循环回卷），立即停止
        endReason = 'bottom_of_list';
        break;
      }
      stallPages += 1;
      if (stallPages >= maxStallPages) {
        endReason = 'bottom_of_list';
        break;
      }
    } else {
      stallPages = 0;
    }
    if (page >= maxPages) {
      endReason = 'max_pages';
      break;
    }
    if (!options.advance) {
      endReason = pagesScanned >= 1 ? 'completed' : endReason;
      break;
    }

    // Verified page advance (defeats swallowed drags / scroll inertia)
    let advanced = false;
    for (let attempt = 0; attempt <= retryAdvance; attempt += 1) {
      const beforeCap = (typeof sdk?.capture === 'function') ? await sdk.capture(true).catch(() => null) : null;
      await performAdvance(attempt);
      if (!beforeCap?.captureId || typeof sdk?.regionDiff !== 'function') {
        advanced = true;
        break;
      }
      const afterCap = await sdk.capture(true).catch(() => null);
      if (!afterCap?.captureId) {
        advanced = true;
        break;
      }
      const diff = await sdk.regionDiff(beforeCap.captureId, afterCap.captureId, pageDiffRegion)
        .catch(() => ({ meanDiff: 99 }));
      if (finiteOr(diff?.meanDiff, 99) >= minAdvanceDiff) {
        advanced = true;
        break;
      }
      log(`第 ${page} 页翻页画面变化微弱(diff=${finiteOr(diff?.meanDiff, 0).toFixed(2)})，重试翻页 #${attempt + 1}`, 'warn');
    }
    if (!advanced) {
      endReason = 'advance_stalled';
      break;
    }
  }

  if (pageNo === 0) endReason = 'no_pages';

  return {
    ok: failed === 0,
    dryRun,
    pagesScanned,
    inspected,
    purchased,
    skipped,
    failed,
    unverified,
    duplicates,
    totalSpent,
    budgetLimit,
    remainingBudget: budgetLimit > 0 ? remainingBudget : null,
    batchEnabled,
    items,
    pages,
    endReason,
    elapsedMs: Date.now() - startedAt,
  };
}

module.exports = {
  sweepGridShop,
  buildGridCells,
  DEFAULT_SKIP_STATUSES,
  VALID_STATUSES,
};
