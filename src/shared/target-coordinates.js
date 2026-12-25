'use strict';

// Parse one coherent target coordinate system for DSL, tools, validation and
// offline projection. Both zeros explicitly clear an existing reference.
function updateCoordinates(target, values = {}) {
  const nested = values.target && typeof values.target === 'object' ? values.target : {};
  const get = key => values[key] === undefined ? nested[key] : values[key];
  const rw = get('reference_width'), rh = get('reference_height');
  const fit = get('coord_fit'), inset = get('coord_inset');
  if ([rw, rh, fit, inset].every(v => v === undefined)) return false;
  if (rw !== undefined || rh !== undefined) {
    const width = Number(rw ?? target.reference_width), height = Number(rh ?? target.reference_height);
    if (width === 0 && height === 0) {
      delete target.reference_width;
      delete target.reference_height;
    } else {
      if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
        throw new Error('target.reference_width 与 reference_height 须同时为正整数，或同时设为 0 清除');
      }
      target.reference_width = width;
      target.reference_height = height;
    }
  }
  if (fit !== undefined) {
    if (!['stretch', 'contain'].includes(fit)) throw new Error('target.coord_fit 仅支持 stretch / contain');
    target.coord_fit = fit;
  }
  if (inset !== undefined) {
    if (!inset || typeof inset !== 'object' || Array.isArray(inset) ||
      Object.entries(inset).some(([k, v]) => !['left', 'top', 'right', 'bottom'].includes(k) || !Number.isFinite(v) || v < 0)) {
      throw new Error('target.coord_inset 仅接受 left / top / right / bottom 非负像素值');
    }
    target.coord_inset = { ...inset };
  }
  return true;
}

function coordinatesFor(values) {
  const target = {};
  updateCoordinates(target, values);
  return target;
}

module.exports = { updateCoordinates, coordinatesFor };
