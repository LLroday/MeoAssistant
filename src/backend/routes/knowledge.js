'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, sendError } = require('../http/util');
const { toSummary } = require('../knowledge-store');

function listConfigFiles(dataDir) {
  const dir = path.join(dataDir, 'configs');
  if (!fs.existsSync(dir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!['.json', '.csv', '.txt', '.md'].includes(ext)) continue;
    try {
      const st = fs.statSync(path.join(dir, ent.name));
      out.push({
        name: ent.name,
        ext,
        size: st.size,
        updated_at: st.mtime.toISOString(),
      });
    } catch { /* ignore */ }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function registerKnowledgeRoutes(router) {
  // List or search project knowledge (supports ?q=, ?category=, ?verification=, ?tag=, ?linked_screen=, ?linked_flow=, ?locked=, ?has_proposals=, ?only_issues=, ?summary_only=, ?top_k=)
  router.add('GET', /^\/api\/projects\/([^/]+)\/knowledge$/, async (ctx, match) => {
    const { projectStore } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const sp = ctx.url.searchParams;
    const query = sp.get('q') || sp.get('query') || '';
    const summaryOnly = sp.get('summary_only') === '1' || sp.get('summary_only') === 'true';
    const opts = {
      query,
      category: sp.get('category') || '',
      verification: sp.get('verification') || '',
      tag: sp.get('tag') || '',
      linked_screen: sp.get('linked_screen') || '',
      linked_flow: sp.get('linked_flow') || '',
      linked_asset: sp.get('linked_asset') || '',
      linked_config: sp.get('linked_config') || '',
      locked: sp.get('locked') ?? undefined,
      has_proposals: sp.get('has_proposals') ?? undefined,
      only_issues: sp.get('only_issues') ?? undefined,
      summary_only: summaryOnly,
      top_k: sp.get('top_k') ? Number(sp.get('top_k')) : undefined,
    };

    const health = projectStore.knowledgeHealth(id);
    if (health === null) { sendError(ctx.res, 404, '项目不存在'); return; }

    const tags = projectStore.knowledgeTags(id) || [];
    if (query || opts.top_k) {
      const sr = projectStore.searchKnowledge(id, opts);
      sendJson(ctx.res, 200, {
        ok: true,
        project_id: id,
        query,
        total_matched: sr.total_matched,
        knowledge: sr.results,
        health,
        tags,
      });
      return;
    }

    const items = projectStore.listKnowledge(id, opts);
    sendJson(ctx.res, 200, {
      ok: true,
      project_id: id,
      knowledge: summaryOnly ? items.map(toSummary) : items,
      health,
      tags,
    });
  });

  // Linkable resources for P3 cross-linking picker (UI screens, flows, assets, configs)
  router.add('GET', /^\/api\/projects\/([^/]+)\/knowledge\/resources$/, async (ctx, match) => {
    const { projectStore, storage, uiGraphStore, dataDir } = ctx.services;
    const id = decodeURIComponent(match[1]);
    if (!projectStore.get(id)) { sendError(ctx.res, 404, '项目不存在'); return; }

    const [allFlows, allAssets] = await Promise.all([
      storage.listFlows(),
      storage.listAssets(),
    ]);
    const flows = allFlows
      .filter((f) => (f.project || 'global') === id || id === 'global')
      .map((f) => ({
        id: f.id,
        name: f.name,
        folder: f.folder || '',
        kind: f.kind || 'main',
      }));

    const graphs = uiGraphStore
      ? uiGraphStore.list({ project: id, includeUnbound: true })
      : [];
    const screens = [];
    for (const gMeta of graphs) {
      const full = uiGraphStore.get(gMeta.project || id, gMeta.id);
      if (!full || !full.screens) continue;
      for (const [sid, sc] of Object.entries(full.screens)) {
        const refImg = Array.isArray(sc.refs) && sc.refs[0] ? sc.refs[0] : null;
        screens.push({
          ref: `${full.id}:${sid}`,
          graph_id: full.id,
          graph_name: full.name || full.id,
          graph_project: full.project || gMeta.project || id,
          screen_id: sid,
          name: sc.name || sid,
          layer: sc.layer || 'screen',
          thumb_url: refImg?.url || '',
        });
      }
    }

    const assets = (Array.isArray(allAssets) ? allAssets : []).map((a) => ({
      name: a.name,
      url: a.url || `/media/assets/${encodeURIComponent(a.name)}`,
      size: a.size || 0,
    }));

    const configs = listConfigFiles(dataDir);

    sendJson(ctx.res, 200, {
      ok: true,
      project_id: id,
      screens,
      flows,
      assets,
      configs,
    });
  });

  // Preview a linked extracted config file safely (read-only snippet for P3 UI preview)
  router.add('GET', /^\/api\/projects\/([^/]+)\/knowledge\/config-preview$/, async (ctx, match) => {
    const { projectStore, dataDir } = ctx.services;
    const id = decodeURIComponent(match[1]);
    if (!projectStore.get(id)) { sendError(ctx.res, 404, '项目不存在'); return; }
    const rawName = path.basename(String(ctx.url.searchParams.get('name') || '').trim());
    if (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
      sendError(ctx.res, 400, '无效的配置文件名');
      return;
    }
    const full = path.join(dataDir, 'configs', rawName);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      sendError(ctx.res, 404, `配置文件不存在: ${rawName}`);
      return;
    }
    const raw = fs.readFileSync(full, 'utf8');
    const truncated = raw.length > 65536;
    sendJson(ctx.res, 200, {
      ok: true,
      name: rawName,
      size: raw.length,
      truncated,
      content: truncated ? `${raw.slice(0, 65536)}\n…(已截断，完整文件位于 data/configs/${rawName})` : raw,
    });
  });

  // Export Markdown
  router.add('GET', /^\/api\/projects\/([^/]+)\/knowledge\/export\/markdown$/, async (ctx, match) => {
    const { projectStore } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const md = projectStore.exportKnowledgeMarkdown(id);
    if (md === null) { sendError(ctx.res, 404, '项目不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, project_id: id, filename: `${id}_knowledge.md`, markdown: md });
  });

  // Import Markdown
  router.add('POST', /^\/api\/projects\/([^/]+)\/knowledge\/import\/markdown$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    try {
      const res = projectStore.importKnowledgeMarkdown(id, body?.markdown || '', {
        mode: body?.mode === 'append' ? 'append' : 'merge',
        actor: 'user',
      });
      if (!res) { sendError(ctx.res, 404, '项目不存在'); return; }
      broadcast({ type: 'library_updated', source: 'ui', knowledge_project: id });
      sendJson(ctx.res, 200, {
        ok: true,
        project_id: id,
        imported: res.imported,
        updated: res.updated,
        skipped: res.skipped,
        knowledge: res.knowledge,
        health: projectStore.knowledgeHealth(id),
        tags: projectStore.knowledgeTags(id),
      });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Upload evidence screenshot base64
  router.add('POST', /^\/api\/projects\/([^/]+)\/knowledge\/media$/, async (ctx, match) => {
    const { projectStore } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    try {
      const saved = projectStore.saveKnowledgeMedia(id, body || {});
      if (!saved) { sendError(ctx.res, 404, '项目不存在'); return; }
      sendJson(ctx.res, 200, { ok: true, media: saved });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Read single knowledge entry
  router.add('GET', /^\/api\/projects\/([^/]+)\/knowledge\/([^/]+)$/, async (ctx, match) => {
    const { projectStore } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const items = projectStore.getKnowledgeByIds(id, [itemId]);
    if (items === null) { sendError(ctx.res, 404, '项目不存在'); return; }
    if (!items.length) { sendError(ctx.res, 404, '知识条目不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, project_id: id, item: items[0] });
  });

  // Upsert knowledge entry (UI defaults actor='user'; external API can pass actor='agent')
  router.add('POST', /^\/api\/projects\/([^/]+)\/knowledge$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    try {
      const actor = body?.actor || (body?.source && body.source !== 'user' ? 'agent' : 'user');
      const res = projectStore.upsertKnowledge(id, body || {}, { actor });
      if (!res) { sendError(ctx.res, 404, '项目不存在'); return; }
      broadcast({ type: 'library_updated', source: actor, knowledge_project: id });
      sendJson(ctx.res, 200, {
        ok: true,
        project_id: id,
        item: res.item,
        blocked_by_lock: Boolean(res.blocked_by_lock),
        proposal_saved: Boolean(res.proposal_saved),
        proposal: res.proposal || null,
        removed_superseded: res.removed_superseded || [],
        potential_conflicts: res.potential_conflicts || [],
        knowledge: res.knowledge,
        health: projectStore.knowledgeHealth(id),
        tags: projectStore.knowledgeTags(id),
      });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Accept or reject an Agent's pending revision proposal on a locked knowledge entry
  router.add('POST', /^\/api\/projects\/([^/]+)\/knowledge\/([^/]+)\/proposals\/([^/]+)$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const proposalId = decodeURIComponent(match[3]);
    const body = await ctx.body();
    const action = body?.action === 'reject' ? 'reject' : 'accept';
    const res = projectStore.resolveKnowledgeProposal(id, itemId, proposalId, action);
    if (!res) { sendError(ctx.res, 404, '项目或知识条目不存在'); return; }
    if (!res.ok) { sendError(ctx.res, 404, res.error || '修订建议不存在'); return; }
    broadcast({ type: 'library_updated', source: 'ui', knowledge_project: id });
    sendJson(ctx.res, 200, {
      ok: true,
      action,
      item: res.item,
      knowledge: res.knowledge,
      health: projectStore.knowledgeHealth(id),
      tags: projectStore.knowledgeTags(id),
    });
  });

  // Delete knowledge entry
  router.add('DELETE', /^\/api\/projects\/([^/]+)\/knowledge\/([^/]+)$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const res = projectStore.deleteKnowledge(id, itemId, { actor: 'user' });
    if (!res) { sendError(ctx.res, 404, '项目不存在'); return; }
    if (res.deleted) broadcast({ type: 'library_updated', source: 'ui', knowledge_project: id });
    sendJson(ctx.res, 200, {
      ok: true,
      deleted: res.deleted,
      knowledge: res.knowledge,
      health: projectStore.knowledgeHealth(id),
      tags: projectStore.knowledgeTags(id),
    });
  });
}

module.exports = { registerKnowledgeRoutes };
