'use strict';

const net = require('node:net');
const { isStopError } = require('../primitives');

// Each smart socket becomes one device service after transport selection.
// Reuse the local daemon, never reuse a stream or retry an uncertain write.
function packet(service) {
  const payload = Buffer.from(service);
  if (!payload.length || payload.length > 0xffff) throw new Error('ADB 服务请求长度超限');
  return Buffer.concat([Buffer.from(payload.length.toString(16).padStart(4, '0')), payload]);
}

function requestServer({ serial, command, signal, limit, connect = net.createConnection }) {
  signal.throwIfAborted();
  const select = packet(command ? 'host:transport:' + serial : 'host:devices-l');
  const service = command ? packet('shell,v2,raw:' + command) : null;
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: 5037, family: 4 });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const fail = message => finish(new Error('ADB server ' + message));
    const abort = () => finish(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', e => fail('连接失败 ' + (e.code || 'socket')));
    socket.once('close', () => fail('连接关闭，未获得完整回执'));
    socket.once('connect', () => {
      if (!settled) socket.write(select);
    });
    socket.setNoDelay(true);

    let phase = 'select', channel = -1, size = 0, total = 0;
    let chunk = Buffer.alloc(4), used = 0, stderr = false, count = 0;
    const stdout = [];
    const next = (state, n) => {
      phase = state;
      chunk = Buffer.allocUnsafe(n);
      used = 0;
    };
    const consume = () => {
      if (phase === 'select' || phase === 'service') {
        const status = chunk.toString('latin1');
        if (status === 'FAIL') return fail('服务拒绝请求 ' + phase);
        if (status !== 'OKAY') return fail('握手响应无效');
        if (phase === 'service') return next('header', 5);
        if (!service) return next('length', 4);
        next('service', 4);
        socket.write(service);
        return;
      }
      if (phase === 'length') {
        const hex = chunk.toString('latin1');
        if (!/^[a-f\d]{4}$/i.test(hex)) return fail('设备列表长度无效');
        const n = parseInt(hex, 16);
        if (n > limit) return fail('设备列表过长');
        return next('devices', n);
      }
      if (phase === 'devices') return finish(null, chunk);
      if (phase === 'header') {
        channel = chunk[0];
        size = chunk.readUInt32LE(1);
        if (++count > 65536 || (total += size) > limit) return fail('响应超限');
        if (channel === 4 && size === 0) return next('header', 5);
        if (![1, 2, 3].includes(channel) || (channel === 3 && size !== 1)) return fail('shell-v2 帧格式错误');
        return next('body', size);
      }
      if (channel === 1) stdout.push(chunk);
      if (channel === 2 && size) stderr = true;
      if (channel === 3) {
        if (chunk[0] || stderr) return fail('设备命令失败，退出码 ' + chunk[0] + (stderr ? '，存在错误输出' : ''));
        return next('exited', 0);
      }
      next('header', 5);
    };
    socket.on('data', data => {
      try {
        let offset = 0;
        while (!settled && (offset < data.length || !chunk.length)) {
          if (phase === 'exited') {
            if (offset < data.length) fail('退出帧后包含多余数据');
            break;
          }
          const n = Math.min(chunk.length - used, data.length - offset);
          data.copy(chunk, used, offset, offset + n);
          used += n;
          offset += n;
          if (used === chunk.length) consume();
        }
      } catch (e) {
        if (isStopError(e)) throw e;
        finish(e);
      }
    });
    socket.once('end', () => {
      if (phase === 'exited') finish(null, Buffer.concat(stdout));
      else fail('响应中断，未获得完整回执');
    });
  });
}

module.exports = { requestServer };
