import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { startBackendServer } = require('../src/backend/server');

function makeSolidPngBase64(w, h, r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x += 1) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

function createMcpClient(dataDir) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'bin/mcp-server.js'), '--data-dir', dataDir], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MEO_ASSISTANT_API: '', MEO_API_TOKEN: '' },
  });

  let buf = '';
  let seq = 0;
  const pending = new Map();

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const textBlock = (res.content || []).find((c) => c.type === 'text');
    const imageBlock = (res.content || []).find((c) => c.type === 'image');
    const data = textBlock ? JSON.parse(textBlock.text) : null;
    return { raw: res, data, imageBlock };
  };

  return {
    rpc,
    callTool,
    close: () => { try { proc.kill(); } catch { /* ignore */ } },
  };
}

test('GAP-35: Fuzzy-to-Production MCP prompt, Live Explorer/Sampler/Cropper, and full AutoTask MCP lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap35-'));
  const token = crypto.randomBytes(16).toString('hex');
  const srv = await startBackendServer({ port: 0, dataDir: tmpDir, authToken: token });
  const mcp = createMcpClient(tmpDir);

  try {
    // 1. Discover fuzzy_discovery guide & build-from-vague-goal MCP prompt
    const promptsList = await mcp.rpc('prompts/list', {});
    assert.ok((promptsList.prompts || []).some((p) => p.name === 'build-from-vague-goal'));

    const pGet = await mcp.rpc('prompts/get', {
      name: 'build-from-vague-goal',
      arguments: { goal: '每日一条龙自动任务', execution_mode: 'child_session' },
    });
    const pText = pGet.messages[0].content.text;
    assert.match(pText, /explore_action/);
    assert.match(pText, /inspect_screen_region/);
    assert.match(pText, /save_asset_from_capture/);
    assert.match(pText, /create_auto_task/);

    const { data: guide } = await mcp.callTool('get_engine_guide', { topic: 'fuzzy_discovery' });
    assert.equal(guide.ok, true);
    assert.match(guide.section.content, /explore_action/);
    assert.match(guide.section.content, /create_auto_task/);

    // 2. Safety guards on explore_action: interactive actions without matching target window / invalid action are rejected
    const { data: missingWinClick } = await mcp.callTool('explore_action', {
      action: 'click',
      x: 100,
      y: 100,
    });
    assert.equal(missingWinClick.ok, false);
    assert.match(missingWinClick.error, /window_title/);

    const { data: unsafeClick } = await mcp.callTool('explore_action', {
      action: 'click',
      window_title: '__NON_EXISTENT_WINDOW_XYZ__',
      x: 100,
      y: 100,
    });
    assert.equal(unsafeClick.ok, false);
    assert.match(unsafeClick.error, /未找到标题包含/);

    const { data: badAction } = await mcp.callTool('explore_action', {
      action: 'teleport_now',
      window_title: '__NON_EXISTENT_WINDOW_XYZ__',
    });
    assert.equal(badAction.ok, false);
    assert.match(badAction.error, /不支持/);

    // 3. Safe capture mode returns native MCP image block (or structured error on locked/headless desktop)
    const { data: expCap, imageBlock: expImg } = await mcp.callTool('explore_action', {
      action: 'capture',
      allow_screen: true,
      include_image: true,
      include_ocr: false,
    });
    if (expCap.ok) {
      assert.ok(expCap.reference_width > 0 && expCap.reference_height > 0);
      assert.ok(expImg && expImg.type === 'image' && expImg.data.length > 100);
    } else {
      assert.equal(typeof expCap.error, 'string');
      assert.ok(expCap.error.length > 0);
    }

    // Deterministic synthetic PNG (160x120 solid #2878c8, HSV H=210°) exercises real winhelper.exe import/read_pixel/color_ratio/crop
    const samplePng = makeSolidPngBase64(160, 120, 40, 120, 200);

    // 4. inspect_screen_region returns real RGB/HSV 5-point + point samples & exact color_ratio
    const { data: insp } = await mcp.callTool('inspect_screen_region', {
      image_base64: samplePng,
      region: '10,10,100,80',
      x: 15,
      y: 15,
      color: '#2878c8',
      tolerance: 10,
      include_ocr: false,
    });
    assert.equal(insp.ok, true);
    assert.equal(insp.reference_width, 160);
    assert.equal(insp.reference_height, 120);
    assert.equal(insp.pixel_samples.length, 6); // 1 explicit point + 5 region interior samples
    assert.equal(insp.pixel_samples[0].hex.toLowerCase(), '#2878c8');
    assert.equal(insp.pixel_samples[0].hsv.h, 210);
    assert.equal(insp.color_ratio.ratio, 1);

    // 5. save_asset_from_capture crops lossless PNG directly into data/assets/ & returns preview image
    const { data: savedAsset, imageBlock: cropImg } = await mcp.callTool('save_asset_from_capture', {
      image_base64: samplePng,
      asset_name: 'gap35_probe_btn',
      region: '20,20,64,48',
      include_preview: true,
    });
    assert.equal(savedAsset.ok, true);
    assert.equal(savedAsset.asset.name, 'gap35_probe_btn.png');
    assert.equal(savedAsset.width, 64);
    assert.equal(savedAsset.height, 48);
    assert.ok(cropImg && cropImg.type === 'image' && cropImg.mimeType === 'image/png');
    assert.ok(fs.existsSync(path.join(tmpDir, 'assets', 'gap35_probe_btn.png')));

    const { data: assets } = await mcp.callTool('list_assets', {});
    assert.ok((assets.assets || []).some((a) => a.name === 'gap35_probe_btn.png'));

    // 6. Full AutoTask MCP lifecycle: build 2 module flows -> create_auto_task -> update -> run(dry_run) -> delete
    const { data: fA } = await mcp.callTool('create_flow', {
      name: '模块A：初始化',
      kind: 'main',
      mode: 'script',
      script: 'return { port: "then" };',
      supports_child_session: true,
    });
    const { data: fB } = await mcp.callTool('create_flow', {
      name: '模块B：日常清理',
      kind: 'main',
      mode: 'script',
      script: 'return { port: "then" };',
      supports_child_session: true,
    });
    assert.equal(fA.ok, true);
    assert.equal(fB.ok, true);

    const { data: createdAt } = await mcp.callTool('create_auto_task', {
      name: '日常一条龙自动任务',
      description: '由 Agent 自主编排的多模块顺序队列',
      execution_mode: 'local',
      enabled: false,
      trigger: { type: 'daily', time: '08:30', weekdays: [0, 1, 2, 3, 4, 5, 6] },
      steps: [
        { type: 'flow', flow_id: fA.flow_id, label: '初始化' },
        { type: 'flow', flow_id: fB.flow_id, label: '日常清理', retry_count: 1 },
      ],
      post_action: { type: 'notify', notify_message: '一条龙已完成' },
    });
    assert.equal(createdAt.ok, true);
    const taskId = createdAt.task_id;
    assert.equal(createdAt.task.steps.length, 2);

    const { data: updatedAt } = await mcp.callTool('update_auto_task', {
      task_id: taskId,
      name: '日常一条龙自动任务（已定时）',
      enabled: true,
    });
    assert.equal(updatedAt.ok, true);
    assert.equal(updatedAt.task.enabled, true);

    const { data: ranAt } = await mcp.callTool('run_auto_task', {
      task_id: taskId,
      dry_run: true,
    });
    assert.equal(ranAt.ok, true);
    assert.equal(ranAt.started, true);

    // Wait briefly for dry-run queue to settle before cleanup
    await new Promise((r) => setTimeout(r, 350));

    const { data: delAt } = await mcp.callTool('delete_auto_task', { task_id: taskId });
    assert.equal(delAt.ok, true);
    assert.equal(delAt.deleted, true);
  } finally {
    mcp.close();
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
