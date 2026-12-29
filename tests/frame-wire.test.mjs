import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { pngChunk } = require('../src/backend/bundle-image-privacy-png');
const limit = 32 * 1024 * 1024;
const windows = { skip: process.platform !== 'win32', timeout: 45000 };

// Deliberately uncompressed to cross pipe and native read-buffer boundaries.
// The fixture includes arbitrary binary values, LF, CR and non-UTF-8 bytes.
function png(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(height * stride);
  for (let i = 0; i < raw.length; i++) if (i % stride) raw[i] = i & 255;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 0 })), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const line = (id, method, params = {}, attachmentBytes) =>
  Buffer.from(JSON.stringify({ id, method, params, attachmentBytes }) + '\n', 'utf8');
const header = (id, bytes) => line(id, 'import_capture', {}, bytes);
const frame = (id, data) => Buffer.concat([header(id, data.length), data]);

// Match winhelper.js resolution, including the staging override used by native builds.
function helperPath() {
  const dirs = [
    process.env.MEO_NATIVE_DIR,
    process.resourcesPath && path.join(process.resourcesPath, 'native'),
    path.dirname(require.resolve('../src/engine/winhelper')),
    path.join(path.dirname(require.resolve('../package.json')), 'native'),
  ];
  const exe = dirs.filter(Boolean).map(dir => path.join(dir, 'winhelper.exe')).find(p => fs.existsSync(p));
  assert.ok(exe, 'build winhelper.exe before running native frame protocol tests');
  return exe;
}

// Only synchronous image, diagnostic and memory RPCs are sent. EOF normally
// terminates the helper. Invalid lengths must make it exit even without EOF.
async function exchange(parts, keepOpen = false) {
  const child = spawn(helperPath(), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  let out = '', err = '', expired = false, writeError;
  child.stdin.on('error', e => { writeError = e; });
  child.stdout.setEncoding('utf8').on('data', s => { out += s; });
  child.stderr.setEncoding('utf8').on('data', s => { err += s; });
  const watchdog = setTimeout(() => {
    expired = true;
    child.kill();
  }, 12000);
  try {
    await once(child, 'spawn');
    for (const part of parts) {
      await new Promise((resolve, reject) => child.stdin.write(part, e => e ? reject(e) : resolve()));
      await nextTurn();
    }
    if (!keepOpen) child.stdin.end();
    const { code, signal } = await closed;
    assert.equal(expired, false, 'helper did not terminate within 12 seconds');
    assert.equal(signal, null, err);
    if (!keepOpen && writeError) throw writeError;
    const messages = out.split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s));
    return { code, messages, err };
  } finally {
    clearTimeout(watchdog);
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

function packet(messages, id, ok = true) {
  const found = messages.filter(m => m.id === id);
  assert.equal(found.length, 1, 'expected a single response for id ' + id);
  assert.equal(found[0].ok, ok, found[0].error);
  return found[0];
}

function verifyCapture(result, width, height) {
  assert.ok(Number.isSafeInteger(result.captureId) && result.captureId > 0);
  assert.deepEqual([result.width, result.height], [width, height]);
}

test('winhelper reads split headers and payloads followed immediately by JSONL, binary and legacy base64', windows, async () => {
  const big = png(257, 137), small = png(17, 9);
  const head = header(2, big.length);
  const { messages, code, err } = await exchange([
    line(1, 'ping'),
    head.subarray(0, 3), head.subarray(3, -1),
    Buffer.concat([head.subarray(-1), big.subarray(0, 6)]),
    big.subarray(6, 8191), big.subarray(8191, -1),
    Buffer.concat([
      big.subarray(-1), frame(3, small),
      line(4, 'import_capture', { data: small.toString('base64') }),
      line(5, 'memory_stats'), line(6, 'trim_memory', { keepCaptures: 0 }), line(7, 'memory_stats'),
    ]),
  ]);
  assert.equal(code, 0, err);
  assert.equal(messages.length, 7);
  assert.equal(packet(messages, 1).result.importBinary, true);
  verifyCapture(packet(messages, 2).result, 257, 137);
  for (const id of [3, 4]) verifyCapture(packet(messages, id).result, 17, 9);
  assert.equal(new Set([2, 3, 4].map(id => packet(messages, id).result.captureId)).size, 3);
  const stats = packet(messages, 5).result;
  assert.equal(stats.importScratchLimit, limit);
  assert.ok(stats.importScratchBytes >= big.length && stats.importScratchBytes <= limit);
  packet(messages, 6);
  assert.equal(packet(messages, 7).result.importScratchBytes, 0);
});

test('winhelper consumes complete invalid images at both legal size limits and preserves framing', windows, async () => {
  const data = png(9, 11);
  const { code, messages, err } = await exchange([
    frame(1, Buffer.from([0x0a])),
    header(2, limit), Buffer.alloc(limit, 0xab),
    Buffer.concat([line(3, 'ping'), frame(4, data), line(5, 'memory_stats'), line(6, 'trim_memory'), line(7, 'memory_stats')]),
  ]);
  assert.equal(code, 0, err);
  assert.equal(messages.length, 7);
  for (const id of [1, 2]) assert.ok(packet(messages, id, false).error);
  assert.equal(packet(messages, 3).result.importBinary, true);
  verifyCapture(packet(messages, 4).result, 9, 11);
  assert.ok(packet(messages, 5).result.importScratchBytes <= limit);
  packet(messages, 6);
  assert.equal(packet(messages, 7).result.importScratchBytes, 0);
});

for (const bytes of [-1, 0, limit + 1]) {
  test('winhelper exits on invalid attachment length ' + bytes + ' before parsing another command', windows, async () => {
    const { messages } = await exchange([Buffer.concat([line(1, 'ping'), header(2, bytes), line(3, 'ping')])], true);
    assert.equal(packet(messages, 1).result.importBinary, true);
    assert.ok(!messages.some(m => m.id === 3 || (m.id === 2 && m.ok)));
  });
}

test('winhelper never accepts a truncated attachment, even when the bytes are a complete PNG', windows, async () => {
  const data = png(8, 6);
  const { messages } = await exchange([line(1, 'ping'), header(2, data.length + 7), data]);
  assert.equal(packet(messages, 1).result.importBinary, true);
  assert.ok(!messages.some(m => m.id === 2 && m.ok));
});

test('JS helper negotiates binary imports on cold start, multiplexes concurrent requests and preserves base64', windows, async () => {
  try {
    const inputs = [[251, 161], [11, 13], [139, 33], [27, 19], [101, 127], [12, 14]];
    const pending = inputs.map(([w, h]) => winhelper.call('import_capture', { data: png(w, h) }, 15000));
    const legacy = winhelper.call('import_capture', { data: png(15, 21).toString('base64') }, 15000);
    const ping = winhelper.call('ping', {}, 15000);
    const [captures, old, info] = await Promise.all([Promise.all(pending), legacy, ping]);
    assert.equal(info.importBinary, true);
    for (const [index, result] of captures.entries()) {
      verifyCapture(result, ...inputs[index]);
      assert.equal(result.import_backend, 'binary');
    }
    verifyCapture(old, 15, 21);
    const ids = [...captures, old].map(c => c.captureId);
    assert.equal(new Set(ids).size, ids.length);
    await Promise.all(ids.map(captureId => winhelper.call('release_capture', { captureId }, 5000)));
    await winhelper.call('trim_memory', { keepCaptures: 0 }, 5000);
    assert.equal((await winhelper.call('memory_stats', {}, 5000)).importScratchBytes, 0);
  } finally {
    winhelper.shutdown();
  }
});
