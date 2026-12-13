'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const visionBackend = require('./vision-backend');

let onnxProbeCache = { key: '', at: 0, status: null };
const ONNX_PROBE_TTL_MS = 15000;

async function probeOnnxOcr(modelDir = '', visionProPath = '', force = false) {
  const key = `${String(modelDir || '')}|${String(visionProPath || '')}`;
  const now = Date.now();
  if (!force && onnxProbeCache.status && onnxProbeCache.key === key && (now - onnxProbeCache.at) < ONNX_PROBE_TTL_MS) {
    return onnxProbeCache.status;
  }
  const status = await visionBackend.ocrOnnxStatus(modelDir, { customPath: visionProPath });
  onnxProbeCache = { key, at: now, status };
  return status;
}

async function getOcrStatus({ backend = 'auto', modelDir = '', visionProPath = '', force = false } = {}) {
  const mode = ['auto', 'onnx', 'winrt'].includes(String(backend || '').toLowerCase())
    ? String(backend).toLowerCase()
    : 'auto';
  const winrtReady = ocrAvailable();
  const onnx = await probeOnnxOcr(modelDir, visionProPath, force);
  let effective = 'winrt';
  if (mode === 'onnx') {
    effective = onnx.ready ? 'onnx' : 'unavailable';
  } else if (mode === 'auto') {
    effective = onnx.ready ? 'onnx' : (winrtReady ? 'winrt' : 'unavailable');
  } else {
    effective = winrtReady ? 'winrt' : 'unavailable';
  }
  return {
    ok: effective !== 'unavailable',
    mode,
    effective_backend: effective,
    engine: effective === 'onnx'
      ? '本地 ONNX OCR（PP-OCR / VisionPro）'
      : (effective === 'winrt' ? 'Windows WinRT 本地 OCR（中英文）' : 'OCR 不可用'),
    onnx,
    winrt: {
      ready: winrtReady,
      engine: 'Windows.Media.Ocr (WinRT)',
    },
  };
}

function resolveNodeFile(name) {
  if (process.env.MEO_NATIVE_DIR) {
    const envPath = path.join(process.env.MEO_NATIVE_DIR, name);
    if (fs.existsSync(envPath)) return envPath;
  }
  const local = path.join(__dirname, name);
  if (fs.existsSync(local)) return local;
  return path.join(__dirname, '../../native', name);
}
const OCR_SCRIPT = resolveNodeFile('ocr.ps1');
const OCR_SERVER_SCRIPT = resolveNodeFile('ocr-server.ps1');

let serverProc = null;
let serverBuffer = '';
let serverSeq = 0;
const serverPending = new Map();

function ensureServer() {
  if (serverProc && !serverProc.killed) return serverProc;
  serverProc = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_SERVER_SCRIPT],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  serverBuffer = '';
  serverProc.stdin.on('error', () => {});
  serverProc.stdout.setEncoding('utf8');
  serverProc.stdout.on('data', (chunk) => {
    serverBuffer += chunk;
    let idx;
    while ((idx = serverBuffer.indexOf('\n')) >= 0) {
      const line = serverBuffer.slice(0, idx).trim();
      serverBuffer = serverBuffer.slice(idx + 1);
      if (!line || !line.startsWith('{')) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const item = serverPending.get(msg.id);
      if (!item) continue;
      serverPending.delete(msg.id);
      clearTimeout(item.timer);
      item.resolve(msg);
    }
  });
  serverProc.stderr.setEncoding('utf8');
  serverProc.stderr.on('data', (chunk) => {
    const t = String(chunk).trim();
    if (t) process.stderr.write(`[ocr-server] ${t}\n`);
  });
  serverProc.on('error', (err) => {
    for (const item of serverPending.values()) {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: `OCR 启动失败: ${err.message}` });
    }
    serverPending.clear();
    serverProc = null;
  });
  serverProc.on('exit', () => {
    for (const item of serverPending.values()) {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: 'OCR 常驻进程已退出' });
    }
    serverPending.clear();
    serverProc = null;
  });
  return serverProc;
}

function callServer(payload, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let proc;
    try { proc = ensureServer(); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const id = ++serverSeq;
    const timer = setTimeout(() => {
      if (serverPending.has(id)) {
        serverPending.delete(id);
        resolve({ ok: false, error: 'OCR 识别超时' });
      }
    }, timeoutMs);
    serverPending.set(id, { resolve, timer });
    try {
      proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    } catch (e) {
      clearTimeout(timer);
      serverPending.delete(id);
      resolve({ ok: false, error: e.message });
    }
  });
}

function shutdown() {
  if (serverProc && !serverProc.killed) {
    try {
      if (serverProc.stdin && serverProc.stdin.writable) {
        serverProc.stdin.write(`${JSON.stringify({ id: ++serverSeq, method: 'shutdown' })}\n`);
      }
    } catch { /* ignore */ }
    const ref = serverProc;
    const t = setTimeout(() => { try { ref?.kill(); } catch { /* ignore */ } }, 250);
    t.unref?.();
  }
}

function normalizeText(value) {
  let s = String(value || '').replace(/\u3000/g, ' ');
  // Windows OCR 会在每个汉字之间插空格；中文关键词匹配前先去掉汉字之间的空白。
  for (let i = 0; i < 4; i += 1) {
    s = s.replace(/([\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/g, '$1');
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function formatLines(rawLines, offsetX = 0, offsetY = 0, scale = 1, pad = 0) {
  const s = scale > 0 ? scale : 1;
  const p = Number(pad) || 0;
  const ox = Number(offsetX) || 0;
  const oy = Number(offsetY) || 0;
  const list = Array.isArray(rawLines) ? rawLines : (rawLines ? [rawLines] : []);
  const lines = list.map((ln) => {
    const left = Math.round(((Number(ln.left) || 0) - p) / s) + ox;
    const top = Math.round(((Number(ln.top) || 0) - p) / s) + oy;
    const right = Math.round(((Number(ln.left) + Number(ln.width) - p)) / s) + ox;
    const bottom = Math.round(((Number(ln.top) + Number(ln.height) - p)) / s) + oy;
    const width = Math.max(1, right - left);
    const height = Math.max(1, bottom - top);
    return {
      text: normalizeText(ln.text),
      raw: String(ln.text || ''),
      score: typeof ln.score === 'number' ? ln.score : 1,
      x: left + Math.trunc(width / 2),
      y: top + Math.trunc(height / 2),
      left,
      top,
      width,
      height,
    };
  }).filter((ln) => ln.text);
  lines.sort((a, b) => (a.top - b.top) || (a.left - b.left));
  return lines;
}

async function ocrFile(filePath, opts = {}) {
  const {
    offsetX = 0,
    offsetY = 0,
    scale = 1,
    pad = 0,
    lang = '',
    keepFile = true,
    backend = 'auto',
    modelDir = '',
    visionProPath = '',
    singleLine = false,
  } = opts || {};
  const absPath = path.resolve(String(filePath || ''));
  const mode = ['auto', 'onnx', 'winrt'].includes(String(backend || '').toLowerCase())
    ? String(backend).toLowerCase()
    : 'auto';
  try {
    // Try local ONNX OCR via VisionPro when mode is 'onnx' or ('auto' and ONNX models are ready)
    if (mode === 'onnx' || mode === 'auto') {
      const onnxSt = await probeOnnxOcr(modelDir, visionProPath, false);
      if (onnxSt && onnxSt.ready) {
        try {
          const onnxRes = await visionBackend.ocrOnnx({
            path: absPath,
            modelDir: modelDir || '',
            singleLine: Boolean(singleLine),
          }, { customPath: visionProPath });
          if (onnxRes && onnxRes.ok) {
            const lines = formatLines(onnxRes.lines, offsetX, offsetY, scale, pad);
            return {
              ok: true,
              lines,
              lang: lang || 'zh-en',
              width: onnxRes.width || 0,
              height: onnxRes.height || 0,
              backend: 'onnx',
              elapsed_ms: onnxRes.elapsedMs || 0,
            };
          }
          if (mode === 'onnx') {
            return { ok: false, error: onnxRes?.error || 'ONNX OCR 识别失败', backend: 'onnx' };
          }
        } catch (e) {
          if (mode === 'onnx') {
            return { ok: false, error: e?.message || 'ONNX OCR 识别失败', backend: 'onnx' };
          }
          // In 'auto' mode, fall through seamlessly to WinRT OCR
        }
      } else if (mode === 'onnx') {
        const missing = Array.isArray(onnxSt?.missing) && onnxSt.missing.length
          ? `（缺少：${onnxSt.missing.join(', ')}；模型目录：${onnxSt.modelDir || 'native/visionpro/models/ocr'}）`
          : '';
        return { ok: false, error: `本地 ONNX OCR 模型未就绪${missing}`, backend: 'onnx' };
      }
    }

    const res = await callServer({ path: absPath, lang: lang || '' });
    if (!res || !res.ok) {
      return { ok: false, error: res?.error || 'OCR 识别失败', backend: 'winrt' };
    }
    const lines = formatLines(res.lines, offsetX, offsetY, scale, pad);
    return {
      ok: true,
      lines,
      lang: res.lang || '',
      width: res.width || 0,
      height: res.height || 0,
      backend: 'winrt',
    };
  } finally {
    if (!keepFile && filePath) {
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    }
  }
}

function ocrPngLegacy(pngBase64, region = '', lang = '') {
  return new Promise((resolve) => {
    const tmp = path.join(os.tmpdir(), `meo_ocr_${Date.now()}_${Math.random().toString(16).slice(2)}.png`);
    try { fs.writeFileSync(tmp, Buffer.from(String(pngBase64 || ''), 'base64')); }
    catch (e) { resolve({ ok: false, error: `写入临时图片失败：${e.message}` }); return; }
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, '-Path', tmp];
    if (region) args.push('-Region', String(region));
    if (lang) args.push('-Lang', String(lang));
    execFile('powershell.exe', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      const text = String(stdout || '').trim();
      const line = text.split(/\r?\n/).filter((x) => x.trim().startsWith('{')).pop();
      if (!line) {
        resolve({ ok: false, error: (stderr || err?.message || 'OCR 没有返回结果').slice(0, 500) });
        return;
      }
      try {
        const data = JSON.parse(line);
        if (!data.ok) { resolve({ ok: false, error: data.error || 'OCR 失败' }); return; }
        const lines = formatLines(data.lines, 0, 0, 1, 0);
        resolve({ ok: true, lines, lang: data.lang, width: data.width, height: data.height });
      } catch (e) {
        resolve({ ok: false, error: `OCR 返回无法解析：${e.message}` });
      }
    });
  });
}

async function ocrPng(pngBase64, region = '', lang = '', extraOpts = null) {
  if (!region) {
    const tmp = path.join(os.tmpdir(), `meo_ocr_${Date.now()}_${Math.random().toString(16).slice(2)}.png`);
    try {
      fs.writeFileSync(tmp, Buffer.from(String(pngBase64 || ''), 'base64'));
    } catch (e) {
      return { ok: false, error: `写入临时图片失败：${e.message}` };
    }
    const fast = await ocrFile(tmp, { lang, keepFile: false, ...(extraOpts || {}) });
    if (fast.ok) return fast;
  }
  return ocrPngLegacy(pngBase64, region, lang);
}

function stripWhitespace(value) {
  return String(value || '').replace(/\s+/g, '');
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    cur[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}

// Best sliding-window similarity (0..1) of needle inside haystack (default whitespace-normalized)
function fuzzySubstringSimilarity(haystack, needle, opts = {}) {
  const normWs = opts?.normalizeWhitespace !== false;
  const h = (normWs ? stripWhitespace(haystack) : String(haystack || '')).toLowerCase();
  const q = (normWs ? stripWhitespace(needle) : String(needle || '')).toLowerCase();
  if (!q) return 1;
  if (!h) return 0;
  if (h.includes(q)) return 1;
  const qLen = q.length;
  if (h.length <= qLen) {
    return Math.max(0, 1 - levenshtein(h, q) / Math.max(qLen, h.length));
  }
  let best = 0;
  const minW = Math.max(1, qLen - 1);
  const maxW = Math.min(h.length, qLen + 1);
  for (let w = minW; w <= maxW; w += 1) {
    for (let i = 0; i <= h.length - w; i += 1) {
      const sub = h.slice(i, i + w);
      const d = levenshtein(sub, q);
      const sim = 1 - d / Math.max(qLen, w);
      if (sim > best) {
        best = sim;
        if (best >= 0.999) return 1;
      }
    }
  }
  return best;
}

function parseRegionRect(regionStr) {
  const parts = String(regionStr || '').split(',').map((v) => Number(v.trim()));
  if (parts.length !== 4 || parts.some((v) => !Number.isFinite(v))) return null;
  const [x, y, w, h] = parts;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h, x1: x, y1: y, x2: x + w, y2: y + h };
}

function sliceLinesByRegions(lines, regions = {}, margin = 4) {
  const arr = Array.isArray(lines) ? lines : [];
  const entries = Array.isArray(regions)
    ? regions.map((r, idx) => [String(r?.id || `r${idx}`), r?.region || r])
    : Object.entries(regions || {});
  const out = {};
  for (const [id, regSpec] of entries) {
    const rect = typeof regSpec === 'string' ? parseRegionRect(regSpec) : (regSpec && typeof regSpec === 'object' ? regSpec : null);
    const matched = rect
      ? arr.filter((ln) => {
        const cx = Number(ln.x ?? ((Number(ln.left || 0) + Number(ln.width || 0) / 2)));
        const cy = Number(ln.y ?? ((Number(ln.top || 0) + Number(ln.height || 0) / 2)));
        return cx >= (rect.x - margin) && cx <= (rect.x + rect.w + margin)
          && cy >= (rect.y - margin) && cy <= (rect.y + rect.h + margin);
      })
      : [...arr];
    const textJoined = matched.map((l) => String(l.text || '')).join('\n');
    out[id] = {
      ok: true,
      lines: matched,
      text: textJoined,
      cleanText: stripWhitespace(textJoined),
    };
  }
  return out;
}

function findText(lines, query, mode = 'contains', caseSensitive = false, minScore = 0, extraOpts = {}) {
  const normalizeWs = extraOpts?.normalizeWhitespace !== false;
  const fuzzyThreshold = Math.max(0, Math.min(1, Number(extraOpts?.fuzzy || 0)));
  const qRaw = String(query || '').trim();
  const qNorm = normalizeWs ? stripWhitespace(qRaw) : qRaw;
  const matches = [];
  for (const ln of lines || []) {
    if ((ln.score ?? 1) < minScore) continue;
    const baseText = normalizeWs ? stripWhitespace(ln.text) : String(ln.text || '');
    const hay = caseSensitive ? baseText : baseText.toLowerCase();
    const needle = caseSensitive ? qNorm : qNorm.toLowerCase();
    let hit = false;
    let fuzzyScore = 1;
    if (!needle) hit = true;
    else if (mode === 'exact') hit = hay.trim() === needle.trim();
    else if (mode === 'regex') {
      try { hit = new RegExp(qRaw, caseSensitive ? '' : 'i').test(baseText); } catch { hit = false; }
    } else if (mode === 'starts') hit = hay.trim().startsWith(needle);
    else if (mode === 'ends') hit = hay.trim().endsWith(needle);
    else hit = hay.includes(needle);
    if (!hit && fuzzyThreshold > 0 && mode !== 'regex') {
      fuzzyScore = fuzzySubstringSimilarity(hay, needle);
      if (fuzzyScore >= fuzzyThreshold) hit = true;
    }
    if (hit) matches.push({ ...ln, fuzzyScore });
  }
  matches.sort((a, b) => ((b.fuzzyScore || 0) - (a.fuzzyScore || 0)) || ((b.score ?? 1) - (a.score ?? 1)) || (a.top - b.top));
  const best = matches[0] || null;
  return {
    found: !!best,
    count: matches.length,
    x: best ? best.x : 0,
    y: best ? best.y : 0,
    text: best ? best.text : '',
    score: best ? best.score : 0,
    fuzzyScore: best ? (best.fuzzyScore ?? 1) : 0,
    all: matches.slice(0, 30),
  };
}

function normalizeDigitConfusions(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/[0-9OoDdIl|SsBb,./／\s]+/g, (tok) => {
    if (!/[0-9/／]/.test(tok) && !/^[OoDdIl|SsBb,.\s]{1,8}$/.test(tok)) return tok;
    return tok
      .replace(/[OoDd]/g, '0')
      .replace(/[Il|]/g, '1')
      .replace(/[Ss]/g, '5')
      .replace(/[Bb]/g, '8');
  });
}

function extractNumber(lines, opts = {}) {
  const pattern = String(opts?.pattern || '[\\d,]+').trim() || '[\\d,]+';
  const hasMin = opts?.minValue !== '' && opts?.minValue !== null && opts?.minValue !== undefined && Number.isFinite(Number(opts.minValue));
  const hasMax = opts?.maxValue !== '' && opts?.maxValue !== null && opts?.maxValue !== undefined && Number.isFinite(Number(opts.maxValue));
  const minVal = hasMin ? Number(opts.minValue) : -Infinity;
  const maxVal = hasMax ? Number(opts.maxValue) : Infinity;
  const ignoreLeadingZeroIcon = opts?.ignoreLeadingZeroIcon !== false;
  const minX = Number.isFinite(Number(opts?.minX)) ? Number(opts.minX) : -Infinity;
  const preferLast = Boolean(opts?.preferLast);

  let re;
  try { re = new RegExp(pattern, 'g'); } catch { re = /[\d,]+/g; }

  const filteredLines = (lines || []).filter((ln) => Number(ln?.x ?? 0) >= minX);
  const rawJoined = filteredLines.map((l) => l.text).join(' ').trim();

  // Collect ordered numeric candidates; if a round icon on the left is misread as a lone "0"
  // followed by a real number (e.g., "0 27" or line[0]="0", line[1]="27"), skip the icon "0".
  const parsedMatches = [];
  const collectFrom = (str, sourceLine = null) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      const matched = m[0].replace(/^,+|,+$/g, '');
      const cleaned = matched.replace(/[,\s]+/g, '');
      if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) continue;
      const val = Number(cleaned);
      if (!Number.isFinite(val)) continue;
      if (val < minVal || val > maxVal) continue;
      parsedMatches.push({ value: val, text: matched, isBareZero: cleaned === '0', x: Number(sourceLine?.x ?? 0) });
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  };

  for (const ln of filteredLines) {
    const t = String(ln.text || '').trim();
    if (!t) continue;
    const collapsed = t.replace(/([\d,])\s+(?=[\d,])/g, '$1');
    if (/^[0-9OoDdIl|SsBb,.\s]+$/.test(t)) {
      collectFrom(normalizeDigitConfusions(t).replace(/\s+/g, ''), ln);
      collectFrom(collapsed, ln);
    } else {
      collectFrom(collapsed, ln);
      collectFrom(normalizeDigitConfusions(t).replace(/\s+/g, ''), ln);
    }
  }
  if (parsedMatches.length === 0 && rawJoined) {
    const collapsedJoined = rawJoined.replace(/([\d,])\s+(?=[\d,])/g, '$1');
    collectFrom(collapsedJoined, null);
    collectFrom(normalizeDigitConfusions(rawJoined).replace(/\s+/g, ''), null);
  }

  if (parsedMatches.length > 0) {
    let chosen = null;
    if (ignoreLeadingZeroIcon && parsedMatches.length >= 2) {
      const nonZero = parsedMatches.filter((m) => !m.isBareZero);
      if (nonZero.length > 0) chosen = preferLast ? nonZero[nonZero.length - 1] : nonZero[0];
    }
    if (!chosen) chosen = preferLast ? parsedMatches[parsedMatches.length - 1] : parsedMatches[0];
    return {
      found: true,
      value: chosen.value,
      text: chosen.text,
      rawText: rawJoined,
    };
  }
  return {
    found: false,
    value: 0,
    text: '',
    rawText: rawJoined,
  };
}

function extractRatio(lines, opts = {}) {
  const expectedDenom = Number(opts?.expectedDenom ?? opts?.expectedTotal ?? 0);
  const denomTolerance = Number.isFinite(Number(opts?.denomTolerance)) ? Number(opts.denomTolerance) : 0;
  const hasMinDenom = opts?.minDenom !== undefined || opts?.minTotal !== undefined;
  const hasMaxDenom = opts?.maxDenom !== undefined || opts?.maxTotal !== undefined;
  const minDenom = hasMinDenom ? Number(opts.minDenom ?? opts.minTotal) : -Infinity;
  const maxDenom = hasMaxDenom ? Number(opts.maxDenom ?? opts.maxTotal) : Infinity;
  const lineTexts = (lines || []).map((l) => String(l?.text || '').trim()).filter(Boolean);
  const rawJoined = lineTexts.join(' ').trim();
  const valid = [];
  const collectRatios = (txt) => {
    // GAP-89: Strip ASCII/fullwidth thousands commas ("0 / 1,200") and pixel-font intra-number spaces ("0 / 1 200")
    // while keeping separate lines isolated so "0/2" + "1795/2400" never fuse into "0/21795"!
    const norm = normalizeDigitConfusions(txt)
      .replace(/[,，]/g, '')
      .replace(/(\d)\s+(?=\d{3}(?!\d))/g, '$1')
      .replace(/\s*[/／]\s*/g, '/');
    const re = /(\d{1,7})\/(\d{1,7})/g;
    let m;
    while ((m = re.exec(norm)) !== null) {
      const numerator = Number(m[1]);
      const denominator = Number(m[2]);
      if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) continue;
      if (Number.isFinite(minDenom) && denominator < minDenom) continue;
      if (Number.isFinite(maxDenom) && denominator > maxDenom) continue;
      if (expectedDenom > 0 && Math.abs(denominator - expectedDenom) > denomTolerance) continue;
      valid.push({ numerator, denominator, digits: m[1].length + m[2].length });
    }
  };
  for (const lt of lineTexts) collectRatios(lt);
  if (valid.length === 0 && rawJoined) {
    collectRatios(rawJoined);
    if (valid.length === 0) collectRatios(stripWhitespace(rawJoined));
  }
  if (valid.length > 0) {
    // When multiple ratios appear in one ROI (e.g. a small icon artifact "0/1" next to "1795/2400"), prefer the most complete one
    valid.sort((a, b) => (b.digits - a.digits));
    const best = valid[0];
    return {
      found: true,
      numerator: best.numerator,
      denominator: best.denominator,
      current: best.numerator,
      total: best.denominator,
      ratio: best.numerator / best.denominator,
      text: `${best.numerator}/${best.denominator}`,
      raw: rawJoined,
      rawText: rawJoined,
    };
  }
  return {
    found: false,
    numerator: 0,
    denominator: expectedDenom || 0,
    current: 0,
    total: expectedDenom || 0,
    ratio: 0,
    text: '',
    raw: rawJoined,
    rawText: rawJoined,
  };
}

function extractRatiosByDenoms(lines, denoms = []) {
  const out = {};
  for (const d of (Array.isArray(denoms) ? denoms : [])) {
    const dn = Number(d);
    if (!Number.isFinite(dn) || dn <= 0) continue;
    out[dn] = extractRatio(lines, { expectedDenom: dn, denomTolerance: 0 });
  }
  return out;
}

function ocrAvailable() {
  return process.platform === 'win32';
}

module.exports = {
  ocrPng,
  ocrFile,
  getOcrStatus,
  findText,
  extractNumber,
  extractRatio,
  extractRatiosByDenoms,
  parseRegionRect,
  sliceLinesByRegions,
  fuzzySubstringSimilarity,
  stripWhitespace,
  normalizeText,
  ocrAvailable,
  shutdown,
};
