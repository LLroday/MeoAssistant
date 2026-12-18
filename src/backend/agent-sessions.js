'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');

const MAX_SESSIONS = 120;
const DEFAULT_MAX_INLINE_IMAGES = 3;
const DEFAULT_KEEP_RECENT_TOKENS = 14000;

function cleanSessionId(id) {
  return String(id || '').replace(/[^A-Za-z0-9_.-]/g, '');
}

function estimateTextTokens(str) {
  const s = String(str || '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
  }
  const other = s.length - cjk;
  return Math.ceil(cjk * 0.65 + other * 0.28);
}

function smartTruncate(str, maxChars = 14000) {
  const s = String(str || '');
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.62);
  const tail = Math.max(400, maxChars - head - 80);
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)}\n...[已智能折叠中间 ${omitted} 字符，保留首尾关键信息]...\n${s.slice(-tail)}`;
}

/**
 * Append-Only JSONL Session Store for MeoAssistant Built-in Agent.
 *
 * Architectural concepts distilled (clean-room native implementation):
 * - Append-only event log & session fork/replay (inspired by deepseek-harness)
 * - Non-destructive folding & shadowing compaction keeping recent turns verbatim (inspired by deepseek-harness / opencode / pi)
 * - Per-turn flow checkpoints & 1-click rollback reusing MeoAssistant native flow history (inspired by cline)
 * - GUI-specific visual context sliding window eviction (MeoAssistant native: keeps only latest N screenshots inline,
 *   downgrading older screenshots to text pointers so multi-turn live debugging never blows up token bills).
 */
function createAgentSessionStore({ dataDir, storage = null, broadcast = null }) {
  const SESSIONS_DIR = path.join(path.resolve(dataDir), 'agent-sessions');
  const INDEX_PATH = path.join(SESSIONS_DIR, 'index.json');
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });

  function sessionFile(id) {
    return path.join(SESSIONS_DIR, `${cleanSessionId(id)}.jsonl`);
  }

  function loadIndex() {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    if (!fs.existsSync(INDEX_PATH)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveIndex(list) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    const sorted = [...list]
      .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
      .slice(0, MAX_SESSIONS);
    const tmp = `${INDEX_PATH}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(sorted, null, 2), 'utf8');
    fs.renameSync(tmp, INDEX_PATH);
    return sorted;
  }

  function listSessions({ project_id = '', limit = 60 } = {}) {
    const all = loadIndex();
    const filtered = (project_id && project_id !== 'all')
      ? all.filter((s) => (s.project_id || 'global') === project_id)
      : all;
    return filtered.slice(0, Math.max(1, Math.min(200, Number(limit) || 60)));
  }

  function getSessionMeta(sessionId) {
    const cid = cleanSessionId(sessionId);
    if (!cid) return null;
    return loadIndex().find((s) => s.id === cid) || null;
  }

  function readEvents(sessionId) {
    const cid = cleanSessionId(sessionId);
    if (!cid) return [];
    const fp = sessionFile(cid);
    if (!fs.existsSync(fp)) return [];
    const raw = fs.readFileSync(fp, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const ev = JSON.parse(trimmed);
        if (ev && typeof ev === 'object') out.push(ev);
      } catch { /* ignore trailing partial line */ }
    }
    return out;
  }

  function createSession({
    title = '',
    project_id = 'global',
    flow_id = '',
    mode = 'act',
    approval_policy = 'auto_read_confirm_exec',
    provider_id = '',
    model_id = '',
    reasoning_effort = '',
    active_tool_groups = [],
  } = {}) {
    const now = nowIso();
    const id = newId('ags_');
    const meta = {
      id,
      title: String(title || '').trim() || '新对话',
      project_id: String(project_id || 'global').trim() || 'global',
      flow_id: String(flow_id || '').trim(),
      mode: ['plan', 'act', 'goal'].includes(mode) ? mode : 'act',
      approval_policy: ['auto_read_confirm_exec', 'confirm_all_writes', 'auto_all', 'full_auto'].includes(approval_policy)
        ? approval_policy
        : 'auto_read_confirm_exec',
      provider_id: String(provider_id || '').trim(),
      model_id: String(model_id || '').trim(),
      reasoning_effort: String(reasoning_effort || '').trim(),
      active_tool_groups: Array.isArray(active_tool_groups) ? [...new Set(active_tool_groups)] : [],
      event_count: 0,
      turn_count: 0,
      compaction_count: 0,
      usage_totals: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0 },
      last_preview: '',
      created_at: now,
      updated_at: now,
    };
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(sessionFile(id), '', 'utf8');
    const idx = loadIndex();
    idx.unshift(meta);
    saveIndex(idx);
    broadcast?.({ type: 'agent_sessions_updated', session_id: id });
    return meta;
  }

  function updateSessionMeta(sessionId, patch = {}) {
    const cid = cleanSessionId(sessionId);
    if (!cid) return null;
    const idx = loadIndex();
    const pos = idx.findIndex((s) => s.id === cid);
    if (pos < 0) return null;
    const cur = idx[pos];
    const next = { ...cur };
    if (patch.title !== undefined) next.title = String(patch.title || '').trim().slice(0, 120) || cur.title;
    if (patch.project_id !== undefined) next.project_id = String(patch.project_id || 'global').trim() || 'global';
    if (patch.flow_id !== undefined) next.flow_id = String(patch.flow_id || '').trim();
    if (patch.mode !== undefined && ['plan', 'act', 'goal'].includes(patch.mode)) next.mode = patch.mode;
    if (patch.approval_policy !== undefined && ['auto_read_confirm_exec', 'confirm_all_writes', 'auto_all', 'full_auto'].includes(patch.approval_policy)) {
      next.approval_policy = patch.approval_policy;
    }
    if (patch.provider_id !== undefined) next.provider_id = String(patch.provider_id || '').trim();
    if (patch.model_id !== undefined) next.model_id = String(patch.model_id || '').trim();
    if (patch.reasoning_effort !== undefined) next.reasoning_effort = String(patch.reasoning_effort || '').trim();
    if (Array.isArray(patch.active_tool_groups)) next.active_tool_groups = [...new Set(patch.active_tool_groups)];
    if (patch.last_preview !== undefined) next.last_preview = String(patch.last_preview || '').slice(0, 160);
    if (patch.event_count !== undefined) next.event_count = Number(patch.event_count) || 0;
    if (patch.turn_count !== undefined) next.turn_count = Number(patch.turn_count) || 0;
    if (patch.compaction_count !== undefined) next.compaction_count = Number(patch.compaction_count) || 0;
    if (patch.usage_delta && typeof patch.usage_delta === 'object') {
      const ut = next.usage_totals || { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0 };
      next.usage_totals = {
        input_tokens: (ut.input_tokens || 0) + Number(patch.usage_delta.input_tokens || 0),
        output_tokens: (ut.output_tokens || 0) + Number(patch.usage_delta.output_tokens || 0),
        cached_tokens: (ut.cached_tokens || 0) + Number(patch.usage_delta.cached_tokens || 0),
        total_tokens: (ut.total_tokens || 0) + Number(patch.usage_delta.total_tokens || 0),
      };
    }
    next.updated_at = nowIso();
    idx[pos] = next;
    saveIndex(idx);
    return next;
  }

  function appendEvent(sessionId, event) {
    const cid = cleanSessionId(sessionId);
    const meta = getSessionMeta(cid);
    if (!meta) return null;
    const rec = {
      id: newId('ev_'),
      seq: (meta.event_count || 0) + 1,
      ts: nowIso(),
      ...event,
    };
    fs.appendFileSync(sessionFile(cid), `${JSON.stringify(rec)}\n`, 'utf8');
    const metaPatch = { event_count: rec.seq };
    if (rec.type === 'user_msg') {
      metaPatch.turn_count = (meta.turn_count || 0) + 1;
      const cleanTxt = String(rec.content || '').replace(/\s+/g, ' ').trim();
      if (cleanTxt) {
        metaPatch.last_preview = cleanTxt.slice(0, 120);
        if (!meta.title || meta.title === '新对话') {
          metaPatch.title = cleanTxt.slice(0, 32);
        }
      }
    } else if (rec.type === 'assistant_turn') {
      if (rec.usage) metaPatch.usage_delta = rec.usage;
      const cleanTxt = String(rec.text || '').replace(/\s+/g, ' ').trim();
      if (cleanTxt) metaPatch.last_preview = cleanTxt.slice(0, 120);
    } else if (rec.type === 'compaction') {
      metaPatch.compaction_count = (meta.compaction_count || 0) + 1;
    }
    updateSessionMeta(cid, metaPatch);
    return rec;
  }

  function deleteSession(sessionId) {
    const cid = cleanSessionId(sessionId);
    if (!cid) return { ok: false, error: '无效会话 ID' };
    const idx = loadIndex();
    const next = idx.filter((s) => s.id !== cid);
    if (next.length === idx.length) return { ok: false, error: `会话不存在: ${cid}` };
    saveIndex(next);
    try { fs.unlinkSync(sessionFile(cid)); } catch { /* ignore */ }
    broadcast?.({ type: 'agent_sessions_updated', deleted_id: cid });
    return { ok: true, deleted: cid };
  }

  function forkSession(sessionId, { upToEventId = '', title = '' } = {}) {
    const srcMeta = getSessionMeta(sessionId);
    if (!srcMeta) return { ok: false, error: `源会话不存在: ${sessionId}` };
    const srcEvents = readEvents(sessionId);
    let sliced = srcEvents;
    if (upToEventId) {
      const cutIdx = srcEvents.findIndex((e) => e.id === upToEventId);
      if (cutIdx >= 0) sliced = srcEvents.slice(0, cutIdx + 1);
    }
    const forked = createSession({
      title: title || `${srcMeta.title} (分支)`,
      project_id: srcMeta.project_id,
      flow_id: srcMeta.flow_id,
      mode: srcMeta.mode,
      approval_policy: srcMeta.approval_policy,
      provider_id: srcMeta.provider_id,
      active_tool_groups: srcMeta.active_tool_groups,
    });
    if (sliced.length) {
      const content = `${sliced.map((e) => JSON.stringify(e)).join('\n')}\n`;
      fs.writeFileSync(sessionFile(forked.id), content, 'utf8');
      const turns = sliced.filter((e) => e.type === 'user_msg').length;
      const comps = sliced.filter((e) => e.type === 'compaction').length;
      const lastTxt = [...sliced].reverse().find((e) => e.content || e.text);
      updateSessionMeta(forked.id, {
        event_count: sliced.length,
        turn_count: turns,
        compaction_count: comps,
        last_preview: String(lastTxt?.text || lastTxt?.content || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      });
    }
    return { ok: true, session: getSessionMeta(forked.id) };
  }

  function loadCaptureBase64(captureName) {
    if (!storage?.CAPTURES_DIR || !captureName) return '';
    const safeName = path.basename(String(captureName));
    const fp = path.join(storage.CAPTURES_DIR, safeName);
    try {
      if (!fs.existsSync(fp)) return '';
      return fs.readFileSync(fp).toString('base64');
    } catch {
      return '';
    }
  }

  /**
   * Project the append-only event stream into model-ready messages with:
   * 1. Folding & Shadowing compaction support (latest compaction shadows older events)
   * 2. Rollback rewind support (events shadowed by conversation rewind are skipped)
   * 3. Visual context sliding-window eviction (keeps ONLY latest `maxInlineImages` screenshots inline!)
   * 4. Age-aware tool output truncation (keeps recent results rich, older ones concise)
   */
  function getActiveEventSlice(events) {
    // Apply any rollback rewind markers first (non-destructive shadowing)
    const active = [];
    for (const ev of events) {
      if (ev.type === 'rollback' && ev.rewind_to_event_id) {
        const cut = active.findIndex((x) => x.id === ev.rewind_to_event_id);
        if (cut >= 0) active.length = cut + 1;
        active.push(ev);
      } else {
        active.push(ev);
      }
    }
    // Find latest compaction event
    let lastCompIdx = -1;
    for (let i = active.length - 1; i >= 0; i -= 1) {
      if (active[i].type === 'compaction' && active[i].summary) {
        lastCompIdx = i;
        break;
      }
    }
    if (lastCompIdx < 0) return { compaction: null, slice: active };
    const comp = active[lastCompIdx];
    const cutId = comp.cut_event_id || '';
    const afterComp = active.slice(lastCompIdx + 1);
    let keptBeforeComp = [];
    if (cutId) {
      const cutPos = active.slice(0, lastCompIdx).findIndex((e) => e.id === cutId);
      if (cutPos >= 0) {
        keptBeforeComp = active.slice(cutPos + 1, lastCompIdx).filter((e) => e.type !== 'compaction');
      }
    }
    return { compaction: comp, slice: [...keptBeforeComp, ...afterComp] };
  }

  function buildModelMessages(events, {
    maxInlineImages = DEFAULT_MAX_INLINE_IMAGES,
    supportsVision = true,
  } = {}) {
    const { compaction, slice } = getActiveEventSlice(events || []);

    // Identify all image slots in chronological order; keep only the latest maxInlineImages
    const imageCoords = [];
    for (let ei = 0; ei < slice.length; ei += 1) {
      const ev = slice[ei];
      if ((ev.type === 'user_msg' || ev.type === 'tool_result') && Array.isArray(ev.images)) {
        for (let ii = 0; ii < ev.images.length; ii += 1) {
          if (ev.images[ii]?.capture_name) imageCoords.push(`${ei}:${ii}`);
        }
      }
    }
    const inlineSet = new Set(
      supportsVision && maxInlineImages > 0
        ? imageCoords.slice(-maxInlineImages)
        : [],
    );

    const messages = [];
    let inlineImageCount = 0;
    let evictedImageCount = 0;

    if (compaction?.summary) {
      messages.push({
        role: 'user',
        content: `【前期会话已折叠压缩（原始轨迹完整保留在磁盘）】\n以下是之前已完成工作的检查点摘要，请在此基础上继续：\n\n${compaction.summary}`,
      });
      messages.push({
        role: 'assistant',
        content: '已同步前期会话检查点，我将基于上述事实与进度继续推进。',
      });
    }

    const totalLen = slice.length;
    for (let ei = 0; ei < totalLen; ei += 1) {
      const ev = slice[ei];
      const isRecent = (totalLen - ei) <= 14;

      if (ev.type === 'user_msg') {
        const blocks = [{ type: 'text', text: String(ev.content || '') }];
        if (Array.isArray(ev.images) && ev.images.length) {
          ev.images.forEach((img, ii) => {
            const key = `${ei}:${ii}`;
            if (inlineSet.has(key)) {
              const b64 = loadCaptureBase64(img.capture_name);
              if (b64) {
                blocks.push({ type: 'image', mime: img.mime || 'image/jpeg', data: b64, caption: img.caption || img.capture_name });
                inlineImageCount += 1;
                return;
              }
            }
            evictedImageCount += 1;
            blocks.push({
              type: 'text',
              text: `[历史截图已自动归档以节省上下文：${img.capture_name || 'screenshot'}${img.caption ? ` · ${img.caption}` : ''}]`,
            });
          });
        }
        messages.push({
          role: 'user',
          content: blocks.length === 1 ? blocks[0].text : blocks,
        });
      } else if (ev.type === 'assistant_turn') {
        const msg = {
          role: 'assistant',
          content: String(ev.text || ''),
        };
        if (ev.thinking) msg.thinking = String(ev.thinking);
        if (Array.isArray(ev.tool_calls) && ev.tool_calls.length) {
          msg.tool_calls = ev.tool_calls;
        }
        messages.push(msg);

        // Protocol safety guard: if a previous turn was aborted mid-tool-batch, synthesize aborted tool results
        // for any missing tool_call_ids so OpenAI / Anthropic / Gemini never fail with HTTP 400 on resume.
        if (Array.isArray(ev.tool_calls) && ev.tool_calls.length) {
          const presentIds = new Set();
          for (let j = ei + 1; j < totalLen; j += 1) {
            const nxt = slice[j];
            if (nxt.type === 'tool_result') {
              if (nxt.tool_call_id) presentIds.add(nxt.tool_call_id);
            } else if (nxt.type === 'checkpoint') {
              continue;
            } else {
              break;
            }
          }
          const missingCalls = ev.tool_calls.filter((tc) => tc?.id && !presentIds.has(tc.id));
          if (missingCalls.length && presentIds.size === 0) {
            for (const tc of missingCalls) {
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: tc.name || 'tool',
                content: JSON.stringify({ ok: false, aborted: true, error: '上次工具调用被用户中止' }),
              });
            }
          } else if (missingCalls.length) {
            ev._missingToolCallsAfterBatch = missingCalls;
          }
        }
      } else if (ev.type === 'tool_result') {
        let text = smartTruncate(ev.text || '', isRecent ? 14000 : 2800);
        const inlineImgs = [];
        if (Array.isArray(ev.images) && ev.images.length) {
          const archivedNotes = [];
          ev.images.forEach((img, ii) => {
            const key = `${ei}:${ii}`;
            if (inlineSet.has(key)) {
              const b64 = loadCaptureBase64(img.capture_name);
              if (b64) {
                inlineImgs.push({ mime: img.mime || 'image/jpeg', data: b64, caption: img.caption || img.capture_name });
                inlineImageCount += 1;
                return;
              }
            }
            evictedImageCount += 1;
            archivedNotes.push(`${img.capture_name || 'screenshot'}${img.caption ? ` (${img.caption})` : ''}`);
          });
          if (archivedNotes.length) {
            text += `\n[历史工具截图已自动折叠以节省 Token：${archivedNotes.join('、')}；如需重看画面请重新调用截屏工具]`;
          }
        }
        messages.push({
          role: 'tool',
          tool_call_id: ev.tool_call_id || '',
          name: ev.name || 'tool',
          content: text,
          ...(inlineImgs.length ? { images: inlineImgs } : {}),
        });
        // Flush any missing sibling tool_calls if this is the last tool_result in the batch
        const nextEv = slice[ei + 1];
        if (!nextEv || (nextEv.type !== 'tool_result' && nextEv.type !== 'checkpoint')) {
          for (let back = ei - 1; back >= 0; back -= 1) {
            if (slice[back].type === 'assistant_turn') {
              if (Array.isArray(slice[back]._missingToolCallsAfterBatch)) {
                for (const tc of slice[back]._missingToolCallsAfterBatch) {
                  messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    name: tc.name || 'tool',
                    content: JSON.stringify({ ok: false, aborted: true, error: '上次工具调用被用户中止' }),
                  });
                }
                delete slice[back]._missingToolCallsAfterBatch;
              }
              break;
            }
            if (slice[back].type !== 'tool_result' && slice[back].type !== 'checkpoint') break;
          }
        }
      } else if (ev.type === 'rollback') {
        const restoredNames = (ev.restored_flows || []).map((f) => `${f.flow_name || f.flow_id}(${f.restored_snapshot_ts || '已恢复'})`).join('、');
        messages.push({
          role: 'user',
          content: `[系统通知：用户已执行检查点回滚，将任务流恢复至历史快照：${restoredNames || '无'}。请后续先 get_flow 确认最新状态后再继续修改。]`,
        });
      }
    }

    return {
      messages,
      stats: {
        active_events: slice.length,
        compacted: Boolean(compaction),
        inline_images: inlineImageCount,
        evicted_images: evictedImageCount,
      },
    };
  }

  function estimateContextUsage({ systemPrompt = '', toolSchemas = [], modelMessages = [] }) {
    const sysTokens = estimateTextTokens(systemPrompt);
    const toolTokens = estimateTextTokens(JSON.stringify(toolSchemas || []));
    let historyTokens = 0;
    let inlineImages = 0;
    for (const m of modelMessages || []) {
      if (typeof m.content === 'string') {
        historyTokens += estimateTextTokens(m.content);
      } else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === 'image') {
            inlineImages += 1;
            historyTokens += 1100;
          } else {
            historyTokens += estimateTextTokens(b?.text || '');
          }
        }
      }
      if (Array.isArray(m.images)) {
        inlineImages += m.images.length;
        historyTokens += m.images.length * 1100;
      }
      if (Array.isArray(m.tool_calls)) {
        historyTokens += estimateTextTokens(JSON.stringify(m.tool_calls));
      }
    }
    return {
      system: sysTokens,
      tools: toolTokens,
      history: historyTokens,
      inline_images: inlineImages,
      total: sysTokens + toolTokens + historyTokens,
    };
  }

  async function compactSession(sessionId, {
    llm,
    provider,
    keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS,
    signal = null,
  } = {}) {
    const meta = getSessionMeta(sessionId);
    if (!meta) return { ok: false, error: `会话不存在: ${sessionId}` };
    const events = readEvents(sessionId);
    const { compaction: prevComp, slice } = getActiveEventSlice(events);
    if (slice.length < 4) {
      return { ok: false, error: '当前会话内容较短，无需压缩' };
    }

    // Group slice into atomic turn units so we NEVER split between assistant_turn(tool_calls) and its tool_result!
    const units = [];
    for (const ev of slice) {
      if (ev.type === 'tool_result' && units.length > 0 && units[units.length - 1].events[0]?.type === 'assistant_turn') {
        units[units.length - 1].events.push(ev);
      } else if (ev.type === 'checkpoint') {
        if (units.length > 0) units[units.length - 1].events.push(ev);
        else units.push({ events: [ev], tokens: 0 });
      } else {
        units.push({ events: [ev], tokens: 0 });
      }
    }
    for (const u of units) {
      let t = 0;
      for (const e of u.events) {
        t += estimateTextTokens(e.content || e.text || '') + estimateTextTokens(JSON.stringify(e.tool_calls || ''));
        if (Array.isArray(e.images)) t += e.images.length * 400;
      }
      u.tokens = t;
    }

    // Walk backward to retain at least keepRecentTokens AND at least the last 2 units
    let keptTokens = 0;
    let keepFromUnit = units.length;
    for (let i = units.length - 1; i >= 0; i -= 1) {
      const keptCount = units.length - i;
      if (keptCount > 2 && keptTokens + units[i].tokens > keepRecentTokens) {
        break;
      }
      keptTokens += units[i].tokens;
      keepFromUnit = i;
    }
    if (keepFromUnit <= 0) {
      // Force folding first half if user explicitly requested compaction
      keepFromUnit = Math.max(1, Math.floor(units.length / 2));
    }

    const toFoldUnits = units.slice(0, keepFromUnit);
    const toFoldEvents = toFoldUnits.flatMap((u) => u.events);
    if (!toFoldEvents.length) {
      return { ok: false, error: '没有可折叠的早期对话轮次' };
    }
    const cutEvent = toFoldEvents[toFoldEvents.length - 1];
    const transcriptLines = [];
    if (prevComp?.summary) {
      transcriptLines.push(`[更早期检查点摘要]\n${prevComp.summary}`);
    }
    for (const ev of toFoldEvents) {
      if (ev.type === 'user_msg') {
        transcriptLines.push(`用户: ${smartTruncate(ev.content || '', 1800)}`);
      } else if (ev.type === 'assistant_turn') {
        const tcNames = (ev.tool_calls || []).map((c) => `${c.name}(${JSON.stringify(c.arguments || {}).slice(0, 120)})`).join(', ');
        transcriptLines.push(`助手: ${smartTruncate(ev.text || '', 1400)}${tcNames ? ` [调用工具: ${tcNames}]` : ''}`);
      } else if (ev.type === 'tool_result') {
        transcriptLines.push(`工具 ${ev.name} (${ev.ok ? 'OK' : 'FAIL'}): ${smartTruncate(ev.text || ev.error || '', 900)}`);
      }
    }

    const estBefore = toFoldUnits.reduce((s, u) => s + u.tokens, 0) + keptTokens;
    let summary = '';
    if (llm && provider && llm.providerReady(provider)) {
      const resp = await llm.chat(provider, [
        {
          role: 'system',
          content: '你是对话上下文压缩专家。请把以下自动化任务开发/调试对话浓缩为一份结构化中文检查点摘要（600~1200字），必须完整保留：① 用户的核心目标与红线约束；② 已确认的目标应用/游戏机制、关键坐标/OCR/素材文件名；③ 已创建或修改的任务流 ID/名称及关键改动；④ 已尝试但失败的坑点（避免重复踩坑）；⑤ 下一步待办。不要废话。',
        },
        { role: 'user', content: transcriptLines.join('\n\n').slice(0, 48000) },
      ], null, { temperature: 0.1, maxTokens: 1600, signal, timeoutMs: 60000 });
      if (resp && !resp.error && resp.text) {
        summary = String(resp.text).trim();
      }
    }
    if (!summary) {
      // Deterministic offline fallback summary if LLM unavailable or errored
      const userGoals = toFoldEvents.filter((e) => e.type === 'user_msg').map((e) => `- ${String(e.content || '').slice(0, 160)}`).slice(-5);
      const editedFlows = [...new Set(toFoldEvents.map((e) => e.flow_id).filter(Boolean))];
      summary = [
        '### 自动摘要（离线降级检查点）',
        userGoals.length ? `**历史需求：**\n${userGoals.join('\n')}` : '',
        editedFlows.length ? `**涉及任务流：** ${editedFlows.join(', ')}` : '',
        `**已折叠事件数：** ${toFoldEvents.length} 条`,
      ].filter(Boolean).join('\n\n');
    }

    const estAfter = estimateTextTokens(summary) + keptTokens;
    const compEv = appendEvent(sessionId, {
      type: 'compaction',
      cut_event_id: cutEvent.id,
      summary,
      compacted_count: toFoldEvents.length,
      est_tokens_before: estBefore,
      est_tokens_after: estAfter,
    });
    return { ok: true, compaction: compEv, est_tokens_before: estBefore, est_tokens_after: estAfter };
  }

  async function rollbackToCheckpoint(sessionId, checkpointId, { rewindConversation = false } = {}) {
    if (!storage) return { ok: false, error: '存储服务未就绪' };
    const meta = getSessionMeta(sessionId);
    if (!meta) return { ok: false, error: `会话不存在: ${sessionId}` };
    const events = readEvents(sessionId);
    const cpIdx = events.findIndex((e) => e.type === 'checkpoint' && e.checkpoint_id === checkpointId);
    if (cpIdx < 0) return { ok: false, error: `检查点不存在: ${checkpointId}` };

    // Collect earliest pre_snapshot_ts for every flow touched at or after this checkpoint
    const earliestByFlow = new Map();
    for (let i = cpIdx; i < events.length; i += 1) {
      const ev = events[i];
      if (ev.type !== 'checkpoint' || !Array.isArray(ev.flows)) continue;
      for (const f of ev.flows) {
        if (!f?.flow_id || earliestByFlow.has(f.flow_id)) continue;
        earliestByFlow.set(f.flow_id, f);
      }
    }

    const restored = [];
    const skipped = [];
    for (const [flowId, info] of earliestByFlow.entries()) {
      if (info.pre_snapshot_ts) {
        const res = await storage.restoreHistory(flowId, info.pre_snapshot_ts);
        if (res) {
          restored.push({ flow_id: flowId, flow_name: res.name || info.flow_name || flowId, restored_snapshot_ts: info.pre_snapshot_ts });
          broadcast?.({ type: 'flow_updated', flow_id: flowId, source: 'agent_rollback' });
        } else {
          skipped.push({ flow_id: flowId, reason: `快照 ${info.pre_snapshot_ts} 已不存在` });
        }
      } else if (info.existed === false) {
        skipped.push({ flow_id: flowId, reason: '该流程为本次新创建，未自动删除以防误丢（如需删除请手动操作）' });
      }
    }

    let rewindEventId = '';
    if (rewindConversation) {
      // Find the user_msg immediately preceding this checkpoint's turn
      const cpTurnId = events[cpIdx].turn_id || '';
      for (let i = cpIdx - 1; i >= 0; i -= 1) {
        if (events[i].type === 'user_msg' && (!cpTurnId || i < cpIdx)) {
          rewindEventId = i > 0 ? events[i - 1].id : '';
          break;
        }
      }
    }

    const rbEv = appendEvent(sessionId, {
      type: 'rollback',
      target_checkpoint_id: checkpointId,
      restored_flows: restored,
      skipped_flows: skipped,
      ...(rewindEventId ? { rewind_to_event_id: rewindEventId } : {}),
    });
    if (restored.length) broadcast?.({ type: 'library_updated' });
    return { ok: true, rollback: rbEv, restored_flows: restored, skipped_flows: skipped };
  }

  return {
    SESSIONS_DIR,
    listSessions,
    getSessionMeta,
    readEvents,
    createSession,
    updateSessionMeta,
    appendEvent,
    deleteSession,
    forkSession,
    getActiveEventSlice,
    buildModelMessages,
    estimateContextUsage,
    compactSession,
    rollbackToCheckpoint,
  };
}

module.exports = {
  DEFAULT_MAX_INLINE_IMAGES,
  DEFAULT_KEEP_RECENT_TOKENS,
  estimateTextTokens,
  smartTruncate,
  createAgentSessionStore,
};
