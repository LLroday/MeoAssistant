'use strict';

/**
 * GAP-102: Universal HUD Keybind Hint Reader (meo.vision.readKeyHint)
 *
 * Reads the actual key bound to an on-screen action label (e.g. "Mount [T]",
 * "Interact [F]", "Jump [Space]") directly from HUD keybind prompts so flows
 * automatically adapt when users rebind keys in game/app settings.
 *
 * Strategy (low-cost first, tight-crop fallback on the same cached frame):
 *   1. Wide-ROI OCR to locate the action label line.
 *   2. Check inline key token in the same line (e.g. "Mount T" / "Mount [T]").
 *   3. Check sibling OCR lines already returned on the requested side.
 *   4. Tight-crop keycap fallback: single-character keycaps inside bright
 *      rounded badges (e.g. [T], [V], [F]) are frequently dropped by wide-ROI
 *      detectors. Automatically crop a tight box next to the matched label on
 *      the SAME cached capture (fresh: false) with higher scale / contrast.
 */

const VALID_SIDES = new Set(['right', 'left', 'below', 'above', 'auto']);

const KEY_ALIASES = new Map([
  ['control', 'ctrl'],
  ['lctrl', 'ctrl'],
  ['rctrl', 'ctrl'],
  ['ctrt', 'ctrl'],
  ['ctri', 'ctrl'],
  ['ctr', 'ctrl'],
  ['escape', 'esc'],
  ['capslock', 'caps'],
  ['caps', 'caps'],
  ['return', 'enter'],
  ['spacebar', 'space'],
  ['lshift', 'shift'],
  ['rshift', 'shift'],
  ['lalt', 'alt'],
  ['ralt', 'alt'],
  ['back', 'backspace'],
  ['del', 'delete'],
  ['ins', 'insert'],
  ['pgup', 'pageup'],
  ['pgdn', 'pagedown'],
  ['lmb', 'mouse_left'],
  ['rmb', 'mouse_right'],
  ['mmb', 'mouse_middle'],
]);

const VALID_SPECIAL_KEYS = new Set([
  'space', 'ctrl', 'alt', 'shift', 'tab', 'caps', 'esc', 'enter',
  'backspace', 'delete', 'insert', 'home', 'end', 'pageup', 'pagedown',
  'up', 'down', 'left', 'right',
  'mouse_left', 'mouse_right', 'mouse_middle',
]);

const ALLOWED_PUNCT_KEYS = new Set(['`', '~', '-', '=', '[', ']', '\\', ';', '\'', ',', '.', '/']);

function normalizeKeyToken(raw, opts = {}) {
  const allowMouse = Boolean(opts.allowMouse);
  const cleaned = String(raw || '')
    .trim()
    .replace(/^[\[\(\{\<【「『（《]+|[\]\)\}\>】」』）》:：.,]+$/g, '')
    .trim();
  if (!cleaned) return '';

  // Reject tokens containing CJK characters
  if (/[\u4e00-\u9fff]/.test(cleaned)) return '';

  const low = cleaned.toLowerCase();
  if (KEY_ALIASES.has(low)) {
    const mapped = KEY_ALIASES.get(low);
    if (!allowMouse && mapped.startsWith('mouse_')) return '';
    return mapped;
  }
  if (/^[a-z0-9]$/.test(low)) return low;
  if (/^f([1-9]|1[0-2])$/.test(low)) return low;
  if (VALID_SPECIAL_KEYS.has(low)) {
    if (!allowMouse && low.startsWith('mouse_')) return '';
    return low;
  }
  if (ALLOWED_PUNCT_KEYS.has(cleaned)) return cleaned;
  return '';
}

function isRegExpLike(v) {
  return Boolean(v && (v instanceof RegExp || Object.prototype.toString.call(v) === '[object RegExp]'));
}

function isArrayLikeList(v) {
  return Array.isArray(v) || Object.prototype.toString.call(v) === '[object Array]';
}

function compilePatterns(labelPattern) {
  const list = isArrayLikeList(labelPattern) ? Array.from(labelPattern) : [labelPattern];
  if (!list.length) {
    throw new Error('meo.vision.readKeyHint: labelPattern 不能为空（需传字符串、RegExp 或其数组）');
  }
  const out = [];
  for (const item of list) {
    if (isRegExpLike(item)) {
      out.push(item instanceof RegExp ? item : new RegExp(item.source, item.flags));
    } else if (typeof item === 'string' && item.trim()) {
      const escaped = item.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out.push(new RegExp(escaped, 'i'));
    } else {
      throw new Error('meo.vision.readKeyHint: labelPattern 仅支持非空字符串或 RegExp');
    }
  }
  return out;
}

function lineBox(line) {
  const w = Math.max(8, Number(line.width || line.w || 24));
  const h = Math.max(8, Number(line.height || line.h || 16));
  const left = Number.isFinite(Number(line.left)) ? Number(line.left) : (Number(line.x || 0) - w / 2);
  const top = Number.isFinite(Number(line.top)) ? Number(line.top) : (Number(line.y || 0) - h / 2);
  const cx = Number.isFinite(Number(line.x)) ? Number(line.x) : (left + w / 2);
  const cy = Number.isFinite(Number(line.y)) ? Number(line.y) : (top + h / 2);
  return { left, top, right: left + w, bottom: top + h, width: w, height: h, cx, cy };
}

function extractInlineKey(text, pat, side, opts) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const m = pat.exec(raw);
  if (!m) return '';
  const before = raw.slice(0, m.index).trim();
  const after = raw.slice(m.index + m[0].length).trim();

  const tryExtract = (fragment, fromEnd) => {
    if (!fragment) return '';
    const tokens = fragment.split(/\s+/).filter(Boolean);
    if (!tokens.length) return '';
    const tok = fromEnd ? tokens[tokens.length - 1] : tokens[0];
    return normalizeKeyToken(tok, opts);
  };

  if (side === 'right') return tryExtract(after, false);
  if (side === 'left') return tryExtract(before, true);
  return tryExtract(after, false) || tryExtract(before, true);
}

function findNeighborLineKey(labelLine, allLines, side, opts) {
  const lb = lineBox(labelLine);
  const maxGapPx = Math.max(24, Number(opts.maxGapPx || 120));
  const yTol = Math.max(18, Math.round(lb.height * 1.45));
  const xTol = Math.max(28, Math.round(lb.width * 0.8));
  const minScore = Number(opts.minScore ?? 0.55);

  const cands = [];
  for (const l of allLines) {
    if (l === labelLine) continue;
    const score = l.score !== undefined ? Number(l.score) : 1;
    if (score < minScore) continue;
    const key = normalizeKeyToken(l.text, opts);
    if (!key) continue;
    const b = lineBox(l);

    let ok = false;
    let dist = Infinity;
    if (side === 'right' || side === 'auto') {
      const dx = b.left - lb.right;
      const dy = Math.abs(b.cy - lb.cy);
      if (dx >= -10 && dx <= maxGapPx && dy <= yTol) {
        ok = true;
        dist = Math.max(0, dx) + dy * 2;
      }
    }
    if (!ok && (side === 'left' || side === 'auto')) {
      const dx = lb.left - b.right;
      const dy = Math.abs(b.cy - lb.cy);
      if (dx >= -10 && dx <= maxGapPx && dy <= yTol) {
        ok = true;
        dist = Math.max(0, dx) + dy * 2;
      }
    }
    if (!ok && (side === 'below' || side === 'auto')) {
      const dy = b.top - lb.bottom;
      const dx = Math.abs(b.cx - lb.cx);
      if (dy >= -8 && dy <= maxGapPx && dx <= xTol) {
        ok = true;
        dist = Math.max(0, dy) + dx * 2;
      }
    }
    if (!ok && (side === 'above' || side === 'auto')) {
      const dy = lb.top - b.bottom;
      const dx = Math.abs(b.cx - lb.cx);
      if (dy >= -8 && dy <= maxGapPx && dx <= xTol) {
        ok = true;
        dist = Math.max(0, dy) + dx * 2;
      }
    }
    if (ok) cands.push({ key, line: l, box: b, dist, score });
  }
  cands.sort((a, b) => a.dist - b.dist || b.score - a.score);
  return cands[0] || null;
}

function computeTightBadgeRegion(labelBox, side, opts) {
  const h = Math.max(14, labelBox.height);
  const badgeW = Math.max(36, Math.round(Number(opts.badgeWidth || Math.max(56, h * 3.4))));
  const badgeH = Math.max(26, Math.round(Number(opts.badgeHeight || Math.max(34, h * 2.1))));
  const gap = Math.round(Number(opts.badgeGap ?? 3));

  let rx = 0;
  let ry = 0;
  const effSide = side === 'auto' ? 'right' : side;
  if (effSide === 'right') {
    rx = Math.round(labelBox.right + gap);
    ry = Math.round(labelBox.cy - badgeH / 2);
  } else if (effSide === 'left') {
    rx = Math.round(labelBox.left - gap - badgeW);
    ry = Math.round(labelBox.cy - badgeH / 2);
  } else if (effSide === 'below') {
    rx = Math.round(labelBox.cx - badgeW / 2);
    ry = Math.round(labelBox.bottom + gap);
  } else {
    rx = Math.round(labelBox.cx - badgeW / 2);
    ry = Math.round(labelBox.top - gap - badgeH);
  }
  rx = Math.max(0, rx);
  ry = Math.max(0, ry);
  return `${rx},${ry},${badgeW},${badgeH}`;
}

// Standard single-character OCR visual confusion groups (strictly domain-agnostic)
const CONFUSABLE_KEY_GROUPS = [
  ['q', 'o', '0'],
  ['i', 'l', '1'],
  ['s', '5'],
  ['z', '2'],
  ['b', '8'],
  ['g', '9'],
];

function areConfusableKeys(a, b) {
  const ka = String(a || '').trim().toLowerCase();
  const kb = String(b || '').trim().toLowerCase();
  if (!ka || !kb || ka === kb) return false;
  return CONFUSABLE_KEY_GROUPS.some((grp) => grp.includes(ka) && grp.includes(kb));
}

async function resolveConfusableCandidate(sdk, candidate, { region, fallbackKey, minScore, confusableMinScore, ocrOptsBase, opts }) {
  if (!candidate || !fallbackKey || !areConfusableKeys(candidate.key, fallbackKey)) {
    return { ...candidate, confusableGuarded: false };
  }
  const candScore = Number.isFinite(Number(candidate.score)) ? Number(candidate.score) : 0.8;
  // Already ultra-confident -> trust OCR even if confusable (allows genuine user rebind Q -> O when clearly rendered!)
  if (candScore >= confusableMinScore) {
    return { ...candidate, confusableGuarded: false };
  }
  // Recheck on the SAME cached capture with higher-accuracy / high-contrast pass (zero extra screenshot)
  const recheckPasses = [
    { ...ocrOptsBase, fresh: false, preprocess: 'invert_contrast' },
    { ...ocrOptsBase, fresh: false, ocrProfile: 'accurate' },
  ];
  for (const pass of recheckPasses) {
    const raw = await sdk.ocr(region, pass).catch(() => []);
    const arr = Array.isArray(raw) ? raw : [];
    let best = null;
    for (const sl of arr) {
      const sc = sl.score !== undefined ? Number(sl.score) : 1;
      if (sc < minScore) continue;
      const k = normalizeKeyToken(sl.text, opts);
      if (!k) continue;
      if (!best || sc > best.score) best = { key: k, line: sl, score: sc };
    }
    if (best && best.key === fallbackKey) {
      return {
        key: fallbackKey,
        line: best.line,
        score: best.score,
        confusableGuarded: true,
        recoveredFrom: candidate.key,
        sourceOverride: 'confusable_recheck',
      };
    }
    if (best && best.key === candidate.key && best.score >= confusableMinScore) {
      return { ...best, confusableGuarded: false };
    }
  }
  // Still ambiguous between confusable glyph pair (e.g. bright grass turned Q tail into O): safely prefer fallbackKey
  return {
    key: fallbackKey,
    line: candidate.line,
    score: candScore,
    confusableGuarded: true,
    recoveredFrom: candidate.key,
    sourceOverride: 'confusable_fallback',
  };
}

async function readKeyHintOnce(sdk, labelPattern, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const side = String(o.side || 'right').trim().toLowerCase();
  if (!VALID_SIDES.has(side)) {
    throw new Error(`meo.vision.readKeyHint: 无效的 side="${side}"（仅支持 right / left / below / above / auto）`);
  }
  const region = String(o.region || '').trim();
  const isDirectMode = (labelPattern === null || labelPattern === undefined || labelPattern === '');
  if (isDirectMode && !region) {
    throw new Error('meo.vision.readKeyHint: labelPattern 不能为空（直接读键帽时必须传入 region）');
  }
  const patterns = isDirectMode ? [] : compilePatterns(labelPattern);
  const fallbackKey = normalizeKeyToken(o.fallbackKey || '', o) || String(o.fallbackKey || '').trim().toLowerCase();
  if (o.dryRun) {
    return {
      found: false,
      key: fallbackKey,
      source: fallbackKey ? 'fallback' : 'dry_run',
      labelMatched: '',
      rawText: '',
      dryRun: true,
    };
  }

  const minScore = Number(o.minScore ?? 0.55);
  const guardConfusables = o.guardConfusables !== false && Boolean(fallbackKey);
  const confusableMinScore = Math.max(0.5, Math.min(1.0, Number(o.confusableMinScore ?? 0.97)));

  // Direct keycap ROI mode (labelPattern === null | ''): tight-crop OCR directly on a known keycap box
  if (isDirectMode) {
    const directScale = Math.max(1, Math.min(4, Number(o.scale ?? 3)));
    const cropTries = o.preprocess
      ? [{ scale: directScale, preprocess: o.preprocess }]
      : [
        { scale: directScale, preprocess: 'auto' },
        { scale: directScale, preprocess: 'invert_contrast' },
      ];
    for (let i = 0; i < cropTries.length; i += 1) {
      const ct = cropTries[i];
      const subRaw = await sdk.ocr(region, {
        fresh: i === 0 ? (o.fresh !== false) : false,
        scale: ct.scale,
        preprocess: ct.preprocess,
        ...(o.ocrProfile ? { ocrProfile: o.ocrProfile } : {}),
      });
      const subLines = Array.isArray(subRaw) ? subRaw : [];
      let best = null;
      for (const sl of subLines) {
        const sc = sl.score !== undefined ? Number(sl.score) : 1;
        if (sc < minScore) continue;
        const k = normalizeKeyToken(sl.text, o);
        if (!k) continue;
        if (!best || sc > best.score) best = { key: k, line: sl, score: sc };
      }
      if (best) {
        const checked = guardConfusables
          ? await resolveConfusableCandidate(sdk, best, {
            region,
            fallbackKey,
            minScore,
            confusableMinScore,
            ocrOptsBase: { scale: directScale },
            opts: o,
          })
          : best;
        return {
          found: true,
          key: checked.key,
          source: checked.sourceOverride || 'direct_crop',
          labelMatched: '',
          rawText: String(checked.line?.text || best.line.text || ''),
          score: checked.score,
          badgeRegion: region,
          keyBox: lineBox(checked.line || best.line),
          ...(checked.confusableGuarded ? { confusableGuarded: true, recoveredFrom: checked.recoveredFrom } : {}),
        };
      }
    }
    return {
      found: false,
      key: fallbackKey,
      source: fallbackKey ? 'fallback' : 'none',
      labelMatched: '',
      rawText: '',
      badgeRegion: region,
    };
  }

  const wideScale = Math.max(1, Math.min(4, Number(o.scale ?? 2)));
  const ocrOpts = {
    fresh: o.fresh !== false,
    scale: wideScale,
    ...(o.preprocess ? { preprocess: o.preprocess } : {}),
    ...(o.ocrProfile ? { ocrProfile: o.ocrProfile } : {}),
  };

  const linesRaw = await sdk.ocr(region, ocrOpts);
  const lines = Array.isArray(linesRaw) ? linesRaw : [];

  // Match patterns in priority order; within one pattern prefer shortest text (e.g. "骑乘" over "开启骑乘轮盘长按")
  const matchedEntries = [];
  for (const pat of patterns) {
    const hits = lines
      .filter((l) => pat.test(String(l?.text || '')))
      .sort((a, b) => String(a.text || '').length - String(b.text || '').length);
    for (const h of hits) {
      if (!matchedEntries.some((e) => e.line === h)) {
        matchedEntries.push({ line: h, pat });
      }
    }
  }

  for (const { line, pat } of matchedEntries) {
    const labelText = String(line.text || '').trim();
    const lb = lineBox(line);

    // 1. Inline key inside same OCR line
    const inlineKey = extractInlineKey(labelText, pat, side, o);
    if (inlineKey) {
      return {
        found: true,
        key: inlineKey,
        source: 'inline',
        labelMatched: labelText,
        rawText: labelText,
        labelBox: lb,
      };
    }

    // 2. Neighbor OCR line from the same wide pass
    const nb = findNeighborLineKey(line, lines, side, o);
    if (nb) {
      return {
        found: true,
        key: nb.key,
        source: 'neighbor',
        labelMatched: labelText,
        rawText: String(nb.line.text || ''),
        score: nb.score,
        labelBox: lb,
        keyBox: nb.box,
      };
    }

    // 3. Tight-crop keycap fallback on the SAME cached capture (fresh: false)
    if (o.tightCrop !== false) {
      const badgeRegion = computeTightBadgeRegion(lb, side, o);
      const cropTries = [
        { scale: 3, preprocess: 'auto' },
        { scale: 3, preprocess: 'invert_contrast' },
      ];
      for (const ct of cropTries) {
        const subRaw = await sdk.ocr(badgeRegion, {
          fresh: false,
          scale: ct.scale,
          preprocess: ct.preprocess,
          ...(o.ocrProfile ? { ocrProfile: o.ocrProfile } : {}),
        });
        const subLines = Array.isArray(subRaw) ? subRaw : [];
        let best = null;
        for (const sl of subLines) {
          const sc = sl.score !== undefined ? Number(sl.score) : 1;
          if (sc < minScore) continue;
          const k = normalizeKeyToken(sl.text, o);
          if (!k) continue;
          if (!best || sc > best.score) best = { key: k, line: sl, score: sc };
        }
        if (best) {
          const checked = guardConfusables
            ? await resolveConfusableCandidate(sdk, best, {
              region: badgeRegion,
              fallbackKey,
              minScore,
              confusableMinScore,
              ocrOptsBase: { scale: 3 },
              opts: o,
            })
            : best;
          return {
            found: true,
            key: checked.key,
            source: checked.sourceOverride || 'tight_crop',
            labelMatched: labelText,
            rawText: String(checked.line?.text || best.line.text || ''),
            score: checked.score,
            badgeRegion,
            labelBox: lb,
            keyBox: lineBox(checked.line || best.line),
            ...(checked.confusableGuarded ? { confusableGuarded: true, recoveredFrom: checked.recoveredFrom } : {}),
          };
        }
      }
    }
  }

  return {
    found: false,
    key: fallbackKey,
    source: fallbackKey ? 'fallback' : 'none',
    labelMatched: matchedEntries[0] ? String(matchedEntries[0].line.text || '') : '',
    rawText: '',
  };
}

async function readKeyHint(sdk, labelPattern, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const samples = Math.max(1, Math.min(5, Math.round(Number(o.samples || 1))));
  if (samples <= 1 || o.dryRun) {
    return readKeyHintOnce(sdk, labelPattern, o);
  }
  const intervalMs = Math.max(20, Math.min(1000, Math.round(Number(o.sampleIntervalMs ?? 80))));
  const results = [];
  const votes = new Map();
  for (let i = 0; i < samples; i += 1) {
    if (i > 0 && typeof sdk.sleep === 'function') await sdk.sleep(intervalMs / 1000);
    const res = await readKeyHintOnce(sdk, labelPattern, { ...o, fresh: i === 0 ? (o.fresh !== false) : true });
    results.push(res);
    if (res.found && res.key) {
      votes.set(res.key, (votes.get(res.key) || 0) + 1);
    }
  }
  if (votes.size === 0) return results[results.length - 1];
  const winnerKey = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const winnerRes = results.find((r) => r.found && r.key === winnerKey) || results[0];
  return { ...winnerRes, votes: Object.fromEntries(votes), sampleCount: samples };
}

module.exports = {
  normalizeKeyToken,
  areConfusableKeys,
  readKeyHint,
};
