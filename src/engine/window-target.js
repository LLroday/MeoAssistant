'use strict';

const { NodeError, isStopError } = require('./primitives');

// Re-check identity after focusing/resizing and before input. A failed refresh
// must never recover the stale coordinates of the very window it just lost.
async function refreshWindow(ctx, target) {
  ctx.checkStop();
  const hwnd = target?.hwnd;
  if (!hwnd) throw new NodeError('缺少目标窗口句柄');
  try {
    const info = typeof ctx.host.windowInfo === 'function'
      ? await ctx.host.windowInfo(hwnd)
      : await ctx.host.findWindow({ hwnd });
    ctx.checkStop();
    if (!info || Number(info.hwnd) !== Number(hwnd) ||
        (info.pid && target.pid && Number(info.pid) !== Number(target.pid))) {
      throw new NodeError('目标窗口已失效或被替换');
    }
    return info;
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.checkStop();
    if (Number(ctx.window?.hwnd) === Number(hwnd)) {
      const title = ctx.windowTitle();
      ctx.clearTargetWindow();
      ctx.targetWindowTitle ||= title;
      ctx.lostBinding = true;
    }
    throw new NodeError('目标窗口刷新失败，已取消本次操作：' + e.message);
  }
}

// The admission lookup and all execution contexts must resolve the same title.
// A deliberately empty title is the only way to opt into the foreground default.
function resolveWindowTitleExpr(rawTitle, vars = {}, opts = {}, params = {}) {
  const { isExpr, unescapeExpr, exprSource, evaluate } = require('../shared/expr');
  const { renderTemplate } = require('../shared/util');
  const source = String(rawTitle || '').trim();
  if (!source) return '';
  let title;
  try {
    if (isExpr(source)) title = evaluate(exprSource(source), { ...vars, vars, opt: opts, param: params });
    else title = source.includes('{') ? renderTemplate(source, vars, opts, params) : unescapeExpr(source);
  } catch (error) {
    if (isStopError(error)) throw error;
    throw new NodeError('目标窗口标题解析失败：' + error.message);
  }
  const result = String(title ?? '').trim();
  if (!result || /\{(?:opt\.|param\.|=)[^}]+\}/.test(result)) {
    throw new NodeError('目标窗口标题未解析，请检查表达式和参数');
  }
  return result;
}

module.exports = { refreshWindow, resolveWindowTitleExpr };
