'use strict';

/**
 * GAP-88: Universal Selectable Card Shelf / N-Pick-K Modal Inspector (`meo.ui.inspectSelectableCards`).
 *
 * Unifies:
 *  - Dynamic HSV blob card discovery with X-axis deduplication + fallback slot layouts (2/3/4-card modals);
 *  - Clicking each card to inspect its tooltip/details;
 *  - Automatic toggle-off (`unselectAfterRead`) for multi-pick modals (e.g. 4-pick-2) so reading cards 1..N never fills or flips selection state;
 *  - Score-ranked selection of up to `pickCount` cards above `minAcceptScore`, or clean skip with optional 2-stage skip-confirmation dialog.
 */

function mergeCardSlotsByX(points, mergeGapPx = 115) {
  const sorted = (points || [])
    .map((p) => ({
      ...p,
      x: Math.round(Number(p.x ?? p.cx ?? p.centerX ?? 0)),
      y: Math.round(Number(p.y ?? p.cy ?? p.centerY ?? 0)),
    }))
    .sort((a, b) => a.x - b.x);
  const uniq = [];
  for (const p of sorted) {
    if (!uniq.some((u) => Math.abs(u.x - p.x) < mergeGapPx)) uniq.push(p);
  }
  return uniq;
}

async function inspectSelectableCards(sdk, opts = {}) {
  if (typeof opts.readCard !== 'function') {
    throw new Error('meo.ui.inspectSelectableCards 需要 readCard({ slot, index }) 详情读取回调');
  }
  if (typeof opts.evaluate !== 'function') {
    throw new Error('meo.ui.inspectSelectableCards 需要 evaluate(cardInfo, slot, index) 评分回调');
  }

  const pickCount = Math.max(1, Math.min(8, Math.round(Number(opts.pickCount ?? 1))));
  const minAcceptScore = Number(opts.minAcceptScore ?? 0);
  const mergeGapPx = Math.max(20, Number(opts.mergeGapPx ?? 115));
  const clickAfterSec = Math.max(0.05, Number(opts.clickAfterSec ?? 0.3));
  const unselectAfterRead = opts.unselectAfterRead !== undefined
    ? Boolean(opts.unselectAfterRead)
    : (pickCount > 1);

  let slots = Array.isArray(opts.slots) ? opts.slots.map((s) => ({ ...s })) : [];
  if (slots.length === 0 && opts.detectBlobs && typeof opts.detectBlobs === 'object') {
    const scanRes = await sdk.scan([
      { id: '__cards', kind: 'hsv_blobs', ...opts.detectBlobs },
    ], { mode: opts.mode || 'fast_screen', ephemeral: true }).catch(() => ({ results: {} }));
    slots = mergeCardSlotsByX(scanRes?.results?.__cards?.blobs || [], mergeGapPx);
  }
  if (slots.length === 0 && Array.isArray(opts.fallbackSlots)) {
    slots = opts.fallbackSlots.map((s) => ({ ...s }));
  }
  if (slots.length === 0) {
    return { ok: false, action: 'none', slots: [], evaluated: [], selected: [], reason: 'no_cards_found' };
  }

  const evaluated = [];
  for (let i = 0; i < slots.length; i += 1) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    const slot = slots[i];
    await sdk.click(slot.x, slot.y, { after: clickAfterSec });
    const cardInfo = await opts.readCard({ slot, index: i });
    const rawEval = await opts.evaluate(cardInfo, slot, i);
    const score = (rawEval && typeof rawEval === 'object') ? Number(rawEval.score ?? -Infinity) : Number(rawEval);
    evaluated.push({
      index: i,
      slot,
      cardInfo,
      evalResult: (rawEval && typeof rawEval === 'object') ? rawEval : { score },
      score: Number.isFinite(score) ? score : -Infinity,
    });
    if (unselectAfterRead) {
      await sdk.click(slot.x, slot.y, { after: Math.min(0.2, clickAfterSec) });
    }
  }

  const winners = evaluated
    .filter((item) => item.score >= minAcceptScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, pickCount);

  if (winners.length > 0) {
    for (const w of winners) {
      await sdk.click(w.slot.x, w.slot.y, { after: 0.25 });
    }
    if (typeof opts.ensureSelected === 'function') {
      const stillEmpty = await opts.ensureSelected({ winners });
      if (stillEmpty) {
        await sdk.click(winners[0].slot.x, winners[0].slot.y, { after: 0.25 });
      }
    }
    if (opts.confirmPoint && Number.isFinite(Number(opts.confirmPoint.x))) {
      await sdk.click(opts.confirmPoint.x, opts.confirmPoint.y, { after: Number(opts.confirmAfterSec ?? 0.7) });
    }
    return {
      ok: true,
      action: 'selected',
      slots,
      evaluated,
      selected: winners,
    };
  }

  if (opts.skipPoint && Number.isFinite(Number(opts.skipPoint.x))) {
    await sdk.click(opts.skipPoint.x, opts.skipPoint.y, { after: 0.45 });
    if (typeof opts.confirmSkip === 'function') {
      await opts.confirmSkip();
    } else if (opts.skipConfirmPoint && Number.isFinite(Number(opts.skipConfirmPoint.x))) {
      await sdk.click(opts.skipConfirmPoint.x, opts.skipConfirmPoint.y, { after: 0.55 });
    }
  }
  return {
    ok: true,
    action: 'skipped',
    slots,
    evaluated,
    selected: [],
  };
}

module.exports = {
  mergeCardSlotsByX,
  inspectSelectableCards,
};
