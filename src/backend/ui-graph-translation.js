'use strict';

const { inspectChecks } = require('../shared/scan-contract');

const predicates = screen => ['all', 'any', 'not'].flatMap(group =>
  (screen.detect?.[group] || []).map((pred, i) => ({ pred, path: screen.id + '.detect.' + group + '[' + i + ']' })));

// Shift in the graph's reference space. Automatic viewport scaling stays with the
// existing graph adapter. No clipping: both source and result must be valid.
function translateUiGraph(graph, { targets, dx, dy, include_actions: moveActions = true }) {
  if (![dx, dy].every(Number.isSafeInteger) || (!dx && !dy)) throw new Error('请设置整数平移量，不能同时为零');
  if (typeof moveActions !== 'boolean') throw new Error('include_actions 需要布尔值');
  if (!Array.isArray(targets) || !targets.length || targets.length > 12) throw new Error('请选择 1–12 个界面及其新版参考图');
  const ids = new Set(), next = structuredClone(graph), changes = [], warnings = [];
  for (const item of targets) {
    if (!item || Object.keys(item).some(k => !['screen_id', 'ref_id'].includes(k)) ||
      !Object.hasOwn(next.screens, item.screen_id) || typeof item.screen_id !== 'string') throw new Error('请提供有效 screen_id');
    if (ids.has(item.screen_id)) throw new Error('界面选择重复 ' + item.screen_id);
    ids.add(item.screen_id);
    const refs = next.screens[item.screen_id].refs.filter(ref => ref.id === item.ref_id);
    if (refs.length !== 1) throw new Error(item.screen_id + ' 缺少唯一的新参考图 ref_id');
  }
  const point = (x, y, label, w = 1, h = 1) => {
    const valid = (a, b) => a >= 0 && b >= 0 && (a + w) <= graph.reference_width && (b + h) <= graph.reference_height;
    if (![x, y, w, h].every(Number.isSafeInteger) || w < 1 || h < 1 || !valid(x, y) || !valid(x + dx, y + dy)) {
      throw new Error(label + ' 坐标无效或平移后越界');
    }
    return [x + dx, y + dy];
  };
  const change = (path, from, to) => { changes.push({ path, from, to }); return to; };
  function shiftRegion(item, label) {
    if (!item.region) {
      warnings.push(label + ' 未设区域，保留全图检测');
      return false;
    }
    const coords = item.region.trim().split(/[,;\s]+/).map(Number);
    if (coords.length !== 4) throw new Error(label + ' 的区域需为 x,y,w,h');
    const [x, y, w, h] = coords;
    item.region = change(label + '.region', item.region, [...point(x, y, label, w, h), w, h].join(','));
    return true;
  }
  function shiftPixels(pred, label) {
    const errors = inspectChecks([pred]);
    if (errors.length) throw new Error(label + ' ' + errors.join('，'));
    const result = pred.points.split(/[;\r\n]+/).map(s => s.trim()).filter(Boolean).map(s => {
      if (s.startsWith('#')) return s;
      const [x, y, ...color] = s.split(/[,\s]+/);
      return [...point(Number(x), Number(y), label), ...color].join(',');
    });
    pred.points = change(label + '.points', pred.points, result.join('\n'));
  }
  function shiftAction(action, label) {
    if (!action) return;
    const shiftPair = (a, b) => {
      const before = [action[a], action[b]];
      [action[a], action[b]] = change(label + '.' + a + ',' + b, before, point(...before, label));
    };
    switch (action.kind) {
      case 'sequence': action.steps.forEach((step, i) => shiftAction(step, label + '.steps[' + i + ']')); break;
      case 'drag_swipe': shiftPair('x1', 'y1'); shiftPair('x2', 'y2'); break;
      case 'scroll': case 'long_press': case 'click': case 'double_click': shiftPair('x', 'y'); break;
      case 'find_and_click':
        shiftRegion(action, label);
        if (action.offsetX || action.offsetY) warnings.push(label + ' 的相对偏移不变，实际点击位置需人工核对');
        break;
      case 'key': case 'combo': case 'wait': break;
      default: throw new Error(label + ' 不支持自动变换 ' + action.kind);
    }
  }

  const anchors = new Set();
  for (const id of ids) {
    const screen = next.screens[id];
    let moved = false;
    for (const { pred, path } of predicates(screen)) {
      if (pred.kind === 'cursor_state') {
        if (pred.expectShowing !== undefined) throw new Error(path + ' 参考图不支持独立判定系统光标可见性');
        warnings.push(path + ' 仅按图像附带的指针锁定元数据判断');
      } else if (pred.kind === 'ocr_anchor') {
        const anchor = next.shared_anchors[pred.anchor];
        if (anchor?.kind !== 'ocr' || !anchor.region) throw new Error(path + ' 缺少带有效区域的共享 OCR 锚点');
        if (!anchors.has(pred.anchor)) {
          for (const other of Object.values(next.screens)) {
            if (!ids.has(other.id) && predicates(other).some(p => p.pred.kind === 'ocr_anchor' && p.pred.anchor === pred.anchor)) {
              throw new Error('共享锚点 ' + pred.anchor + ' 还被未选界面 ' + other.id + ' 使用，请一并选择或拆分锚点');
            }
          }
          shiftRegion(anchor, 'shared_anchors.' + pred.anchor);
          anchors.add(pred.anchor);
        }
        moved = true;
      } else if (pred.kind === 'pixels') {
        shiftPixels(pred, path);
        moved = true;
      } else if (['color_ratio', 'hsv_ratio', 'bar_fill', 'ocr', 'template'].includes(pred.kind)) {
        if (shiftRegion(pred, path)) moved = true;
      } else throw new Error(path + ' 不支持平移 ' + pred.kind);
    }
    if (!moved) throw new Error(id + ' 缺少可平移的像素、锚点或识别区域');
    screen.verification = 'draft';
    if (moveActions) shiftAction(screen.dismiss, id + '.dismiss');
  }
  if (moveActions) {
    for (const edge of next.edges) {
      if (!ids.has(edge.from)) continue;
      const count = changes.length;
      shiftAction(edge.action, 'edges.' + edge.id + '.action');
      if (changes.length > count) {
        edge.verification = 'draft';
        delete edge.stats;
      }
    }
  } else warnings.push('仅移动了识别条件。关闭动作和关联出边的操作坐标未移动');
  return { candidate: next, changes, warnings };
}

module.exports = { translateUiGraph };
