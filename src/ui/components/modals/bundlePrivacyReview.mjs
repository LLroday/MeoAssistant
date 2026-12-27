// Each approval is bound to a content digest, never an index or a file name.
export function prepareImageReview(response) {
  if (!response?.ok || !Array.isArray(response.images) || !Array.isArray(response.issues)) {
    throw new Error('未收到完整的审查清单。请核对引擎版本后重试。');
  }
  const seen = new Set();
  const images = response.images.map(item => {
    if (!/^[a-f0-9]{64}$/i.test(item?.sha256) || seen.has(item.sha256)) {
      throw new Error('图片摘要无效或重复，请重新检查。');
    }
    seen.add(item.sha256);
    return { ...item, rects: [], approved: false };
  });
  return { images, issues: response.issues, summary: response.summary || {} };
}

export function reviewSubmission({ images, issues }) {
  if (issues.length || images.some(image => !image.approved || (!image.can_mask && image.rects.length))) {
    throw new Error('请先处理检查问题并逐张确认图片。');
  }
  return images.map(({ sha256, rects }) => ({ sha256, rects, approved: true }));
}

export function checkExportReceipt(bundle, reviews) {
  if (bundle?.format !== 'meo-flow-bundle') throw new Error('未收到有效的任务包，请重试。');
  if (!reviews) return;
  const receipt = bundle.sanitized?.privacy;
  if (receipt?.reviewed_images !== reviews.length ||
      receipt.masked_images !== reviews.filter(item => item.rects.length).length ||
      !Array.isArray(receipt.regressions) ||
      (receipt.masked_images > 0 && !receipt.regressions.length)) {
    throw new Error('导出回执与图片检查清单不符，已阻止下载。');
  }
  if (receipt.regressions.some(item => !(item.evaluated_refs > 0) || item.new_misses !== 0 || item.new_collisions !== 0)) {
    throw new Error('遮挡后出现新的识别问题，已阻止下载。请调整遮挡区域。');
  }
}

export function maskRect(a, b, box) {
  if (!a || !b || a.x === b.x || a.y === b.y) return null;
  // A one-pixel pointer error in a scaled preview can leave several source
  // rows visible. Snap outwards only, and draw the final extent in the UI.
  const x = box?.width ? 2 / box.width : 0;
  const y = box?.height ? 2 / box.height : 0;
  const left = Math.min(a.x, b.x), top = Math.min(a.y, b.y);
  const right = Math.max(a.x, b.x), bottom = Math.max(a.y, b.y);
  return [left <= x ? 0 : left, top <= y ? 0 : top, right >= 1 - x ? 1 : right, bottom >= 1 - y ? 1 : bottom];
}

export function sameSizeTarget(from, to) {
  return from.can_mask && to.can_mask && from.kind === to.kind && from.sha256 !== to.sha256 &&
    from.width > 0 && from.height > 0 && from.width === to.width && from.height === to.height;
}

// Append rather than replacing unrelated masks. Edits always require fresh approval.
export function appendMasks(images, source) {
  return images.map(item => {
    if (!sameSizeTarget(source, item)) return item;
    const rects = [...item.rects];
    for (const rect of source.rects) {
      if (!rects.some(r => r.every((v, i) => v === rect[i]))) rects.push(rect);
    }
    return rects.length === item.rects.length ? item : { ...item, rects, approved: false };
  });
}
