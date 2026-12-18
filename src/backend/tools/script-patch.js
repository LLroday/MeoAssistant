'use strict';

/**
 * Pure, atomic line-sliced script reader & surgical search-and-replace patcher
 * for large MeoScript flows (P0: eliminates full-script rewrite truncation).
 */

function splitLines(script) {
  return String(script || '').split(/\r?\n/);
}

function buildOutline(lines) {
  const items = [];
  const fnRe = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/;
  const constFnRe = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
  const sectionRe = /^\s*\/\/\s*(?:={2,}|-{3,}|【[^】]+】|Step\s+\d+|Stage\s+\d+|Section\s+\d+)/i;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const mFn = fnRe.exec(line);
    if (mFn) {
      items.push({ line: i + 1, kind: 'function', name: mFn[1], signature: line.trim().slice(0, 120) });
      continue;
    }
    const mConst = constFnRe.exec(line);
    if (mConst) {
      items.push({ line: i + 1, kind: 'arrow_fn', name: mConst[1], signature: line.trim().slice(0, 120) });
      continue;
    }
    if (sectionRe.test(line)) {
      items.push({ line: i + 1, kind: 'section', name: line.trim().slice(0, 100) });
    }
  }
  return items;
}

function readFlowScriptSlice(script, opts = {}) {
  const raw = String(script || '');
  const lines = splitLines(raw);
  const totalLines = lines.length;
  const totalChars = raw.length;

  if (opts.outline_only) {
    return {
      ok: true,
      total_lines: totalLines,
      total_chars: totalChars,
      outline: buildOutline(lines),
    };
  }

  const searchStr = String(opts.search || '').trim();
  if (searchStr) {
    const ctxLines = Math.max(0, Math.min(10, Math.trunc(Number(opts.context_lines ?? 2))));
    const maxMatches = Math.max(1, Math.min(40, Math.trunc(Number(opts.max_matches ?? 20))));
    let matcher = null;
    const regLike = /^\/(.+)\/([gimsuy]*)$/.exec(searchStr);
    if (regLike) {
      try {
        matcher = new RegExp(regLike[1], regLike[2].replace(/g/g, ''));
      } catch (e) {
        return { ok: false, error: `search 正则无效：${e.message || e}` };
      }
    }
    const lowQuery = searchStr.toLowerCase();
    const matches = [];
    for (let i = 0; i < totalLines; i += 1) {
      const hit = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(lowQuery);
      if (!hit) continue;
      if (matches.length < maxMatches) {
        const from = Math.max(0, i - ctxLines);
        const to = Math.min(totalLines - 1, i + ctxLines);
        const snippet = [];
        for (let k = from; k <= to; k += 1) {
          snippet.push(`${String(k + 1).padStart(4, ' ')}${k === i ? ' > ' : ' | '}${lines[k]}`);
        }
        matches.push({ line: i + 1, text: lines[i].trim(), snippet: snippet.join('\n') });
      }
    }
    return {
      ok: true,
      total_lines: totalLines,
      total_chars: totalChars,
      search: searchStr,
      match_count: matches.length,
      matches,
    };
  }

  const startLine = Math.max(1, Math.min(totalLines || 1, Math.trunc(Number(opts.start_line || 1))));
  const requestedEnd = opts.end_line ? Math.trunc(Number(opts.end_line)) : (startLine + 199);
  const endLine = Math.max(startLine, Math.min(totalLines, startLine + 399, requestedEnd));
  const numbered = [];
  for (let i = startLine - 1; i < endLine; i += 1) {
    numbered.push(`${String(i + 1).padStart(4, ' ')} | ${lines[i]}`);
  }
  return {
    ok: true,
    total_lines: totalLines,
    total_chars: totalChars,
    start_line: startLine,
    end_line: endLine,
    has_more: endLine < totalLines,
    content: numbered.join('\n'),
  };
}

function offsetToLine(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Atomically apply one or more exact search-and-replace edits to a script.
 * Fails loud on missing target, ambiguous multi-match (unless replace_all=true),
 * or overlapping edit spans. Normalizes CRLF transparently while preserving original EOL.
 */
function applyScriptEdits(originalScript, edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: 'edits 必须为非空数组，每项包含 { target, replacement, replace_all? }' };
  }
  if (edits.length > 30) {
    return { ok: false, error: `单次最多提交 30 处局部修改，当前 ${edits.length} 处` };
  }

  const raw = String(originalScript || '');
  const usesCrlf = raw.includes('\r\n');
  const norm = raw.replace(/\r\n/g, '\n');

  const spans = [];
  const errors = [];

  for (let idx = 0; idx < edits.length; idx += 1) {
    const ed = edits[idx];
    if (!ed || typeof ed !== 'object') {
      errors.push(`edits[${idx}] 必须是对象`);
      continue;
    }
    const target = String(ed.target ?? '').replace(/\r\n/g, '\n');
    const replacement = String(ed.replacement ?? '').replace(/\r\n/g, '\n');
    const replaceAll = Boolean(ed.replace_all);

    if (!target) {
      errors.push(`edits[${idx}].target 不能为空字符串`);
      continue;
    }

    const foundOffsets = [];
    let pos = norm.indexOf(target, 0);
    while (pos >= 0) {
      foundOffsets.push(pos);
      pos = norm.indexOf(target, pos + target.length);
    }

    if (foundOffsets.length === 0) {
      const firstLine = target.split('\n')[0].trim();
      let hint = '';
      if (firstLine.length >= 6) {
        const nearPos = norm.indexOf(firstLine);
        if (nearPos >= 0) {
          hint = `（提示：首行片段出现在第 ${offsetToLine(norm, nearPos)} 行附近，请先用 read_flow_script 核对精确缩进与上下文）`;
        }
      }
      errors.push(`edits[${idx}] 未找到匹配的 target${hint}`);
      continue;
    }

    if (foundOffsets.length > 1 && !replaceAll) {
      const hitLines = foundOffsets.slice(0, 8).map((o) => offsetToLine(norm, o)).join(', ');
      errors.push(`edits[${idx}] 的 target 共匹配到 ${foundOffsets.length} 处（第 ${hitLines} 行），请补充前后 1~2 行上下文使其唯一，或显式传 replace_all: true`);
      continue;
    }

    for (const start of foundOffsets) {
      spans.push({
        editIndex: idx,
        start,
        end: start + target.length,
        line: offsetToLine(norm, start),
        replacement,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: `局部补丁校验失败（原子回退，未修改原脚本）：\n- ${errors.join('\n- ')}`, errors };
  }

  // Check overlapping spans before mutating anything
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i].start < spans[i - 1].end) {
      return {
        ok: false,
        error: `edits[${spans[i - 1].editIndex}]（第 ${spans[i - 1].line} 行）与 edits[${spans[i].editIndex}]（第 ${spans[i].line} 行）目标区间重叠，请合并为同一条 edit`,
      };
    }
  }

  // Apply in reverse offset order
  let nextNorm = norm;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const sp = spans[i];
    nextNorm = nextNorm.slice(0, sp.start) + sp.replacement + nextNorm.slice(sp.end);
  }

  const nextScript = usesCrlf ? nextNorm.replace(/\n/g, '\r\n') : nextNorm;
  return {
    ok: true,
    script: nextScript,
    applied_edits: spans.length,
    changed: nextScript !== raw,
    total_lines: splitLines(nextScript).length,
    touched_lines: spans.map((s) => s.line),
  };
}

module.exports = {
  readFlowScriptSlice,
  applyScriptEdits,
  buildOutline,
};
