import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMeoSdk } = require('../src/engine/sandbox');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { computeCoordScale } = require('../src/engine/coord-space');
const { validate } = require('../src/shared/validation');
const { getSdkDoc } = require('../src/shared/sdk-registry');
const VISION_HANDLERS = require('../src/engine/handlers/vision');

function makeMockCtx({
  refW = 1920,
  refH = 1080,
  winW = 1280,
  winH = 720,
  detectOnnxImpl,
  captureImpl,
} = {}) {
  const coordRef = refW > 0 && refH > 0 ? { refW, refH, hwnd: 1001, source: 'flow_target' } : null;
  const win = { hwnd: 1001, title: 'TargetApp', client_width: winW, client_height: winH, width: winW, height: winH };
  const calls = { capture: 0, detectOnnx: [] };
  const ctx = {
    window: win,
    coordRef,
    captureCache: null,
    vars: {},
    opts: {},
    params: {},
    settings: {},
    flow: { id: 'f_onnx_test', name: 'OnnxTest', target: { window_title: 'TargetApp', reference_width: refW, reference_height: refH } },
    runtime: { runId: 'run_onnx_1', gate: async () => {} },
    dryRun: false,
    checkStop: () => {},
    gate: async () => {},
    render: (s) => String(s ?? ''),
    windowTitle: () => 'TargetApp',
    getCoordScale: (frameOrWin = null) => computeCoordScale(coordRef, frameOrWin || win),
    capture: async (fresh = true) => {
      calls.capture += 1;
      const cap = captureImpl
        ? await captureImpl(fresh, calls.capture)
        : { captureId: 500 + calls.capture, width: winW, height: winH };
      ctx.captureCache = cap;
      return cap;
    },
    host: {
      detectOnnx: async (params) => {
        calls.detectOnnx.push(params);
        if (detectOnnxImpl) return detectOnnxImpl(params);
        return {
          found: true,
          count: 1,
          boxes: [
            {
              classId: 0,
              label: params.labels?.[0] || 'class_0',
              score: 0.91,
              x: 400,
              y: 200,
              width: 80,
              height: 120,
              centerX: 440,
              centerY: 260,
            },
          ],
          modelInput: [640, 640],
          backend: 'pro',
        };
      },
    },
  };
  return { ctx, calls };
}

test('GAP-152: meo.detectOnnx scales region and boxes bidirectionally on 3D live viewport (1920x1080 -> 1280x720)', async () => {
  const { ctx, calls } = makeMockCtx({ refW: 1920, refH: 1080, winW: 1280, winH: 720 });
  const { sdk } = createMeoSdk(ctx);

  const det = await sdk.detectOnnx('models/scene_detector.onnx', {
    region: '300,150,1200,600',
    confidence: 0.65,
    iou: 0.45,
    imgSize: 640,
    maxResults: 20,
    labels: ['collectible'],
  });

  assert.equal(calls.capture, 1);
  assert.equal(calls.detectOnnx.length, 1);
  const sent = calls.detectOnnx[0];
  assert.equal(sent.modelPath, 'models/scene_detector.onnx');
  assert.equal(sent.captureId, 501);
  assert.equal(sent.region, '200,100,800,400');
  assert.equal(sent.confidence, 0.65);
  assert.equal(sent.iou, 0.45);
  assert.equal(sent.maxResults, 20);
  assert.deepEqual(sent.labels, ['collectible']);

  assert.equal(det.found, true);
  assert.equal(det.count, 1);
  assert.equal(det.boxes[0].label, 'collectible');
  assert.equal(det.boxes[0].x, 600);
  assert.equal(det.boxes[0].y, 300);
  assert.equal(det.boxes[0].width, 120);
  assert.equal(det.boxes[0].height, 180);
  assert.equal(det.boxes[0].centerX, 660);
  assert.equal(det.boxes[0].centerY, 390);
});

test('GAP-152: meo.detectOnnx reuses explicit captureId without double-capture and still scales coords', async () => {
  const { ctx, calls } = makeMockCtx({ refW: 1920, refH: 1080, winW: 960, winH: 540 });
  ctx.captureCache = { captureId: 777, width: 960, height: 540 };
  const { sdk } = createMeoSdk(ctx);

  const det = await sdk.detectOnnx('models/board_units.onnx', {
    captureId: 777,
    region: '200,100,800,400',
    labels: ['unit_a'],
  });

  assert.equal(calls.capture, 0, 'must NOT trigger extra ctx.capture() when captureId is supplied');
  assert.equal(calls.detectOnnx.length, 1);
  assert.equal(calls.detectOnnx[0].captureId, 777);
  assert.equal(calls.detectOnnx[0].region, '100,50,400,200');
  // 400,200 -> *2 => 800,400; 80,120 -> 160,240; center 440,260 -> 880,520
  assert.equal(det.boxes[0].x, 800);
  assert.equal(det.boxes[0].y, 400);
  assert.equal(det.boxes[0].width, 160);
  assert.equal(det.boxes[0].height, 240);
  assert.equal(det.boxes[0].centerX, 880);
  assert.equal(det.boxes[0].centerY, 520);

  await assert.rejects(
    () => sdk.detectOnnx('models/board_units.onnx', { captureId: -3 }),
    /captureId/,
  );
  await assert.rejects(
    () => sdk.detectOnnx('models/board_units.onnx', { captureId: 'not_a_number' }),
    /captureId/,
  );
});

test('GAP-152: meo.detectOnnx preserves raw unscaled image pixels when using sourceKey', async () => {
  const { ctx, calls } = makeMockCtx({ refW: 1920, refH: 1080, winW: 1280, winH: 720 });
  const { sdk } = createMeoSdk(ctx);

  const det = await sdk.detectOnnx('models/cad_defects.onnx', {
    sourceKey: 'offline_sample_1',
    region: '100,50,600,400',
    labels: ['scratch'],
  });

  assert.equal(calls.capture, 0);
  assert.equal(calls.detectOnnx[0].sourceKey, 'offline_sample_1');
  assert.equal(calls.detectOnnx[0].captureId, undefined);
  assert.equal(calls.detectOnnx[0].region, '100,50,600,400');
  assert.equal(det.boxes[0].x, 400);
  assert.equal(det.boxes[0].y, 200);
  assert.equal(det.boxes[0].centerX, 440);
  assert.equal(det.boxes[0].centerY, 260);
});

test('GAP-152: Fail-Loud on empty modelPath in script SDK, blueprint handler, and validate_flow', async () => {
  const { ctx, calls } = makeMockCtx();
  const { sdk } = createMeoSdk(ctx);

  await assert.rejects(() => sdk.detectOnnx(''), /modelPath/);
  await assert.rejects(() => sdk.detectOnnx('   '), /modelPath/);
  await assert.rejects(() => sdk.detectOnnx(), /modelPath/);
  assert.equal(calls.capture, 0, 'must fail before touching capture');

  await assert.rejects(
    () => VISION_HANDLERS['vision.detect_onnx'](ctx, { id: 'n1' }, { modelPath: '   ' }, {}),
    /modelPath/,
  );
  assert.equal(calls.capture, 0, 'blueprint handler must fail before capture');

  const mkScript = (script) => ({
    id: 'f_onnx_lint', name: 'OnnxLint', mode: 'script', script,
    target: { window_title: 'TargetApp' },
  });

  const vNoArg = validate(mkScript('await meo.detectOnnx();'));
  assert.ok(vNoArg.errors.some((e) => e.includes('detectOnnx') && e.includes('modelPath')), JSON.stringify(vNoArg.errors));

  const vEmptyStr = validate(mkScript('await meo.detectOnnx("", { confidence: 0.5 });'));
  assert.ok(vEmptyStr.errors.some((e) => e.includes('detectOnnx') && e.includes('modelPath')), JSON.stringify(vEmptyStr.errors));

  const vNull = validate(mkScript('await meo.detectOnnx(null, { confidence: 0.5 });'));
  assert.ok(vNull.errors.some((e) => e.includes('detectOnnx') && e.includes('modelPath')), JSON.stringify(vNull.errors));

  const vCommentOnly = validate(mkScript('// await meo.detectOnnx("")\nconst d = await meo.detectOnnx("models/ok.onnx", { labels: ["target"] });'));
  assert.deepEqual(vCommentOnly.errors, [], `commented empty call must not false-positive: ${vCommentOnly.errors.join('; ')}`);

  const vBlueprintEmpty = validate({
    id: 'f_bp_onnx',
    name: 'BpOnnx',
    mode: 'blueprint',
    target: { window_title: 'TargetApp' },
    nodes: [
      { id: 's', type: 'control.start', values: {} },
      { id: 'd', type: 'vision.detect_onnx', values: { modelPath: '' } },
    ],
    edges: [],
  });
  assert.ok(vBlueprintEmpty.errors.some((e) => e.includes('modelPath')), JSON.stringify(vBlueprintEmpty.errors));

  const doc = getSdkDoc('meo.detectOnnx');
  assert.equal(doc.ok, true);
  assert.equal(typeof doc.item.gotchas, 'string');
  assert.ok(doc.item.gotchas.includes('captureId'));
  assert.ok(doc.item.gotchas.includes('labels'));
});

test('GAP-152: full script-worker Executor round-trip preserves virtual coord scaling and captureId reuse', async () => {
  const hostCalls = { capture: 0, detectOnnx: [] };
  const flow = {
    id: 'f_worker_onnx',
    name: 'WorkerOnnxCoord',
    mode: 'script',
    target: { window_title: 'GameWindow', reference_width: 1920, reference_height: 1080 },
    script: `
      const cap = await meo.capture(true);
      const det = await meo.detectOnnx('models/detector.onnx', {
        captureId: cap.captureId,
        region: '300,150,1200,600',
        confidence: 0.65,
        labels: ['item'],
      });
      meo.setVar('det', det);
      return det;
    `,
  };
  const host = {
    findWindow: async () => ({ hwnd: 42, title: 'GameWindow', client_width: 1280, client_height: 720, client_x: 0, client_y: 0, width: 1280, height: 720 }),
    windowInfo: async () => ({ hwnd: 42, title: 'GameWindow', client_width: 1280, client_height: 720, client_x: 0, client_y: 0, width: 1280, height: 720 }),
    captureClient: async () => {
      hostCalls.capture += 1;
      return { captureId: 900 + hostCalls.capture, width: 1280, height: 720 };
    },
    detectOnnx: async (params) => {
      hostCalls.detectOnnx.push(params);
      return {
        found: true,
        count: 1,
        boxes: [{ classId: 0, label: 'item', score: 0.88, x: 400, y: 200, width: 80, height: 120, centerX: 440, centerY: 260 }],
      };
    },
    releaseCapture: async () => {},
  };
  const runtime = new RunRuntime({ runId: 'run_worker_onnx', flow, host, dryRun: false, executionMode: 'local', settings: {} });
  const executor = new Executor(runtime, host);
  const res = await executor.runFlow(flow);
  assert.equal(res.status, 'success', res.error || '');
  assert.equal(hostCalls.capture, 1);
  assert.equal(hostCalls.detectOnnx.length, 1);
  assert.equal(hostCalls.detectOnnx[0].captureId, 901);
  assert.equal(hostCalls.detectOnnx[0].region, '200,100,800,400');
  const det = runtime.variables.det;
  assert.equal(det.found, true);
  assert.equal(det.boxes[0].centerX, 660);
  assert.equal(det.boxes[0].centerY, 390);
  assert.equal(det.boxes[0].x, 600);
  assert.equal(det.boxes[0].y, 300);
  assert.equal(det.boxes[0].width, 120);
  assert.equal(det.boxes[0].height, 180);
});
