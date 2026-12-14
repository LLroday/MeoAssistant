'use strict';

/**
 * GAP-76: Universal Paginated List / Carousel Navigator (`meo.ui.scanPaginatedList`)
 *
 * Strictly domain-agnostic multi-page list/carousel scanner:
 * - Reads visible items per page via user-supplied `readPage(pageIndex)` callback
 * - Deduplicates overlapping items across pages via `item.key` / `item.id` / `item.name`
 * - Supports early exit via `stopWhen(item, allItems)` (e.g. stop on first pending target)
 * - Advances pages via drag / click / scroll with automatic frame-change & item-signature
 *   verification (retrying on missed drags and cleanly stopping at end-of-list)
 */

const { isStopError, sdkSleep } = require('./primitives');

/**
 * Execute one page-advance input gesture (custom callback, click, scroll, or exact linear drag).
 * Shared by `scanPaginatedList` and `sweepGridShop` so linear-drag holdEndMs / settle semantics
 * live in one place.
 */
async function performPageAdvance(sdk, advance, attemptIdx = 0, settleSec = 0.65) {
  const wait = Math.max(0.05, Number(settleSec ?? 0.65));
  if (typeof advance === 'function') {
    await advance(attemptIdx);
    return;
  }
  if (!advance || typeof advance !== 'object') return;
  const type = String(advance.type || 'drag').toLowerCase();
  if (type === 'click') {
    await sdk.click(Number(advance.x || 0), Number(advance.y || 0), { after: wait });
    return;
  }
  if (type === 'scroll') {
    await sdk.scroll(
      Number(advance.amount ?? -5),
      Boolean(advance.horizontal),
      advance.x ?? null,
      advance.y ?? null,
    );
    await sdkSleep(sdk, wait);
    return;
  }
  // Default: exact linear drag with holdEndMs so UI carousels/shelves snap cleanly without inertia misfires
  const boost = Number.isFinite(Number(advance.retryDurationBoost)) ? Number(advance.retryDurationBoost) : 0.15;
  const dur = Math.max(0.2, Number(advance.duration ?? 0.55) + attemptIdx * boost);
  await sdk.drag(
    Number(advance.x1 ?? 1300),
    Number(advance.y1 ?? 450),
    Number(advance.x2 ?? 280),
    Number(advance.y2 ?? 450),
    dur,
    'left',
    {
      linear: true,
      jitterPx: 0,
      holdEndMs: Math.max(60, Number(advance.holdEndMs ?? 120)),
      ...(advance.mode ? { mode: String(advance.mode) } : {}),
    },
  );
  await sdkSleep(sdk, wait);
}

/**
 * Advance a paginated UI and verify visual screen change via `sdk.regionDiff` (retrying swallowed drags).
 * Shared by `scanPaginatedList` and `sweepGridShop`.
 */
async function advancePageVerified(sdk, opts = {}) {
  const advance = opts.advance;
  if (!advance) return { advanced: false, attempts: 0, lastDiff: null };
  const settleSec = Math.max(0.05, Number(opts.settleSec ?? 0.65));
  const retryAdvance = Math.max(0, Math.min(3, Math.round(Number(opts.retryAdvance ?? 1))));
  const verifyRegion = String(opts.verifyRegion || '');
  const minAdvanceDiff = Math.max(0.2, Number(opts.minAdvanceDiff ?? 1.5));
  const onRetry = typeof opts.onRetry === 'function' ? opts.onRetry : null;
  const canDiff = typeof sdk?.capture === 'function' && typeof sdk?.regionDiff === 'function';

  let lastDiff = null;
  for (let attempt = 0; attempt <= retryAdvance; attempt += 1) {
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    const beforeCap = canDiff
      ? await sdk.capture(true).catch((e) => { if (isStopError(e)) throw e; return null; })
      : null;
    await performPageAdvance(sdk, advance, attempt, settleSec);
    if (!beforeCap?.captureId) {
      return { advanced: true, attempts: attempt + 1, lastDiff: null };
    }
    const afterCap = await sdk.capture(true).catch((e) => { if (isStopError(e)) throw e; return null; });
    if (!afterCap?.captureId) {
      return { advanced: true, attempts: attempt + 1, lastDiff: null };
    }
    const diff = await sdk.regionDiff(beforeCap.captureId, afterCap.captureId, verifyRegion)
      .catch((e) => { if (isStopError(e)) throw e; return { meanDiff: 99 }; });
    const meanDiff = Number(diff?.meanDiff ?? 99);
    lastDiff = Number.isFinite(meanDiff) ? meanDiff : 99;
    if (lastDiff >= minAdvanceDiff) {
      return { advanced: true, attempts: attempt + 1, lastDiff };
    }
    if (onRetry) onRetry({ attempt: attempt + 1, meanDiff: lastDiff });
  }
  return { advanced: false, attempts: retryAdvance + 1, lastDiff };
}

async function scanPaginatedList(sdk, opts = {}) {
  const readPage = opts?.readPage;
  if (typeof readPage !== 'function') {
    throw new Error('meo.ui.scanPaginatedList 需要 readPage(pageIndex) 回调函数');
  }

  const maxPages = Math.max(1, Math.min(50, Math.round(Number(opts.maxPages ?? 6))));
  const stopWhen = typeof opts.stopWhen === 'function' ? opts.stopWhen : null;
  const advance = opts.advance || null;
  const settleSec = Math.max(0.05, Number(opts.settleSec ?? 0.65));
  const retryAdvance = Math.max(0, Math.min(3, Math.round(Number(opts.retryAdvance ?? 1))));
  const verifyRegion = String(opts.verifyRegion || '');
  const minAdvanceDiff = Math.max(0.3, Number(opts.minAdvanceDiff ?? 1.5));

  const seenKeys = new Set();
  const allItems = [];
  const pages = [];
  let matchedItem = null;
  let endReason = 'max_pages';

  const itemKeyOf = (item, fallbackIdx) => {
    if (!item || typeof item !== 'object') return String(item ?? fallbackIdx);
    const k = item.key ?? item.id ?? item.name ?? item.text;
    return k !== undefined && k !== null && String(k).trim() ? String(k).trim() : `slot_${fallbackIdx}`;
  };

  const pageSignatureOf = (items) => (
    (Array.isArray(items) ? items : []).map((it, idx) => itemKeyOf(it, idx)).join('|')
  );

  let prevSig = '';
  let noNewStreak = 0;

  for (let page = 1; page <= maxPages; page += 1) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    const rawItems = await readPage(page);
    const items = Array.isArray(rawItems) ? rawItems : [];
    const sig = pageSignatureOf(items);
    let addedOnPage = 0;

    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const key = itemKeyOf(it, `${page}_${i}`);
      const enriched = (it && typeof it === 'object')
        ? { ...it, key, page, slotIndex: i }
        : { value: it, key, page, slotIndex: i };
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        allItems.push(enriched);
        addedOnPage += 1;
      }
      if (stopWhen && stopWhen(enriched, allItems)) {
        matchedItem = enriched;
        endReason = 'matched';
        break;
      }
    }

    pages.push({ page, count: items.length, added: addedOnPage, signature: sig });
    if (matchedItem) break;

    if (page > 1 && addedOnPage === 0 && sig === prevSig) {
      noNewStreak += 1;
      if (noNewStreak >= 1) {
        endReason = 'end_of_list';
        break;
      }
    } else {
      noNewStreak = 0;
    }
    prevSig = sig;

    if (page >= maxPages || !advance) {
      endReason = page >= maxPages ? 'max_pages' : 'single_page';
      break;
    }

    const advRes = await advancePageVerified(sdk, {
      advance,
      settleSec,
      retryAdvance,
      verifyRegion,
      minAdvanceDiff,
      onRetry: ({ attempt, meanDiff }) => {
        sdk.log?.(`[PaginatedList] 第 ${page} 页翻页画面变化微弱(diff=${Number(meanDiff || 0).toFixed(2)})，重试翻页 #${attempt}`, 'warn');
      },
    });
    if (!advRes.advanced) {
      endReason = 'advance_stalled';
      break;
    }
  }

  return {
    ok: true,
    found: Boolean(matchedItem),
    matched: matchedItem,
    reason: endReason,
    pagesScanned: pages.length,
    pages,
    items: allItems,
  };
}

module.exports = {
  scanPaginatedList,
  performPageAdvance,
  advancePageVerified,
};
