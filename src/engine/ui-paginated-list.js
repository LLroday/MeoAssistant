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

  const performAdvance = async (attemptIdx) => {
    if (typeof advance === 'function') {
      await advance(attemptIdx);
      return;
    }
    if (!advance || typeof advance !== 'object') return;
    const type = String(advance.type || 'drag').toLowerCase();
    if (type === 'click') {
      await sdk.click(Number(advance.x || 0), Number(advance.y || 0), { after: settleSec });
      return;
    }
    if (type === 'scroll') {
      await sdk.scroll(
        Number(advance.amount ?? -5),
        Boolean(advance.horizontal),
        advance.x ?? null,
        advance.y ?? null,
      );
      await sdk.sleep(settleSec);
      return;
    }
    // Default: exact linear drag with holdEndMs so UI carousels snap cleanly without inertia misfires
    const dur = Math.max(0.25, Number(advance.duration ?? 0.55) + attemptIdx * 0.15);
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
        holdEndMs: Math.max(80, Number(advance.holdEndMs ?? 120)),
      },
    );
    await sdk.sleep(settleSec);
  };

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

    // Verified page advance: check visual diff before/after if available
    let advancedOk = false;
    for (let attempt = 0; attempt <= retryAdvance; attempt += 1) {
      const beforeCap = (typeof sdk.capture === 'function' && typeof sdk.regionDiff === 'function')
        ? await sdk.capture(true).catch(() => null)
        : null;
      await performAdvance(attempt);
      if (!beforeCap?.captureId) {
        advancedOk = true;
        break;
      }
      const afterCap = await sdk.capture(true).catch(() => null);
      if (!afterCap?.captureId) {
        advancedOk = true;
        break;
      }
      const diff = await sdk.regionDiff(beforeCap.captureId, afterCap.captureId, verifyRegion).catch(() => ({ meanDiff: 99 }));
      if (Number(diff?.meanDiff ?? 99) >= minAdvanceDiff) {
        advancedOk = true;
        break;
      }
      sdk.log?.(`[PaginatedList] 第 ${page} 页翻页画面变化微弱(diff=${Number(diff?.meanDiff || 0).toFixed(2)})，重试翻页 #${attempt + 1}`, 'warn');
    }
    if (!advancedOk) {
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
};
