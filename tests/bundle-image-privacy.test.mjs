import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { maskBundleImage, getImageDimensions, applyBundleImageMasks, compareGraphEvaluation } =
  require('../src/backend/bundle-image-privacy');
const { pngChunk } = require('../src/backend/bundle-image-privacy-png');
const { practicePng } = require('../src/backend/demo-practice');
const { StopRun } = require('../src/engine/primitives');
const digest = b => createHash('sha256').update(b).digest('hex');
const rects = [[0, 0, 0.1, 0.1]];
const img = practicePng(1);
const sha256 = digest(Buffer.from(img, 'base64'));
const masks = [{ sha256, rects }];

function fixture(id = 'editor') {
  return {
    graph: { id, screens: { pane: { refs: [{ id: 'a', file: 'a.png' }, { id: 'b', file: 'b.png' }] } } },
    ref_files: { 'a.png': img, 'b.png': img },
  };
}

function matrix(left, right) {
  return {
    structural: { ok: true },
    offline_eval: {
      complete: true, requested: true, planned_refs: 2, evaluated_refs: 2, invalid_refs: 0,
      matrix: [left, right].map((matched_screens, i) => ({
        status: 'evaluated', expected_screen: 'pane', ref_id: i ? 'b' : 'a',
        matched_screens, winner: matched_screens[0] || 'unknown', self_hit: matched_screens.includes('pane'),
      })),
    },
  };
}

test('PNG masks, including last row and column, replace alpha and remove comments without altering filtered rows', () => {
  // Five scanline filter types, same input pixel in all columns and rows.
  const rgba = [20, 46, 78, 5], zero = [0, 0, 0, 0];
  const header = Buffer.from([0,0,0,2,0,0,0,5,8,6,0,0,0]);
  const raw = Buffer.from([0,...rgba,...rgba,1,...rgba,...zero,2,...zero,...zero,
    3,...rgba.map(n=>Math.ceil(n/2)),...zero,4,...zero,...zero]);
  const input = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), pngChunk('IHDR',header),
    pngChunk('tEXt',Buffer.from('private')), pngChunk('IDAT',deflateSync(raw)), pngChunk('IEND',Buffer.alloc(0))]);
  const output = maskBundleImage(input, [[0,0,0.1,0.1],[0.9,0.99,1,1]]);
  assert.deepEqual(getImageDimensions(output), { width: 2, height: 5 });
  assert.equal(output.includes(Buffer.from('private')), false);
  const pixels = inflateSync(output.subarray(41, 41 + output.readUInt32BE(33)));
  const grey = [128,128,128,255];
  assert.deepEqual(pixels, Buffer.from([0,...grey,...rgba,0,...rgba,...rgba,0,...rgba,...rgba,0,...rgba,...rgba,0,...rgba,...grey]));
  input[30] ^= 1;
  assert.throws(() => maskBundleImage(input, rects), /PNG/);
});

function jpeg() {
  // Single 16x16 MCU with one nonzero differential DC, all AC end-of-block.
  // DC table: 0 => size 0, 10 => size 1. AC: 0 => EOB.
  const segment = (kind, bytes) => Buffer.from([255, kind, 0, bytes.length+2, ...bytes]);
  return Buffer.concat([
    Buffer.from([255,216]), segment(254, [...Buffer.from('private')]),
    segment(219, [0,...Array(64).fill(1)]),
    segment(192, [8,0,16,0,16,3,1,34,0,2,17,0,3,17,0]),
    segment(196, [0,1,1,...Array(14).fill(0),0,1,16,1,...Array(15).fill(0),0]),
    segment(218, [3,1,0,2,0,3,0,0,63,0]),
    Buffer.from([0xa0,0x03,255,217]),
  ]);
}

test('JPEG fully replaces covered MCU coefficients and refuses unsupported or incomplete encoding', () => {
  const input = jpeg();
  const output = maskBundleImage(input, [[0.99,0.99,1,1]]);
  assert.deepEqual(output.subarray(-4), Buffer.from([0,15,255,217]));
  assert.equal(output.includes(Buffer.from('private')), false);
  assert.deepEqual(maskBundleImage(output, rects), output);
  assert.throws(() => maskBundleImage(input.subarray(0,-1),rects), /JPEG/);
  input[3] = 225;
  assert.throws(() => maskBundleImage(input, rects), /JPEG/);
});

test('bad rectangles, missing or orphan references, reused templates and stale plans fail closed', async () => {
  for (const bad of [[], [[0,0,0,1]], [[0,0,2,1]], [[0,0,NaN,1]], [[0,0,1,1,0]], [[0,0,1,'1']]]) {
    assert.throws(() => maskBundleImage(jpeg(), bad), /矩形/);
  }
  const bundle = { ui_graphs: [fixture()] };
  const runner = { validateUiGraph: () => assert.fail('No evaluation until inventory passes') };
  await assert.rejects(applyBundleImageMasks(bundle, masks), /评测服务/);
  await assert.rejects(applyBundleImageMasks(bundle, [...masks,...masks], { runner }), /重复/);
  await assert.rejects(applyBundleImageMasks(bundle, [{ sha256: '0'.repeat(64), rects }], { runner }), /丢失/);
  await assert.rejects(applyBundleImageMasks({ ...bundle, assets:[{ base64:img }] }, masks, { runner }), /拆分/);
  await assert.rejects(applyBundleImageMasks({ ...bundle, data_files:[{ encoding:'base64',content:img }] }, masks, { runner }), /拆分/);
  const refs = bundle.ui_graphs[0].ref_files;
  delete refs['b.png'];
  await assert.rejects(applyBundleImageMasks(bundle, masks, { runner }), /缺失/);
  refs['other.png'] = img;
  await assert.rejects(applyBundleImageMasks(bundle, masks, { runner }), /缺图/);
});

test('per-ref detector comparison detects swapped errors even at equal total recall and confusion', () => {
  const baseline = matrix(['pane','x'], []);
  const candidate = matrix([], ['pane','x']);
  const result = compareGraphEvaluation(baseline, candidate);
  assert.equal(result.before_misses, 1);
  assert.equal(result.after_misses, 1);
  assert.equal(result.before_collisions, result.after_collisions);
  assert.equal(result.regressions.length, 2);
  assert.equal(compareGraphEvaluation(baseline, matrix(['x','pane'], [])).regressions.length, 1);
  candidate.offline_eval.complete = false;
  assert.throws(() => compareGraphEvaluation(baseline, candidate), /完整/);
});

test('all copies mask together, preserve previous misses, and validate only staged bytes', async () => {
  const bundle = { ui_graphs: [fixture()] }, paths = [], originals = bundle.ui_graphs[0].ref_files;
  const runner = { validateUiGraph({ graphOverride, deadline }, resolve) {
    assert.equal(graphOverride.id, 'editor');
    assert.ok(deadline > Date.now());
    assert.equal(resolve('elsewhere'), undefined);
    paths.push(resolve('a.png'));
    assert.equal(fs.readFileSync(resolve('a.png'),'base64') === img, paths.length === 1);
    assert.equal(fs.readFileSync(resolve('b.png'),'base64') === img, paths.length === 1);
    return matrix(['pane'], []);
  } };
  const res = await applyBundleImageMasks(bundle, masks, { runner });
  assert.equal(res.masked, 2);
  assert.equal(res.graphs[0].before_misses, 1);
  assert.equal(res.graphs[0].after_misses, 1);
  assert.equal(originals['a.png'], img);
  assert.notEqual(bundle.ui_graphs[0].ref_files['b.png'], img);
  assert.equal(paths.length, 2);
  for (const file of paths) assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('later graph regression and cancellation both leave all bundle bytes intact and remove staged files', async () => {
  for (const cancel of [false, true]) {
    const bundle = { ui_graphs: [fixture('first'),fixture('second')] }, seen = [];
    const snapshot = structuredClone(bundle);
    const runner = { validateUiGraph(_, resolve) {
      seen.push(resolve('a.png'));
      if (seen.length === 4) {
        if (cancel) throw new StopRun();
        return matrix(['pane'], []);
      }
      return matrix(['pane'], ['pane']);
    } };
    await assert.rejects(applyBundleImageMasks(bundle, masks, { runner }), cancel ? StopRun : /漏判/);
    assert.equal(seen.length, 4);
    assert.deepEqual(bundle, snapshot);
    for (const item of seen) assert.equal(fs.existsSync(path.dirname(item)), false);
  }
});
