import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { createAdbBackend, listAdbDevices } = require('../src/engine/backends/adb-backend');
const { StopRun } = require('../src/engine/primitives');

const opts = { transport: 'server', serial: 'fixture:33', userId: 0, packageName: 'org.example', timeoutMs: 800 };
const devices = 'fixture:33\tdevice transport_id:3\nanother\toffline\n';
const maps = [
  'Display #5 (activities from top to bottom):',
  ' topResumedActivity=ActivityRecord{ab34 u0 org.example/.Main t21}',
  ' Viewport INTERNAL: displayId=5, uniqueId=local:18, port=0, orientation=0, logicalFrame=[0, 0, 8, 12], physicalFrame=[0, 0, 8, 12], deviceSize=[8, 12], isActive=[1]',
].join('\n');

function message(channel, payload = []) {
  const data = Buffer.from(payload);
  const bytes = Buffer.alloc(data.length + 5);
  bytes[0] = channel;
  bytes.writeUInt32LE(data.length, 1);
  data.copy(bytes, 5);
  return bytes;
}

const exit = message(3, [0]);
const okay = Buffer.from('OKAY');
const happy = Buffer.concat([okay, message(4), message(1, 'INPUT_'), message(1, 'ACK\n'), exit]);

function mock({ select = okay, answer = happy, discovery, split = false } = {}) {
  const state = { opened: 0, closed: 0, requests: [], spawned: 0 };
  const writing = Promise.withResolvers();
  function connect(address) {
    assert.deepEqual(address, { host: '127.0.0.1', port: 5037, family: 4 });
    state.opened++;
    const socket = new EventEmitter();
    socket.setNoDelay = () => {};
    socket.destroy = () => { state.closed++; socket.emit('close'); };
    socket.write = data => {
      assert.equal(parseInt(data.subarray(0, 4).toString('ascii'), 16), data.length - 4);
      const service = data.subarray(4).toString('utf8');
      state.requests.push(service);
      let response;
      if (service === 'host:devices-l') {
        response = discovery ?? Buffer.from('OKAY' + devices.length.toString(16).padStart(4, '0') + devices);
      } else if (service === 'host:transport:fixture:33') {
        response = select;
      } else if (service.startsWith('shell,v2,raw:dumpsys activity activities')) {
        response = Buffer.concat([okay, message(1, maps.slice(0, 19)), message(1, maps.slice(19)), exit]);
      } else {
        assert.match(service, /^shell,v2,raw:m=\$\(dumpsys activity/);
        assert.match(service, / && input -d 5 tap 3 7 && echo INPUT_ACK$/);
        writing.resolve();
        response = answer;
      }
      if (response === null) return;
      queueMicrotask(() => {
        if (split) for (const byte of response) socket.emit('data', Buffer.from([byte]));
        else socket.emit('data', response);
        if (service !== 'host:transport:fixture:33') socket.emit('end');
      });
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }
  return { state, writing, host: { connect, execFile() { state.spawned++; throw new Error('no CLI'); } } };
}

test('ADB server uses local daemon commands only, accepts fragmented and coalesced shell-v2', async () => {
  for (const split of [false, true]) {
    const { host, state } = mock({ split });
    const list = await listAdbDevices('adb', { transport: 'server' }, host);
    assert.deepEqual(list.devices.map(d => d.serial), ['fixture:33', 'another']);
    assert.equal(list.effective_backend, 'server');
    const device = createAdbBackend(opts, host);
    const ret = await device.click(3, 7);
    assert.equal(ret.effective_backend, 'server');
    assert.equal(ret.receipt.acknowledged, true);
    assert.equal(state.opened, 4);
    assert.equal(state.closed, 4);
    assert.equal(state.spawned, 0);
    assert.equal(state.requests.filter(x => x.includes(' && input -d ')).length, 1);
    await device.close();
  }
});

test('ADB server incomplete or oversized replies, stderr and nonzero exit never trigger replay', async () => {
  const tooLong = message(1);
  tooLong.writeUInt32LE(0xffffffff, 1);
  const replies = [
    [Buffer.from('FAIL')], [okay], [okay, message(2, 'invalid display'), exit], [okay, message(3, [1])],
    [okay, message(3)], [okay, message(9), exit], [okay, message(1, 'INPUT_ACK\n')],
    [okay, message(1, 'INPUT_ACK\n').subarray(0, -1)], [okay, tooLong], [happy, exit],
  ];
  for (const parts of replies) {
    const { host, state } = mock({ answer: Buffer.concat(parts) });
    const device = createAdbBackend(opts, host);
    await assert.rejects(device.click(3, 7), /禁止重发/);
    assert.equal(device.status().receipt.outcome, 'unknown');
    assert.equal(state.spawned, 0);
    assert.equal(state.closed, state.opened);
    assert.equal(state.requests.filter(x => x.includes(' && input -d ')).length, 1);
    await device.close();
  }
});

test('ADB server malformed discovery and transport selection stop before command', async () => {
  for (const response of ['FAIL', 'OKAYoops', 'OKAY0005bad', 'garbage']) {
    const { host, state } = mock({ discovery: Buffer.from(response) });
    const out = await listAdbDevices('adb', { transport: 'server' }, host);
    assert.equal(out.available, false);
    assert.equal(state.spawned, 0);
    assert.equal(state.closed, 1);
  }
  const { host, state } = mock({ select: Buffer.from('FAIL') });
  const device = createAdbBackend(opts, host);
  await assert.rejects(device.click(3, 7), /拒绝/);
  assert.deepEqual(state.requests, ['host:devices-l', 'host:transport:fixture:33']);
  assert.equal(state.closed, 2);
  await device.close();
});

test('ADB server timeout and stop tear down the in-flight socket immediately', async () => {
  for (const stop of [false, true]) {
    const { host, state, writing } = mock({ answer: null });
    const ctrl = new AbortController();
    const device = createAdbBackend({ ...opts, timeoutMs: stop ? 800 : 140 }, { ...host, signal: ctrl.signal });
    const pending = device.click(3, 7);
    await writing.promise;
    if (stop) ctrl.abort(new StopRun());
    await assert.rejects(pending, err => stop ? err.name === 'StopRun' : /超过/.test(err.message));
    assert.equal(state.requests.filter(x => x.includes(' && input -d ')).length, 1);
    assert.equal(state.closed, state.opened);
    assert.equal(device.status().invalidated, true);
    assert.equal(state.spawned, 0);
    await device.close();
  }
});
