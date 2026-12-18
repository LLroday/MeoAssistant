'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');

const VALID_KNOWLEDGE_CATEGORIES = new Set([
  'controls',
  'mechanics',
  'ui_quirks',
  'timing',
  'pitfalls',
  'workflow',
  'strategy',
]);

const VALID_KNOWLEDGE_VERIFICATIONS = new Set([
  'verified_user',
  'verified_doc',
  'verified_probe',
  'hypothesis',
]);

const CATEGORY_LABELS = {
  controls: '键鼠操控',
  mechanics: '核心机制',
  ui_quirks: '界面与DPI',
  timing: '加载节奏',
  pitfalls: '踩坑避雷',
  workflow: '业务规律',
  strategy: '策略规则',
};

const VERIFICATION_LABELS = {
  verified_user: '用户确认',
  verified_doc: '官方文档',
  verified_probe: '实机实证',
  hypothesis: '待核实假设',
};

const CATEGORY_LABEL_TO_ID = Object.fromEntries(
  Object.entries(CATEGORY_LABELS).map(([k, v]) => [v, k]),
);

const MAX_ITEMS_PER_PROJECT = 500;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

function sanitizeProjectSegment(projectId) {
  const s = String(projectId || '').trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return s || 'global';
}

function normalizeTags(raw) {
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    arr = raw.split(/[,，;；\n]+/);
  }
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').trim().replace(/^#+/, '').slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 24) break;
  }
  return out;
}

function normalizeStringList(raw, maxLen = 40) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const x of raw) {
    const s = String(x || '').trim().slice(0, 160);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxLen) break;
  }
  return out;
}

function normalizeLinks(raw) {
  const obj = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    screens: normalizeStringList(obj.screens),
    flows: normalizeStringList(obj.flows),
    assets: normalizeStringList(obj.assets),
    configs: normalizeStringList(obj.configs),
  };
}

function hasAnyLinks(links) {
  if (!links || typeof links !== 'object') return false;
  return (links.screens?.length || 0)
    + (links.flows?.length || 0)
    + (links.assets?.length || 0)
    + (links.configs?.length || 0) > 0;
}

function normalizeImages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item) continue;
    const obj = typeof item === 'string' ? { url: item } : item;
    const url = String(obj.url || '').trim();
    if (!url) continue;
    if (!/^\/(?:media|api)\//.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({
      id: String(obj.id || '').trim() || newId('kimg_'),
      url,
      ...(obj.caption ? { caption: String(obj.caption).trim().slice(0, 160) } : {}),
      ...(obj.path ? { path: String(obj.path).trim().slice(0, 240) } : {}),
    });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeProposals(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue;
    const id = String(p.id || '').trim() || newId('prop_');
    if (seen.has(id)) continue;
    seen.add(id);
    const cat = String(p.category || '').trim().toLowerCase();
    const ver = String(p.verification || '').trim().toLowerCase();
    out.push({
      id,
      created_at: String(p.created_at || nowIso()),
      source: String(p.source || 'agent').trim() || 'agent',
      title: String(p.title || '').trim(),
      detail: String(p.detail || '').trim(),
      category: VALID_KNOWLEDGE_CATEGORIES.has(cat) ? cat : 'pitfalls',
      tags: normalizeTags(p.tags),
      verification: VALID_KNOWLEDGE_VERIFICATIONS.has(ver) ? ver : 'hypothesis',
      evidence: String(p.evidence || '').trim(),
      links: normalizeLinks(p.links),
      reason: String(p.reason || '').trim(),
    });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeKnowledgeItem(raw) {
  const it = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const title = String(it.title || '').trim();
  const detail = String(it.detail || '').trim();
  if (!title && !detail) return null;
  const cat = String(it.category || 'controls').trim().toLowerCase();
  const source = String(it.source || 'user').trim() || 'user';
  const rawVer = String(it.verification || '').trim().toLowerCase();
  const defaultVer = source === 'user' ? 'verified_user' : 'hypothesis';
  const verification = VALID_KNOWLEDGE_VERIFICATIONS.has(rawVer) ? rawVer : defaultVer;
  const evidence = String(it.evidence || '').trim();
  const ts = String(it.updated_at || nowIso());
  const createdAt = String(it.created_at || ts);
  const links = normalizeLinks(it.links);
  const tags = normalizeTags(it.tags);
  const images = normalizeImages(it.images);
  const pendingProposals = normalizeProposals(it.pending_proposals);
  const revision = Number.isFinite(Number(it.revision)) && Number(it.revision) >= 1
    ? Math.floor(Number(it.revision))
    : 1;
  return {
    id: String(it.id || '').trim() || newId('kn_'),
    category: VALID_KNOWLEDGE_CATEGORIES.has(cat) ? cat : 'pitfalls',
    title: title || detail.slice(0, 48),
    detail: detail || title,
    tags,
    source, // 'user' | 'agent' | 'live_debug' | 'probe' | 'demo'
    verification, // 'verified_user' | 'verified_doc' | 'verified_probe' | 'hypothesis'
    locked: Boolean(it.locked),
    links,
    images,
    pending_proposals: pendingProposals,
    revision,
    ...(evidence ? { evidence } : {}),
    created_at: createdAt,
    updated_at: ts,
  };
}

function normalizeKnowledgeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seenIds = new Set();
  for (const raw of list) {
    const item = normalizeKnowledgeItem(raw);
    if (!item) continue;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    out.push(item);
    if (out.length >= MAX_ITEMS_PER_PROJECT) break;
  }
  return out;
}

function isLikelyCorruptedText(text) {
  const s = String(text || '').replace(/\s+/g, '');
  if (s.length < 12) return false;
  const qMarks = (s.match(/\?/g) || []).length;
  const replacement = (s.match(/\uFFFD/g) || []).length;
  if (replacement >= 3) return true;
  if (qMarks >= 8 && (qMarks / s.length) >= 0.2) return true;
  if (/\?{5,}/.test(s)) return true;
  return false;
}

function isCorruptedItem(item) {
  if (!item) return false;
  return isLikelyCorruptedText(item.title) || isLikelyCorruptedText(item.detail);
}

function matchesScreenLink(storedRef, targetRef) {
  const a = String(storedRef || '').trim();
  const b = String(targetRef || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const aScreen = a.includes(':') ? a.split(':').slice(1).join(':') : a;
  const bScreen = b.includes(':') ? b.split(':').slice(1).join(':') : b;
  if (!a.includes(':') || !b.includes(':')) {
    return aScreen === bScreen;
  }
  return false;
}

function extractTopicTokens(textStr) {
  const s = String(textStr || '').toLowerCase();
  const tokens = new Set();
  const enMatches = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of enMatches) tokens.add(w);
  const zhSeqs = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seq of zhSeqs) {
    for (let i = 0; i < seq.length - 1; i += 1) {
      tokens.add(seq.slice(i, i + 2));
    }
  }
  return tokens;
}

const SINGLE_KEY_TOKENS = new Set([
  'w', 'a', 's', 'd', 'q', 'e', 'r', 'f', 't', 'v', 'c', 'h', 'm', 'n', 'p', 'u', 'y', 'x', 'z',
]);

function tokenizeForSearch(text) {
  const s = String(text || '').toLowerCase();
  const out = [];

  // English/alphanumeric tokens (including coordinates, keys like f1, 4-10, flow_xxx)
  const enRe = /[a-z0-9_.-]+/g;
  let m;
  while ((m = enRe.exec(s)) !== null) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '');
    if (!tok) continue;
    if (tok.length >= 2 || SINGLE_KEY_TOKENS.has(tok)) {
      out.push({ token: tok, weight: 1.0 });
    }
  }

  // Chinese runs: 2-grams weighted 1.0, unigrams weighted 0.35 (ensures 1-char exact queries still recall)
  const zhRe = /[\u4e00-\u9fff]+/g;
  while ((m = zhRe.exec(s)) !== null) {
    const seq = m[0];
    if (seq.length === 1) {
      out.push({ token: seq, weight: 0.9 });
      continue;
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      out.push({ token: seq.slice(i, i + 2), weight: 1.0 });
    }
    for (let i = 0; i < seq.length; i += 1) {
      out.push({ token: seq[i], weight: 0.35 });
    }
  }
  return out;
}

function buildSnippet(text, queryTerms, maxLen = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const lower = clean.toLowerCase();
  let bestPos = -1;
  for (const term of queryTerms) {
    if (!term || term.length < 1) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos < 0) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, bestPos - 42);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

function toSummary(item) {
  const preview = String(item.detail || '').replace(/\s+/g, ' ').trim();
  return {
    id: item.id,
    category: item.category,
    title: item.title,
    verification: item.verification,
    locked: Boolean(item.locked),
    source: item.source,
    tags: item.tags || [],
    links: item.links || normalizeLinks(null),
    images_count: Array.isArray(item.images) ? item.images.length : 0,
    pending_proposals_count: Array.isArray(item.pending_proposals) ? item.pending_proposals.length : 0,
    corrupted: isCorruptedItem(item),
    detail_preview: preview.length > 110 ? `${preview.slice(0, 110)}…` : preview,
    updated_at: item.updated_at,
  };
}

function auditHealth(items) {
  const list = Array.isArray(items) ? items : [];
  let verifiedCount = 0;
  let hypothesisCount = 0;
  let lockedCount = 0;
  let pendingProposalsCount = 0;
  let corruptedCount = 0;
  let linkedCount = 0;
  const issuesById = {};
  const corruptedIds = [];
  const proposalItemIds = [];

  for (const it of list) {
    const issues = [];
    if (String(it.verification || '').startsWith('verified_')) {
      verifiedCount += 1;
    } else {
      hypothesisCount += 1;
      issues.push('hypothesis');
    }
    if (it.locked) lockedCount += 1;
    const pLen = Array.isArray(it.pending_proposals) ? it.pending_proposals.length : 0;
    if (pLen > 0) {
      pendingProposalsCount += pLen;
      proposalItemIds.push(it.id);
      issues.push('pending_proposal');
    }
    if (isCorruptedItem(it)) {
      corruptedCount += 1;
      corruptedIds.push(it.id);
      issues.push('corrupted');
    }
    if (hasAnyLinks(it.links)) linkedCount += 1;
    if (issues.length) issuesById[it.id] = issues;
  }

  return {
    total: list.length,
    verified_count: verifiedCount,
    hypothesis_count: hypothesisCount,
    locked_count: lockedCount,
    pending_proposals_count: pendingProposalsCount,
    corrupted_count: corruptedCount,
    linked_count: linkedCount,
    corrupted_ids: corruptedIds,
    proposal_item_ids: proposalItemIds,
    issues_by_id: issuesById,
  };
}

function detectPotentialConflicts(list, savedItem) {
  const potentialConflicts = [];
  const newTokens = extractTopicTokens(`${savedItem.title} ${savedItem.detail}`);
  if (newTokens.size < 2) return potentialConflicts;
  for (const other of list) {
    if (other.id === savedItem.id) continue;
    const isHypothesis = other.verification === 'hypothesis';
    const isNewVerified = String(savedItem.verification || '').startsWith('verified_');
    if (!isHypothesis && other.category !== savedItem.category) continue;
    const oTokens = extractTopicTokens(`${other.title} ${other.detail}`);
    let overlap = 0;
    const shared = [];
    for (const t of newTokens) {
      if (oTokens.has(t)) {
        overlap += 1;
        if (shared.length < 6) shared.push(t);
      }
    }
    const minSize = Math.max(1, Math.min(newTokens.size, oTokens.size));
    const ratio = overlap / minSize;
    if ((overlap >= 3 && ratio >= 0.25) || (isNewVerified && isHypothesis && overlap >= 2 && ratio >= 0.18)) {
      potentialConflicts.push({
        id: other.id,
        title: other.title,
        verification: other.verification,
        locked: Boolean(other.locked),
        shared_tokens: shared,
        suggestion: isNewVerified && isHypothesis
          ? '该旧条目为待核实假设，建议核对后传入 supersedes 替换或删除，并同步检查任务流中是否残留旧规则'
          : '存在主题重叠，请确认两者无策略冲突',
      });
    }
  }
  return potentialConflicts;
}

function createKnowledgeStore(dataDir) {
  const DATA_DIR = path.resolve(dataDir);
  const KNOWLEDGE_DIR = path.join(DATA_DIR, 'knowledge');

  function ensureDir(dir = KNOWLEDGE_DIR) {
    fs.mkdirSync(dir, { recursive: true });
  }

  function filePathFor(projectId) {
    return path.join(KNOWLEDGE_DIR, `${sanitizeProjectSegment(projectId)}.json`);
  }

  function mediaDirFor(projectId) {
    return path.join(KNOWLEDGE_DIR, sanitizeProjectSegment(projectId), 'media');
  }

  function writeItems(projectId, items) {
    ensureDir();
    const fp = filePathFor(projectId);
    const normalized = normalizeKnowledgeList(items);
    const payload = {
      version: 2,
      project_id: String(projectId || '').trim() || 'global',
      updated_at: nowIso(),
      items: normalized,
    };
    const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    return normalized;
  }

  function loadItems(projectId) {
    const fp = filePathFor(projectId);
    if (!fs.existsSync(fp)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      return normalizeKnowledgeList(rawItems);
    } catch {
      return [];
    }
  }

  function hasStoreFile(projectId) {
    return fs.existsSync(filePathFor(projectId));
  }

  function migrateFromLegacy(projectId, legacyItems) {
    if (!projectId) return false;
    const hasLegacy = Array.isArray(legacyItems) && legacyItems.length > 0;
    if (!hasLegacy) return false;
    if (hasStoreFile(projectId)) return false;
    writeItems(projectId, legacyItems);
    return true;
  }

  function list(projectId, opts = {}) {
    const all = loadItems(projectId);
    return filterItems(all, opts);
  }

  function filterItems(items, opts = {}) {
    let out = Array.isArray(items) ? items : [];
    const cat = String(opts.category || '').trim().toLowerCase();
    const ver = String(opts.verification || '').trim().toLowerCase();
    const tag = String(opts.tag || '').trim().toLowerCase();
    const tags = Array.isArray(opts.tags)
      ? opts.tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const linkedScreen = String(opts.linked_screen || opts.linkedScreen || '').trim();
    const linkedFlow = String(opts.linked_flow || opts.linkedFlow || '').trim();
    const linkedAsset = String(opts.linked_asset || opts.linkedAsset || '').trim();
    const linkedConfig = String(opts.linked_config || opts.linkedConfig || '').trim();

    if (cat) out = out.filter((it) => it.category === cat);
    if (ver) {
      if (ver === 'verified') {
        out = out.filter((it) => String(it.verification || '').startsWith('verified_'));
      } else {
        out = out.filter((it) => it.verification === ver);
      }
    }
    if (tag) {
      out = out.filter((it) => (it.tags || []).some((t) => t.toLowerCase() === tag));
    }
    if (tags.length > 0) {
      out = out.filter((it) => {
        const lowerSet = new Set((it.tags || []).map((t) => t.toLowerCase()));
        return tags.some((t) => lowerSet.has(t));
      });
    }
    if (linkedScreen) {
      out = out.filter((it) => (it.links?.screens || []).some((s) => matchesScreenLink(s, linkedScreen)));
    }
    if (linkedFlow) {
      out = out.filter((it) => (it.links?.flows || []).includes(linkedFlow));
    }
    if (linkedAsset) {
      out = out.filter((it) => (it.links?.assets || []).includes(linkedAsset));
    }
    if (linkedConfig) {
      out = out.filter((it) => (it.links?.configs || []).includes(linkedConfig));
    }
    if (opts.locked === true || opts.locked === 'true' || opts.locked === '1') {
      out = out.filter((it) => Boolean(it.locked));
    } else if (opts.locked === false || opts.locked === 'false' || opts.locked === '0') {
      out = out.filter((it) => !it.locked);
    }
    if (opts.has_proposals === true || opts.has_proposals === 'true' || opts.has_proposals === '1') {
      out = out.filter((it) => Array.isArray(it.pending_proposals) && it.pending_proposals.length > 0);
    }
    if (opts.only_issues === true || opts.only_issues === 'true' || opts.only_issues === '1') {
      out = out.filter((it) => (
        it.verification === 'hypothesis'
        || (Array.isArray(it.pending_proposals) && it.pending_proposals.length > 0)
        || isCorruptedItem(it)
      ));
    }
    return out;
  }

  function getByIds(projectId, ids) {
    const idList = Array.isArray(ids) ? ids : [ids];
    const wanted = new Set(idList.map((x) => String(x || '').trim()).filter(Boolean));
    if (!wanted.size) return [];
    const all = loadItems(projectId);
    const byId = new Map(all.map((it) => [it.id, it]));
    const out = [];
    for (const id of wanted) {
      if (byId.has(id)) out.push(byId.get(id));
    }
    return out;
  }

  function search(projectId, opts = {}) {
    const all = loadItems(projectId);
    const filtered = filterItems(all, opts);
    const query = String(opts.query || opts.q || '').trim();
    const summaryOnly = Boolean(opts.summary_only || opts.summaryOnly);
    const rawTopK = opts.top_k !== undefined ? Number(opts.top_k) : Number(opts.topK);
    const topK = Number.isFinite(rawTopK) && rawTopK > 0
      ? Math.min(200, Math.floor(rawTopK))
      : (query ? 12 : filtered.length);

    if (!query) {
      const sorted = [...filtered].sort((a, b) => {
        const pa = (a.pending_proposals?.length || 0) > 0 ? 1 : 0;
        const pb = (b.pending_proposals?.length || 0) > 0 ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      });
      const sliced = sorted.slice(0, topK || sorted.length);
      return {
        total_matched: filtered.length,
        results: sliced.map((it) => ({
          ...(summaryOnly ? toSummary(it) : it),
          score: 1,
          matched_terms: [],
          snippet: buildSnippet(it.detail, [], 160),
        })),
      };
    }

    const qTokensRaw = tokenizeForSearch(query);
    const qWeightByToken = new Map();
    for (const { token, weight } of qTokensRaw) {
      qWeightByToken.set(token, Math.max(qWeightByToken.get(token) || 0, weight));
    }
    const qTokens = [...qWeightByToken.keys()];
    const qLower = query.toLowerCase();

    if (!filtered.length || !qTokens.length) {
      return { total_matched: 0, results: [] };
    }

    // Build weighted TF maps per doc for BM25
    const FIELD_WEIGHTS = { title: 3.2, tags: 2.8, detail: 1.0, evidence: 0.8 };
    const docs = filtered.map((item) => {
      const tf = new Map();
      let docLen = 0;
      const addField = (text, fieldW) => {
        const toks = tokenizeForSearch(text);
        docLen += toks.length;
        for (const { token, weight } of toks) {
          tf.set(token, (tf.get(token) || 0) + (weight * fieldW));
        }
      };
      addField(item.title, FIELD_WEIGHTS.title);
      addField((item.tags || []).join(' '), FIELD_WEIGHTS.tags);
      addField(item.detail, FIELD_WEIGHTS.detail);
      addField(item.evidence || '', FIELD_WEIGHTS.evidence);
      return { item, tf, docLen: Math.max(1, docLen) };
    });

    const N = docs.length;
    const avgDl = docs.reduce((s, d) => s + d.docLen, 0) / Math.max(1, N);
    const df = new Map();
    for (const qt of qTokens) {
      let c = 0;
      for (const d of docs) {
        if (d.tf.has(qt)) c += 1;
      }
      df.set(qt, c);
    }

    const k1 = 1.5;
    const b = 0.75;
    const scored = [];

    for (const d of docs) {
      let score = 0;
      const matched = [];
      for (const qt of qTokens) {
        const f = d.tf.get(qt) || 0;
        if (f <= 0) continue;
        const n = df.get(qt) || 0;
        const idf = Math.log(1 + ((N - n + 0.5) / (n + 0.5)));
        const qW = qWeightByToken.get(qt) || 1;
        const bm = idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.docLen / Math.max(1, avgDl)))));
        score += bm * qW;
        if (qt.length >= 2 || qTokens.length <= 2) matched.push(qt);
      }

      // Exact phrase bonuses (critical for coordinates, boss names, keybinds)
      const titleLow = String(d.item.title || '').toLowerCase();
      const detailLow = String(d.item.detail || '').toLowerCase();
      const tagsLow = (d.item.tags || []).map((t) => t.toLowerCase());
      if (titleLow.includes(qLower)) score += 2.8;
      if (tagsLow.some((t) => t.includes(qLower))) score += 2.0;
      if (detailLow.includes(qLower)) score += 1.4;
      if (String(d.item.id || '').toLowerCase() === qLower) score += 5.0;

      if (score <= 0) continue;

      // Gentle verification confidence boost
      if (d.item.verification === 'verified_user') score += 0.25;
      else if (d.item.verification === 'verified_probe' || d.item.verification === 'verified_doc') score += 0.15;

      scored.push({
        item: d.item,
        score: Number(score.toFixed(3)),
        matched_terms: [...new Set(matched)].slice(0, 8),
        snippet: buildSnippet(d.item.detail, [query, ...matched], 180),
      });
    }

    scored.sort((a, b) => (b.score - a.score)
      || String(b.item.updated_at || '').localeCompare(String(a.item.updated_at || '')));

    const sliced = scored.slice(0, topK);
    return {
      total_matched: scored.length,
      results: sliced.map((entry) => ({
        ...(summaryOnly ? toSummary(entry.item) : entry.item),
        score: entry.score,
        matched_terms: entry.matched_terms,
        snippet: entry.snippet,
      })),
    };
  }

  function upsert(projectId, payload = {}, { actor = '' } = {}) {
    const raw = (payload && typeof payload === 'object') ? payload : {};
    const effectiveActor = String(actor || raw.actor || (raw.source === 'user' ? 'user' : 'agent')).trim().toLowerCase();
    const isUser = effectiveActor === 'user';

    let list = loadItems(projectId);
    const rawId = String(raw.id || '').trim();
    const rawTitle = String(raw.title || '').trim();

    const byId = rawId ? list.findIndex((x) => x.id === rawId) : -1;
    const byTitle = (byId < 0 && rawTitle)
      ? list.findIndex((x) => x.title.toLowerCase() === rawTitle.toLowerCase())
      : -1;
    const matchIdx = byId >= 0 ? byId : byTitle;
    const existing = matchIdx >= 0 ? list[matchIdx] : null;

    // Human-Sovereignty Lock Guard: non-user actors cannot silently overwrite a locked entry
    if (existing && existing.locked && !isUser && !raw.force_override) {
      const candidate = normalizeKnowledgeItem({
        ...existing,
        ...raw,
        id: existing.id,
        tags: raw.tags !== undefined ? raw.tags : existing.tags,
        links: raw.links !== undefined ? raw.links : existing.links,
        source: raw.source || 'agent',
      });
      if (!candidate) throw new Error('知识条目必须包含 title 或 detail');
      const proposal = {
        id: newId('prop_'),
        created_at: nowIso(),
        source: String(raw.source || 'agent').trim() || 'agent',
        title: candidate.title,
        detail: candidate.detail,
        category: candidate.category,
        tags: candidate.tags,
        verification: candidate.verification,
        evidence: candidate.evidence || '',
        links: candidate.links,
        reason: String(raw.reason || raw.proposal_reason || '该条目已被用户锁定，Agent 提交了修订建议等待用户审核').trim(),
      };
      const prevProps = Array.isArray(existing.pending_proposals) ? existing.pending_proposals : [];
      const deduped = prevProps.filter((p) => !(p.source === proposal.source && p.title === proposal.title));
      const nextExisting = normalizeKnowledgeItem({
        ...existing,
        pending_proposals: [proposal, ...deduped].slice(0, 8),
        updated_at: existing.updated_at,
      });
      list[matchIdx] = nextExisting;
      const savedList = writeItems(projectId, list);
      return {
        item: nextExisting,
        knowledge: savedList,
        blocked_by_lock: true,
        proposal_saved: true,
        proposal,
        removed_superseded: [],
        skipped_locked_supersedes: [],
        potential_conflicts: [],
      };
    }

    // Handle supersedes safely: non-user actors cannot delete locked entries via supersedes
    const supersedes = Array.isArray(raw.supersedes)
      ? raw.supersedes.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const removedSuperseded = [];
    const skippedLockedSupersedes = [];
    if (supersedes.length > 0) {
      const supSet = new Set(supersedes);
      list = list.filter((x) => {
        if (!supSet.has(x.id)) return true;
        if (x.locked && !isUser && !raw.force_override) {
          skippedLockedSupersedes.push(x.id);
          return true;
        }
        removedSuperseded.push(x.id);
        return false;
      });
    }

    // Recompute match index after supersedes filtering
    const newMatchIdx = existing ? list.findIndex((x) => x.id === existing.id) : -1;
    const mergedPayload = existing
      ? {
          ...existing,
          ...raw,
          id: existing.id,
          category: raw.category !== undefined && raw.category !== '' ? raw.category : existing.category,
          title: raw.title !== undefined && raw.title !== '' ? raw.title : existing.title,
          detail: raw.detail !== undefined && raw.detail !== '' ? raw.detail : existing.detail,
          tags: raw.tags !== undefined ? raw.tags : existing.tags,
          links: raw.links !== undefined ? raw.links : existing.links,
          images: raw.images !== undefined ? raw.images : existing.images,
          locked: raw.locked !== undefined ? (isUser ? Boolean(raw.locked) : existing.locked) : existing.locked,
          evidence: raw.evidence !== undefined ? raw.evidence : (existing.evidence || ''),
          verification: raw.verification !== undefined && raw.verification !== ''
            ? raw.verification
            : (isUser ? 'verified_user' : existing.verification),
          source: raw.source || (isUser ? 'user' : existing.source),
          pending_proposals: raw.pending_proposals !== undefined ? raw.pending_proposals : existing.pending_proposals,
          revision: (existing.revision || 1) + 1,
          created_at: existing.created_at || existing.updated_at || nowIso(),
          updated_at: nowIso(),
        }
      : {
          ...raw,
          source: raw.source || (isUser ? 'user' : 'agent'),
          verification: raw.verification || (isUser ? 'verified_user' : 'hypothesis'),
          locked: isUser ? Boolean(raw.locked) : false,
          revision: 1,
          created_at: nowIso(),
          updated_at: nowIso(),
        };

    const savedItem = normalizeKnowledgeItem(mergedPayload);
    if (!savedItem) throw new Error('知识条目必须包含 title 或 detail');

    if (newMatchIdx >= 0) {
      list[newMatchIdx] = savedItem;
    } else {
      list.push(savedItem);
    }

    const potentialConflicts = detectPotentialConflicts(list, savedItem);
    const savedList = writeItems(projectId, list);
    return {
      item: savedList.find((x) => x.id === savedItem.id) || savedItem,
      knowledge: savedList,
      blocked_by_lock: false,
      proposal_saved: false,
      removed_superseded: removedSuperseded,
      skipped_locked_supersedes: skippedLockedSupersedes,
      potential_conflicts: potentialConflicts,
    };
  }

  function remove(projectId, itemId, { actor = 'user', force_override = false } = {}) {
    const id = String(itemId || '').trim();
    const before = loadItems(projectId);
    const target = before.find((x) => x.id === id);
    if (!target) return { deleted: false, blocked_by_lock: false, knowledge: before };
    if (target.locked && actor !== 'user' && !force_override) {
      return { deleted: false, blocked_by_lock: true, item: target, knowledge: before };
    }
    const next = before.filter((x) => x.id !== id);
    const saved = writeItems(projectId, next);
    return { deleted: true, blocked_by_lock: false, knowledge: saved };
  }

  function resolveProposal(projectId, itemId, proposalId, action = 'accept') {
    const list = loadItems(projectId);
    const idx = list.findIndex((x) => x.id === String(itemId || '').trim());
    if (idx < 0) return null;
    const item = list[idx];
    const proposals = Array.isArray(item.pending_proposals) ? item.pending_proposals : [];
    const prop = proposals.find((p) => p.id === String(proposalId || '').trim());
    if (!prop) return { ok: false, error: '修订建议不存在', item, knowledge: list };
    const remaining = proposals.filter((p) => p.id !== prop.id);

    let nextItem;
    if (action === 'accept') {
      const mergedTags = normalizeTags([...(item.tags || []), ...(prop.tags || [])]);
      const mergedLinks = {
        screens: normalizeStringList([...(item.links?.screens || []), ...(prop.links?.screens || [])]),
        flows: normalizeStringList([...(item.links?.flows || []), ...(prop.links?.flows || [])]),
        assets: normalizeStringList([...(item.links?.assets || []), ...(prop.links?.assets || [])]),
        configs: normalizeStringList([...(item.links?.configs || []), ...(prop.links?.configs || [])]),
      };
      nextItem = normalizeKnowledgeItem({
        ...item,
        title: prop.title || item.title,
        detail: prop.detail || item.detail,
        category: prop.category || item.category,
        tags: mergedTags,
        links: mergedLinks,
        evidence: prop.evidence || item.evidence || '',
        verification: 'verified_user',
        pending_proposals: remaining,
        revision: (item.revision || 1) + 1,
        updated_at: nowIso(),
      });
    } else {
      nextItem = normalizeKnowledgeItem({
        ...item,
        pending_proposals: remaining,
      });
    }

    list[idx] = nextItem;
    const savedList = writeItems(projectId, list);
    return {
      ok: true,
      action,
      item: savedList.find((x) => x.id === nextItem.id) || nextItem,
      knowledge: savedList,
    };
  }

  function saveMediaBase64(projectId, { name = '', data = '', caption = '' } = {}) {
    const raw = String(data || '').trim();
    if (!raw) throw new Error('缺少图片数据');
    let mime = 'image/png';
    let b64 = raw;
    const m = raw.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
    if (m) {
      mime = m[1].toLowerCase();
      b64 = m[2];
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw new Error('图片数据无效');
    if (buf.length > MAX_MEDIA_BYTES) throw new Error('单张截图大小不能超过 8MB');

    const extFromMime = mime.includes('jpeg') || mime.includes('jpg')
      ? '.jpg'
      : (mime.includes('webp') ? '.webp' : (mime.includes('gif') ? '.gif' : '.png'));
    const origExt = path.extname(String(name || '')).toLowerCase();
    const ext = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(origExt) ? origExt : extFromMime;

    const seg = sanitizeProjectSegment(projectId);
    const dir = mediaDirFor(projectId);
    ensureDir(dir);
    const id = newId('kimg_');
    const filename = `${id}${ext}`;
    const full = path.join(dir, filename);
    fs.writeFileSync(full, buf);
    return {
      id,
      filename,
      url: `/media/knowledge/${encodeURIComponent(seg)}/${encodeURIComponent(filename)}`,
      path: `knowledge/${seg}/media/${filename}`,
      size: buf.length,
      caption: String(caption || '').trim().slice(0, 160),
    };
  }

  function exportMarkdown(projectId, projectMeta = {}) {
    const items = loadItems(projectId);
    const projName = projectMeta?.name || projectId;
    const lines = [
      `# 项目知识库：${projName}`,
      '',
      `> 项目 ID：\`${projectId}\` · 共 ${items.length} 条 · 导出时间：${nowIso()}`,
      '',
    ];
    for (const it of items) {
      const metaObj = {
        id: it.id,
        category: it.category,
        verification: it.verification,
        locked: Boolean(it.locked),
        source: it.source,
        tags: it.tags || [],
        links: it.links || normalizeLinks(null),
        ...(it.evidence ? { evidence: it.evidence } : {}),
        ...(it.images?.length ? { images: it.images } : {}),
      };
      const catLbl = CATEGORY_LABELS[it.category] || it.category;
      const verLbl = VERIFICATION_LABELS[it.verification] || it.verification;
      lines.push(`## ${it.title}`);
      lines.push(`<!-- meo-kn: ${JSON.stringify(metaObj)} -->`);
      const metaBits = [
        `分类：${catLbl}`,
        `可信度：${verLbl}`,
        ...(it.locked ? ['已锁定'] : []),
        ...(it.tags?.length ? [`标签：${it.tags.join(', ')}`] : []),
        ...(it.evidence ? [`依据：${it.evidence}`] : []),
      ];
      lines.push(`> ${metaBits.join(' | ')}`);
      lines.push('');
      lines.push(it.detail || '');
      lines.push('');
      lines.push('---');
      lines.push('');
    }
    return lines.join('\n');
  }

  function importMarkdown(projectId, markdownText, { mode = 'merge', actor = 'user' } = {}) {
    const src = String(markdownText || '').replace(/\r\n/g, '\n').trim();
    if (!src) throw new Error('导入的 Markdown 内容为空');

    // Split by level-2 headings `## Title`; fallback to level-1 headings if no `##` exists
    const hasH2 = /^##\s+/m.test(src);
    const splitRe = hasH2 ? /^##\s+(.+)$/gm : /^#\s+(.+)$/gm;
    const matches = [];
    let m;
    while ((m = splitRe.exec(src)) !== null) {
      matches.push({ title: m[1].trim(), start: m.index, bodyStart: m.index + m[0].length });
    }
    if (!matches.length) {
      // Single freeform note
      const res = upsert(projectId, {
        title: src.split('\n')[0].replace(/^#+\s*/, '').slice(0, 48) || '导入知识',
        detail: src,
        category: 'mechanics',
        source: 'user',
        verification: 'verified_user',
      }, { actor });
      return { imported: 1, updated: 0, skipped: 0, items: [res.item], knowledge: res.knowledge };
    }

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const touched = [];

    for (let i = 0; i < matches.length; i += 1) {
      const cur = matches[i];
      const nextStart = i + 1 < matches.length ? matches[i + 1].start : src.length;
      let body = src.slice(cur.bodyStart, nextStart).trim();
      body = body.replace(/\n+---\s*$/, '').trim();

      let meta = {};
      const metaMatch = body.match(/<!--\s*meo-kn:\s*(\{[\s\S]*?\})\s*-->/);
      if (metaMatch) {
        try { meta = JSON.parse(metaMatch[1]); } catch { meta = {}; }
        body = body.replace(metaMatch[0], '').trim();
      }

      // Strip exported blockquote summary line `> 分类：... | 可信度：...`
      const quoteMatch = body.match(/^>\s*分类：([^\n]+)\n*/);
      if (quoteMatch) {
        if (!meta.category) {
          const firstSeg = quoteMatch[1].split('|')[0].trim();
          meta.category = CATEGORY_LABEL_TO_ID[firstSeg] || 'mechanics';
        }
        const tagSeg = quoteMatch[1].match(/标签：([^|]+)/);
        if (tagSeg && !meta.tags) {
          meta.tags = normalizeTags(tagSeg[1]);
        }
        const evSeg = quoteMatch[1].match(/依据：([^|]+)/);
        if (evSeg && !meta.evidence) {
          meta.evidence = evSeg[1].trim();
        }
        body = body.slice(quoteMatch[0].length).trim();
      }

      if (!cur.title && !body) {
        skipped += 1;
        continue;
      }

      const existingBefore = loadItems(projectId);
      const willUpdate = mode === 'merge' && existingBefore.some((x) => (
        (meta.id && x.id === meta.id) || x.title.toLowerCase() === cur.title.toLowerCase()
      ));

      const res = upsert(projectId, {
        ...(mode === 'merge' && meta.id ? { id: meta.id } : {}),
        title: cur.title,
        detail: body || cur.title,
        category: meta.category || 'mechanics',
        verification: meta.verification || 'verified_user',
        locked: Boolean(meta.locked),
        tags: meta.tags || [],
        links: meta.links || undefined,
        images: meta.images || undefined,
        evidence: meta.evidence || '',
        source: meta.source || 'user',
      }, { actor });

      if (willUpdate) updated += 1;
      else imported += 1;
      touched.push(res.item);
    }

    return {
      imported,
      updated,
      skipped,
      items: touched,
      knowledge: loadItems(projectId),
    };
  }

  function health(projectId) {
    return auditHealth(loadItems(projectId));
  }

  function allTags(projectId) {
    const counts = new Map();
    for (const it of loadItems(projectId)) {
      for (const t of (it.tags || [])) {
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([tag, count]) => ({ tag, count }));
  }

  return {
    KNOWLEDGE_DIR,
    filePathFor,
    mediaDirFor,
    hasStoreFile,
    migrateFromLegacy,
    list,
    getByIds,
    search,
    upsert,
    delete: remove,
    resolveProposal,
    saveMediaBase64,
    exportMarkdown,
    importMarkdown,
    health,
    allTags,
  };
}

module.exports = {
  createKnowledgeStore,
  VALID_KNOWLEDGE_CATEGORIES,
  VALID_KNOWLEDGE_VERIFICATIONS,
  CATEGORY_LABELS,
  VERIFICATION_LABELS,
  normalizeKnowledgeItem,
  normalizeKnowledgeList,
  normalizeLinks,
  normalizeTags,
  toSummary,
  auditHealth,
  isCorruptedItem,
  matchesScreenLink,
  tokenizeForSearch,
};
