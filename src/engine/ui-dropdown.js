'use strict';

const { isStopError, sdkSleep } = require('./primitives');

/**
 * GAP-110: Universal Dropdown Selection Primitive (`meo.ui.selectDropdown`).
 *
 * Strictly domain-agnostic UI control primitive for games & desktop applications:
 *  1. Optional pre-check (`verifyRegion` + `verifyPattern` or `verifyFn`): if the dropdown is
 *     already showing the desired option, returns immediately with 0 clicks (`alreadySelected: true`).
 *  2. Opens dropdown via `trigger` (`{ x, y }` click or custom async callback).
 *  3. Reads expanded menu items inside `menuRegion` with automatic low-contrast gray-text recovery:
 *     - Pass 1: standard fast OCR (`scale: ocrScale`)
 *     - Pass 2 (when `accurateFallback !== false` and Pass 1 missed): retries on the SAME cached
 *       frame with `preprocess: 'invert_contrast'` / `ocrProfile: 'accurate'` so dim unselected rows
 *       (e.g. light-gray text on dark dropdown panels) are read reliably.
 *  4. Resolves the target row via 3-tier strategy:
 *     - Tier 1: exact `targetText` (string/RegExp) match
 *     - Tier 2: `targetIndex` (0-based) over vertically sorted rows matching `itemPattern` (immune to
 *       single-digit dim-font misreads like "3" -> "5" when all N rows are present!)
 *     - Tier 3: optional deterministic `optionPositions[targetIndex]` geometric fallback
 *  5. Clicks target row and MANDATORILY verifies the header/linked state updated (`verifyPattern` /
 *     `verifyFn`), retrying up to `retries` times before returning `{ ok: false }` (or throwing when
 *     `throwOnFail: true`).
 */

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function compileMatcher(pat, name = 'pattern') {
  if (pat === undefined || pat === null || pat === '') return null;
  if (pat instanceof RegExp) return pat;
  if (typeof pat === 'object' && typeof pat.source === 'string' && typeof pat.test === 'function') {
    return new RegExp(pat.source, pat.flags || '');
  }
  if (typeof pat === 'string') {
    const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
  throw new Error(`meo.ui.selectDropdown 的 ${name} 必须是字符串或 RegExp`);
}

function normalizeText(s) {
  return String(s || '').replace(/\s+/g, '');
}

function matchesPattern(text, re) {
  if (!re) return false;
  const raw = String(text || '');
  return re.test(raw) || re.test(normalizeText(raw));
}

async function selectDropdown(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const trigger = o.trigger;
  const hasPointTrigger = Boolean(trigger && typeof trigger === 'object' && Number.isFinite(Number(trigger.x)) && Number.isFinite(Number(trigger.y)));
  const hasFnTrigger = typeof trigger === 'function';
  if (!hasPointTrigger && !hasFnTrigger) {
    throw new Error('meo.ui.selectDropdown 需要有效的 trigger（{ x, y } 坐标对象或 async (ctx) => void 回调）');
  }

  const targetTextRe = compileMatcher(o.targetText, 'targetText');
  const hasIndex = o.targetIndex !== undefined && o.targetIndex !== null && Number.isFinite(Number(o.targetIndex));
  const targetIndex = hasIndex ? Math.max(0, Math.round(Number(o.targetIndex))) : -1;
  if (!targetTextRe && targetIndex < 0) {
    throw new Error('meo.ui.selectDropdown 必须提供 targetText 或 targetIndex 至少一项');
  }

  const menuRegion = String(o.menuRegion || '').trim();
  const optionPositions = Array.isArray(o.optionPositions) ? o.optionPositions : [];
  if (!menuRegion && !(targetIndex >= 0 && optionPositions[targetIndex])) {
    throw new Error('meo.ui.selectDropdown 必须提供 menuRegion（或与 targetIndex 对应的 optionPositions）');
  }

  const itemPatternRe = compileMatcher(o.itemPattern, 'itemPattern');
  const verifyRegion = String(o.verifyRegion || '').trim();
  const verifyPatternRe = compileMatcher(o.verifyPattern, 'verifyPattern');
  const verifyFn = typeof o.verifyFn === 'function' ? o.verifyFn : null;
  const openWaitSec = Math.max(0.05, Math.min(5, finiteOr(o.openWaitSec, 0.4)));
  const settleSec = Math.max(0.05, Math.min(5, finiteOr(o.settleSec, 0.4)));
  const retries = Math.max(0, Math.min(5, Math.round(finiteOr(o.retries, 2))));
  const ocrScale = Math.max(1, Math.min(4, finiteOr(o.ocrScale, 2)));
  const accurateFallback = o.accurateFallback !== false;
  const minItemsForIndex = Math.max(1, Math.round(finiteOr(o.minItemsForIndex, targetIndex + 1)));
  const dryRun = Boolean(o.dryRun);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      changed: false,
      alreadySelected: false,
      selectedText: o.targetText ? String(o.targetText) : '',
      selectedVia: 'dry_run',
      attempts: 0,
      reason: 'dry_run',
    };
  }

  const runVerify = async () => {
    if (verifyFn) {
      const res = await verifyFn({ sdk, verifyRegion });
      if (res) return true;
    }
    if (verifyRegion && verifyPatternRe) {
      const rows = await sdk.ocr(verifyRegion, { scale: ocrScale, fresh: true }).catch(() => []);
      const joined = (Array.isArray(rows) ? rows : []).map((l) => String(l?.text || '')).join(' ');
      if (matchesPattern(joined, verifyPatternRe)) return true;
    }
    return false;
  };

  const hasVerifier = Boolean(verifyFn || (verifyRegion && verifyPatternRe));
  if (hasVerifier && o.skipIfMatched !== false) {
    if (await runVerify()) {
      return {
        ok: true,
        changed: false,
        alreadySelected: true,
        selectedText: o.targetText ? String(o.targetText) : '',
        selectedVia: 'already_selected',
        attempts: 0,
        reason: 'already_selected',
      };
    }
  }

  const openMenu = async (attempt) => {
    if (hasFnTrigger) {
      await trigger({ sdk, attempt });
    } else {
      await sdk.click(Number(trigger.x), Number(trigger.y), { button: trigger.button || 'left' });
    }
  };

  const scanMenuLines = async () => {
    if (!menuRegion) return [];
    const filterAndSort = (raw) => (Array.isArray(raw) ? raw : [])
      .filter((l) => l && String(l.text || '').trim().length > 0)
      .filter((l) => !itemPatternRe || matchesPattern(l.text, itemPatternRe))
      .sort((a, b) => Number(a.y || 0) - Number(b.y || 0));

    const firstRaw = await sdk.ocr(menuRegion, { scale: ocrScale, fresh: true }).catch(() => []);
    const first = filterAndSort(firstRaw);
    const firstExact = targetTextRe ? first.find((l) => matchesPattern(l.text, targetTextRe)) : null;
    if (firstExact || (!targetTextRe && first.length >= minItemsForIndex)) {
      return first;
    }
    if (!accurateFallback) return first;

    // Low-contrast dim gray unselected rows fallback on the SAME cached capture (zero extra screenshot)
    const retryOptsList = [
      { scale: Math.min(4, Math.max(ocrScale, 2)), fresh: false, preprocess: 'invert_contrast' },
      { scale: Math.min(4, Math.max(ocrScale, 2)), fresh: false, ocrProfile: 'accurate' },
    ];
    let best = first;
    for (const ro of retryOptsList) {
      const subRaw = await sdk.ocr(menuRegion, ro).catch(() => []);
      const sub = filterAndSort(subRaw);
      if (targetTextRe && sub.some((l) => matchesPattern(l.text, targetTextRe))) {
        return sub;
      }
      if (sub.length > best.length) best = sub;
    }
    return best;
  };

  let lastReason = 'not_found';
  let lastSelectedVia = '';
  let lastSelectedText = '';

  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    try {
      await openMenu(attempt);
      await sdkSleep(sdk, openWaitSec);

      const lines = await scanMenuLines();
      let pick = null;
      if (targetTextRe) {
        const exact = lines.find((l) => matchesPattern(l.text, targetTextRe));
        if (exact) {
          pick = { x: Number(exact.x), y: Number(exact.y), text: String(exact.text || ''), via: 'ocr_exact' };
        }
      }
      if (!pick && targetIndex >= 0 && lines.length >= minItemsForIndex && lines[targetIndex]) {
        const row = lines[targetIndex];
        pick = { x: Number(row.x), y: Number(row.y), text: String(row.text || ''), via: `ocr_index_${targetIndex}` };
      }
      if (!pick && targetIndex >= 0 && optionPositions[targetIndex]) {
        const gp = optionPositions[targetIndex];
        if (Number.isFinite(Number(gp.x)) && Number.isFinite(Number(gp.y))) {
          pick = { x: Number(gp.x), y: Number(gp.y), text: '', via: `geom_index_${targetIndex}` };
        }
      }

      if (!pick) {
        lastReason = 'option_not_found';
        continue;
      }

      lastSelectedVia = pick.via;
      lastSelectedText = pick.text;
      await sdk.click(pick.x, pick.y, { button: 'left' });
      await sdkSleep(sdk, settleSec);

      if (!hasVerifier || (await runVerify())) {
        return {
          ok: true,
          changed: true,
          alreadySelected: false,
          selectedText: lastSelectedText,
          selectedVia: lastSelectedVia,
          attempts: attempt,
          reason: 'selected',
        };
      }
      lastReason = 'verify_failed';
    } catch (e) {
      if (isStopError(e)) throw e;
      lastReason = String(e?.message || e);
    }
  }

  const failOut = {
    ok: false,
    changed: false,
    alreadySelected: false,
    selectedText: lastSelectedText,
    selectedVia: lastSelectedVia,
    attempts: retries + 1,
    reason: lastReason,
  };
  if (o.throwOnFail) {
    throw new Error(`meo.ui.selectDropdown 未能选中目标选项（reason=${lastReason}, attempts=${failOut.attempts}）`);
  }
  return failOut;
}

module.exports = {
  selectDropdown,
};
