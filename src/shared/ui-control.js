'use strict';

const selectorKeys = ['automationId', 'name', 'controlType'];

function matchesSelector(control, selector) {
  return selectorKeys.every(key => !selector[key] || control[key] === selector[key]);
}

function selectUiControl(controls, selector) {
  if (selectorKeys.some(k => selector[k] != null && (typeof selector[k] !== 'string' || selector[k].length > 128))) {
    throw new Error('控件属性应为最长 128 字的字符串');
  }
  if (!selector.automationId?.trim() && !selector.name?.trim()) throw new Error('至少填写 automationId 或 name');
  const selected = controls.filter(control => matchesSelector(control, selector));
  if (selected.length !== 1) return { found: false, matchCount: selected.length };
  const { x, y, width, height } = selected[0];
  return { found: true, matchCount: 1, x, y, width, height };
}

// Prefer a stable identifier. A visible name should be persisted only when
// needed to disambiguate the selected element.
function selectorForControl(controls, control) {
  const selector = { automationId: control.automationId || '', name: '', controlType: control.controlType };
  if (!selector.automationId.trim() || controls.filter(c => matchesSelector(c, selector)).length !== 1) {
    selector.name = control.name || '';
  }
  if (!selector.name.trim() && !selector.automationId.trim()) return null;
  return controls.filter(c => matchesSelector(c, selector)).length === 1 ? selector : null;
}

module.exports = { selectUiControl, selectorForControl };
