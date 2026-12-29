import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { createAdbBackend, listAdbDevices, normalizeAdbOptions } = require('../src/engine/backends/adb-backend');
const { StopRun } = require('../src/engine/primitives');
const options = { serial: 'dev-1', packageName: 'org.example', userId: 7 };
const displays = 'List of devices attached\ndev-1 device model:test transport_id:37\ndev-2 offline\ndev-3 unauthorized\n';
const pid = '18446744073709551613';
const records = (id = 2, user = 7, task = 14) =>
  'Display #' + id + ' (activities from top to bottom):\n  topResumedActivity=ActivityRecord{1ab u' + user + ' org.example/.Main t' + task + '}';
const view = (id = 2, physical = pid) =>
  '  Viewport EXTERNAL: displayId=' + id + ', uniqueId=local:' + physical + ', port=' + id + ', orientation=1, logicalFrame=[0, 0, 6, 4], physicalFrame=[0, 0, 6, 4], deviceSize=[6, 4], isActive=[1]';
const snapshot = [records(0, 0, 11), records(), view(0, '52'), view(), view(), '  Viewport Width: 6', '  Viewport Height: 4'].join('\n');
const checks = [{ kind: 'pixels', id: 'p', points: '4,3,#000000' }];

function png(width = 6, height = 4) {
  function chunk(type, payload) {
    const result = Buffer.alloc(12 + payload.length);
    result.writeUInt32BE(payload.length);
    result.write(type, 4);
    payload.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(height * (width * 3 + 1)))), chunk('IEND', Buffer.alloc(0))]);
}

function fake(opts = {}, overrides = {}) {
  const state = {
    snapshot, displays, ack: 'INPUT_ACK\n', image: png(), lastId: 0, calls: [], commands: [], inputs: [], released: [],
    result: { p: { matched: true, totalCount: 1 } },
  };
  const host = {
    execFile(path, args, settings, callback) {
      assert.equal(path, opts.adbPath || 'adb');
      assert.equal(settings.shell, false);
      assert.equal(settings.windowsHide, true);
      assert.equal(settings.encoding, 'buffer');
      const done = data => callback(null, Buffer.from(data), Buffer.alloc(0));
      if (args[0] === 'devices') return done(state.displays);
      if (args[2] === 'exec-out') {
        assert.deepEqual(args, ['-s', 'dev-1', 'exec-out', 'screencap', '-p', '-d', pid]);
        state.commands.push(args.slice(3).join(' '));
        return done(state.image);
      }
      assert.deepEqual(args.slice(0, 4), ['-s', 'dev-1', 'shell', '-T']);
      const cmd = args[4];
      state.commands.push(cmd);
      if (cmd.startsWith('dumpsys activity')) return done((state.snapshot + '\n').replaceAll('\n', state.newline || '\n'));
      assert.match(cmd, /^m=\$\(dumpsys activity activities/);
      assert.ok(cmd.includes(createHash('sha256').update(state.snapshot).digest('hex')));
      state.inputs.push(cmd);
      if (state.hang) return;
      if (state.failure) return callback(new Error('contains private text'), null, null);
      return done(state.ack);
    },
    async call(method, params) {
      state.calls.push(method);
      if (method === 'import_capture') {
        assert.deepEqual(Buffer.from(params.data, 'base64'), state.image);
        return { captureId: ++state.lastId, width: state.width ?? 6, height: 4, import_backend: state.wire ?? 'binary' };
      }
      if (method === 'scan') {
        assert.deepEqual(params, { captureId: state.lastId, ephemeral: true, checks });
        return { results: state.result };
      }
      assert.equal(method, 'release_capture');
      state.released.push(params.captureId);
      return { ok: true };
    },
    ...overrides,
  };
  const device = createAdbBackend({ ...options, ...opts }, host);
  return { state, device, host };
}

test('ADB discovery, explicit target contract, and strict device selection', async () => {
  const { host } = fake();
  const result = await listAdbDevices('adb', {}, host);
  assert.equal(result.available, true);
  assert.deepEqual(result.devices.map(d => d.status), ['device', 'offline', 'unauthorized']);
  for (const spec of [{}, { ...options, physicalId: 1 }, { ...options, userId: null }, { ...options, activity: '.Bad;name' },
    { ...options, serial: '-d' }, { ...options, transport: 'auto' }, { ...options, shell: 'raw' }]) {
    assert.throws(() => createAdbBackend(spec, host));
  }
  assert.throws(() => createAdbBackend({ ...options, frameSource: 'adapter' }, host), /适配器/);
  assert.equal(normalizeAdbOptions({ ...options, activity: '.Main' }).activity, 'org.example.Main');
  for (const devices of ['', displays.replace('dev-1 device', 'dev-1 offline'), displays + 'dev-1 device\n',
    displays.replace(':37', ':37 transport_id:7'), displays.replace(':37', ':?')]) {
    const { device, state } = fake();
    state.displays = devices;
    await assert.rejects(device.click(0, 0), /串号|传输标识/);
    assert.deepEqual(state.commands, []);
    await device.close();
  }
});

test('ADB binds same package by profile, preserves 64-bit physical ID, confirms scoped input once', async () => {
  let taken;
  const { state, device } = fake({ activity: '.Main', taskId: 14, displayId: 2, physicalId: pid, adbPath: 'E:/sdk/adb.exe' },
    { beforeInput: source => { taken = source; } });
  const probe = await device.inspect();
  assert.deepEqual(probe.source, {
    serial: 'dev-1', userId: 7, packageName: 'org.example', transportId: '37', activity: 'org.example.Main',
    activityToken: '1ab', taskId: 14, displayId: 2, physicalId: pid, orientation: 1, width: 6, height: 4,
  });
  assert.ok(Object.isFrozen(probe.source));
  assert.equal(device.status().readiness.status, 'full_power');
  const result = await device.click(2, 1);
  assert.equal(result.source, taken);
  assert.equal(result.receipt.acknowledged, true);
  assert.ok(result.timing.totalMs >= result.timing.guardMs);
  await device.drag(1, 0, 4, 2);
  await device.key('KEYCODE_ENTER');
  await device.key(66);
  await device.text("it'$;&() test");
  assert.equal(state.inputs.length, 5);
  const tail = state.inputs.map(cmd => cmd.split(' && input -d ')[1].split(' && echo INPUT_ACK')[0]);
  assert.deepEqual(tail, ['2 tap 2 1', '2 swipe 1 0 4 2 300', '2 keyevent KEYCODE_ENTER', '2 keyevent 66', "2 text 'it'\\''$;&()%stest'"]);
  await device.close();
  await assert.rejects(device.inspect(), /关闭/);
});

test('ADB rejects malformed or ambiguous activity and viewport mappings without sending input', async () => {
  for (const value of [
    snapshot + '\n' + records(3, 7, 15), snapshot + '\n' + records(3, 8, 14),
    snapshot.replace('u7 ', 'u8 '), snapshot.replace('t14}', 't14 f}'),
    snapshot.replace('ActivityRecord{1ab u7', 'ActivityRecord{! u7'), snapshot.replace('Display #2', 'Display #0'),
    snapshot + '\n  topResumedActivity=null', snapshot + '\n' + view(3), snapshot + '\n' + view(2, '91'),
    snapshot.replaceAll('isActive=[1]', 'isActive=[0]'), snapshot.replaceAll('physicalFrame=[0, 0, 6', 'physicalFrame=[0, 0, 5'),
    snapshot.replaceAll('local:', 'virtual:'), snapshot.replaceAll('deviceSize=[6, 4]', 'deviceSize=[6, 0]'),
  ]) {
    const { state, device } = fake();
    state.snapshot = value;
    await assert.rejects(device.click(1, 1), /ADB/);
    assert.equal(state.inputs.length, 0);
    await device.close();
  }
  for (const opts of [{ displayId: 0 }, { taskId: 11 }, { activity: '.Other' }, { physicalId: '52' }]) {
    const { device } = fake(opts);
    await assert.rejects(device.inspect(), /ADB/);
    await device.close();
  }
});

test('ADB blocks arbitrary tokens, bad coordinates and a concurrent writer', async () => {
  const cases = [['click', -0.01, 0], ['click', 6, 2], ['click', '1', 0], ['drag', 0, 0, 2, 4, 300],
    ['drag', 0, 0, 1, 1, 49], ['key', '1;exit'], ['key', 'KEYCODE_a'], ['key', -1],
    ['text', 'x\ny'], ['text', '%s'], ['text', '无'], ['text', 'x'.repeat(513)]];
  for (const [action, ...args] of cases) {
    const { state, device } = fake();
    await assert.rejects(device[action](...args), /ADB/);
    assert.equal(state.inputs.length, 0);
    await device.close();
  }
  const { device, state } = fake({}, { beforeInput() { throw new Error('writer busy'); } });
  await assert.rejects(device.click(0, 0), /writer busy/);
  assert.equal(state.inputs.length, 0);
  await device.close();
});

test('ADB discloses legacy image import even when the native operation succeeded', async () => {
  const { device, state } = fake();
  state.wire = 'base64';
  try {
    assert.equal(device.status().import_backend, null);
    assert.equal((await device.scan(checks)).import_backend, 'base64');
    assert.equal(device.status().readiness.status, 'degraded');
    assert.match(device.status().readiness.degradations.join(), /Base64/);
  } finally { await device.close(); }
});

test('ADB releases only owned captures on demand, after scan and on close', async () => {
  const { device, state } = fake();
  const cap = await device.capture();
  assert.equal(cap.captureId, 1);
  assert.ok(state.commands.includes('screencap -p -d ' + pid));
  await assert.rejects(device.release(999), /不属于/);
  await device.release(cap.captureId);
  const scan = await device.scan(checks);
  const { captureMs, importMs, scanMs, releaseMs, actionMs } = scan.timing;
  assert.ok(captureMs + importMs + scanMs + releaseMs <= actionMs);
  assert.equal(scan.results.p.matched, true);
  assert.equal(scan.captureId, 0);
  assert.deepEqual(state.calls, ['import_capture', 'release_capture', 'import_capture', 'scan', 'release_capture']);
  await device.capture();
  await device.capture();
  assert.equal(device.status().pendingCaptures, 2);
  await device.close();
  await device.close();
  assert.deepEqual(state.released, [1, 2, 3, 4]);
});

test('ADB CLI normalizes Windows shell metadata only, and preserves raw exec-out PNG bytes', async () => {
  for (const newline of ['\r\n', '\r\r\n']) {
    const { state, device } = fake();
    state.newline = newline;
    await device.click(1, 1);
    await device.capture();
    assert.equal(state.inputs.length, 1);
    assert.equal(state.lastId, 1);
    state.image = Buffer.from(png().toString('latin1').replaceAll('\n', '\r\n'), 'latin1');
    await assert.rejects(device.capture(), /PNG/);
    assert.equal(state.lastId, 1);
    await device.close();
  }
});

test('ADB never scans or releases a stale capture ID in a new helper process', async () => {
  for (const reason of ['restart', 'exit']) {
    let generation = 1, running = true;
    const { state, device } = fake({}, { restartCount: () => generation, isRunning: () => running });
    const first = await device.capture();
    await device.capture();
    if (reason === 'restart') generation++;
    else running = false;
    const cleanup = await device.release(first.captureId);
    assert.deepEqual(cleanup, { ok: true, released: 0, discarded: 1 });
    await assert.rejects(device.scan(checks), /captureId 已失效/);
    await device.close();
    assert.deepEqual(state.calls, ['import_capture', 'import_capture']);
    assert.deepEqual(state.released, []);
  }
});

test('ADB records the generation after a first import starts the helper', async () => {
  let generation = 0;
  const { state, device, host } = fake({}, { restartCount: () => generation, isRunning: () => generation > 0 });
  const original = host.call;
  host.call = (...args) => {
    generation ||= 1;
    return original(...args);
  };
  await device.capture();
  await device.close();
  assert.deepEqual(state.released, [1]);
});

test('ADB rejects old captures and permissions on task, display, connection or activity recreation', async () => {
  for (const mutate of [
    s => { s.displays = displays.replace(':37', ':38'); },
    s => { s.snapshot = snapshot.replace('t14}', 't17}'); },
    s => { s.snapshot = snapshot.replace('1ab u7', '1ac u7'); },
    s => { s.snapshot = snapshot.replaceAll(pid, '12'); },
    s => { s.snapshot = snapshot.replace('org.example/.Main t14', 'org.another/.Main t14'); },
    s => { s.snapshot = snapshot.replaceAll('orientation=1', 'orientation=3'); },
  ]) {
    const { state, device } = fake();
    await device.capture();
    mutate(state);
    await assert.rejects(device.click(0, 0), /ADB/);
    assert.deepEqual(state.released, [1]);
    assert.equal(device.status().invalidated, true);
    assert.equal(device.status().source, null);
    state.snapshot = snapshot;
    await assert.rejects(device.click(0, 0), /失效/);
    assert.equal(state.inputs.length, 0);
    await device.close();
  }
});

test('ADB render adapter requires exact frame provenance and never falls back', async () => {
  for (const reason of ['ok', 'wrong-source', 'wrong-size', 'not-png', 'truncated', 'switched']) {
    const { device, state } = fake({ frameSource: 'adapter' }, {
      async captureFrame(source, { signal, timeoutMs }) {
        assert.ok(timeoutMs > 0 && !signal.aborted);
        if (reason === 'switched') state.snapshot = snapshot.replace('t14}', 't18}');
        return {
          source: reason === 'wrong-source' ? { ...source, userId: 0 } : { ...source },
          data: reason === 'wrong-size' ? png(5, 4) : reason === 'not-png' ? Buffer.alloc(60)
            : reason === 'truncated' ? png().subarray(0, -1) : png(),
        };
      },
    });
    if (reason === 'ok') assert.equal((await device.capture()).capture_backend, 'adapter');
    else await assert.rejects(device.capture(), /ADB/);
    assert.equal(state.commands.some(x => x.startsWith('screencap')), false);
    await device.close();
    assert.deepEqual(state.released, ['ok', 'switched'].includes(reason) ? [1] : []);
  }
});

test('ADB invalid pixel sets, incomplete scan counts and native size mismatch fail with no frame leak', async () => {
  for (const data of [[], [{ kind: 'cursor_state', id: 'p' }], [{ ...checks[0], points: '6,1,#000000' }],
    [{ kind: 'color_ratio', id: 'r', region: '3,2,4,2' }]]) {
    const { device, state } = fake();
    await assert.rejects(device.scan(data));
    assert.equal(state.calls.length, 0);
    await device.close();
  }
  for (const issue of [{ result: { p: { matched: true, totalCount: 0 } } }, { width: 9 }]) {
    const { device, state } = fake();
    Object.assign(state, issue);
    await assert.rejects(device.scan(checks));
    assert.deepEqual(state.released, [1]);
    await device.close();
  }
});

test('ADB missing receipt, nonzero exit and deadline cause no replay or text disclosure', async () => {
  for (const change of [{ ack: '' }, { failure: true }, { hang: true }]) {
    const { device, state } = fake({ timeoutMs: 120 });
    Object.assign(state, change);
    await assert.rejects(device.text('private text'), e => /禁止重发/.test(e.message) && !e.message.includes('private'));
    assert.equal(device.status().receipt.outcome, 'unknown');
    assert.equal(state.inputs.length, 1);
    await assert.rejects(device.text('private text'), /失效/);
    assert.equal(state.inputs.length, 1);
    await device.close();
  }
});

test('ADB cooperative stop interrupts a renderer, and late native import is reclaimed', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const { device } = fake({ frameSource: 'adapter' }, {
    signal: controller.signal, captureFrame: () => { started.resolve(); return new Promise(() => {}); },
  });
  const pending = device.capture();
  await started.promise;
  await assert.rejects(device.capture(), /重叠/);
  controller.abort(new StopRun());
  await assert.rejects(pending, e => e.name === 'StopRun');
  await device.close();

  const imported = Promise.withResolvers();
  const startedImport = Promise.withResolvers();
  const released = Promise.withResolvers();
  const late = fake({}, {
    call(method, params) {
      if (method === 'import_capture') {
        startedImport.resolve();
        return imported.promise;
      }
      released.resolve(params.captureId);
      return { ok: true };
    },
  });
  const inFlight = late.device.capture();
  const rejected = assert.rejects(inFlight, /关闭/);
  await startedImport.promise;
  await late.device.close();
  await rejected;
  imported.resolve({ captureId: 987, width: 6, height: 4 });
  assert.equal(await released.promise, 987);
});

test('ADB preserves StopRun even if native scan cleanup also fails', async () => {
  const { host, device, state } = fake();
  const original = host.call;
  host.call = async (...args) => {
    if (args[0] === 'scan') throw new StopRun();
    if (args[0] === 'release_capture') throw new Error('unavailable');
    return original(...args);
  };
  await assert.rejects(device.scan(checks), err => err.name === 'StopRun');
  assert.match(device.status().readiness.degradations[0], /清理失败/);
  host.call = original;
  await device.close();
  assert.deepEqual(state.released, [1]);
});
