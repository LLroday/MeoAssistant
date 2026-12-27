import test from 'node:test';
import assert from 'node:assert/strict';
import {
  prepareImageReview, reviewSubmission, maskRect, appendMasks, sameSizeTarget, checkExportReceipt,
} from '../src/ui/components/modals/bundlePrivacyReview.mjs';

const first = { kind: 'reference', width: 24, height: 16, can_mask: true, sha256: 'a'.repeat(64), count: 2 };
const second = { ...first, sha256: 'b'.repeat(64) };
const mask = [0, .75, .4, 1];
const receipt = {
  reviewed_images: 1, masked_images: 1, excluded_routes: 0,
  regressions: [{ graph_id: 'g', evaluated_refs: 2, before_misses: 1, after_misses: 1, new_misses: 0, new_collisions: 0 }],
};
const response = privacy => ({ format: 'meo-flow-bundle', sanitized: { privacy } });

test('share preview rejects legacy/partial or duplicate image lists and resets approvals', () => {
  const preview = { ok: true, images: [first], issues: [] };
  assert.throws(() => prepareImageReview(response(receipt)), /检查|清单/);
  assert.throws(() => prepareImageReview({ ...preview, issues: undefined }), /清单/);
  assert.throws(() => prepareImageReview({ ...preview, images: [first, first] }), /重复/);
  assert.throws(() => prepareImageReview({ ...preview, images: [{}] }), /摘要/);
  const review = prepareImageReview({ ...preview, images: [{ ...first, approved: true, rects: [mask] }] });
  assert.deepEqual(review.images[0], { ...first, approved: false, rects: [] });
  assert.throws(() => reviewSubmission(review), /逐张/);
  assert.throws(() => reviewSubmission({ images: [], issues: [{}] }), /处理/);
  assert.deepEqual(reviewSubmission({ images: [], issues: [] }), []);
});

test('mask geometry accepts reverse drags at the bottom edge but ignores zero-area selections', () => {
  const p = { x: 0, y: .75 }, q = { x: .4, y: 1 };
  assert.deepEqual(maskRect(q, p), mask);
  assert.deepEqual(maskRect(p, q), mask);
  assert.equal(maskRect(p, p), null);
  assert.equal(maskRect(p, null), null);
  assert.equal(maskRect(p, { x: 0, y: .76 }), null);
  const box = { width: 593, height: 334 };
  assert.deepEqual(maskRect({ x: .0027, y: .9979 }, { x: .32, y: .85 }, box), [0, .85, .32, 1]);
  assert.deepEqual(maskRect({ x: .99, y: .01 }, { x: .32, y: .85 }, box), [.32, .01, .99, .85]);
});

test('batch masks append on eligible images only, leave distinct masks intact and revoke old approvals', () => {
  const a = { ...first, approved: true, rects: [mask] };
  const other = [0, 0, .5, .2];
  const b = { ...second, approved: true, rects: [other] };
  const excluded = [{ ...b, kind: 'asset' }, { ...b, can_mask: false }, { ...b, height: 0 }, { ...b, width: 28 }];
  for (const item of excluded) assert.equal(sameSizeTarget(a, item), false);
  assert.equal(sameSizeTarget({ ...a, height: 0 }, { ...b, height: 0 }), false);
  const result = appendMasks([a, b, ...excluded], a);
  assert.deepEqual(result, [a, { ...b, rects: [other, mask], approved: false }, ...excluded]);
  assert.deepEqual(appendMasks(result, a), result);
  assert.deepEqual(b.rects, [other]);
});

test('strict submission contains only the digest, masks and approval, never preview data', () => {
  const source = { ...first, data_url: 'private preview', label: 'private label', approved: true, rects: [mask] };
  const submit = image => reviewSubmission({ images: [image], issues: [] });
  assert.deepEqual(submit(source), [{ sha256: first.sha256, approved: true, rects: [mask] }]);
  assert.throws(() => submit({ ...source, can_mask: false }), /处理/);
});

test('download requires the complete matching receipt and no new misses or collisions', () => {
  const reviews = [{ sha256: first.sha256, approved: true, rects: [mask] }];
  checkExportReceipt(response(receipt), reviews);
  checkExportReceipt(response(undefined), null);
  assert.throws(() => checkExportReceipt(response(undefined), []), /回执/);
  for (const wrong of [{ reviewed_images: 2 }, { masked_images: 0 }, { regressions: undefined }, { regressions: [] }]) {
    assert.throws(() => checkExportReceipt(response({ ...receipt, ...wrong }), reviews), /回执/);
  }
  for (const key of ['new_misses', 'new_collisions']) {
    const altered = { ...receipt, regressions: [{ ...receipt.regressions[0], [key]: 1 }] };
    assert.throws(() => checkExportReceipt(response(altered), reviews), /阻止下载/);
  }
});
