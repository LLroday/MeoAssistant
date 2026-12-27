'use strict';

const { deflateSync, inflateSync } = require('node:zlib');

// Supports Electron builds predating zlib.crc32.
function checksum(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4);
  data.copy(out, 8);
  out.writeUInt32BE(checksum(out.subarray(4, -4)), out.length - 4);
  return out;
}

function paeth(a, b, c) {
  const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - 2 * c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function invalid() {
  throw new Error('仅支持完整、非隔行的 8 位 RGB 或 RGBA PNG，请移除旋转信息、透明色键或动画');
}

// Rebuild a static image from its scanlines. Do not copy ancillary chunks,
// other streams or trailing data. Resolve all filters BEFORE painting, since
// lower rows can depend on the unmodified pixels in upper rows.
function maskPng(input, rects, { width, height }) {
  let header, ended = false, chunks = [];
  for (let pos = 8; pos + 12 <= input.length;) {
    const len = input.readUInt32BE(pos), end = pos + len + 12;
    if (end > input.length || checksum(input.subarray(pos + 4, end - 4)) !== input.readUInt32BE(end - 4)) invalid();
    const type = input.toString('latin1', pos + 4, pos + 8);
    const b = input.subarray(pos + 8, end - 4);
    if (type === 'IHDR') {
      if (pos !== 8 || len !== 13 || b[8] !== 8 || ![2, 6].includes(b[9]) || b[10] || b[11] || b[12]) invalid();
      header = b;
    } else if (type === 'IDAT') {
      if (chunks.length >= 4096) invalid();
      chunks.push(b);
    } else if (type === 'IEND') {
      if (len) invalid();
      ended = true;
      break;
    } else if (!/^[a-z][a-zA-Z]{3}$/.test(type) || ['tRNS','eXIf','acTL','fcTL','fdAT'].includes(type)) invalid();
    pos = end;
  }
  if (!header || !ended || !chunks.length) invalid();
  const channels = header[9] === 6 ? 4 : 3;
  const stride = width * channels + 1, size = stride * height;
  const pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: size });
  if (pixels.length !== size) invalid();
  for (let start = 0; start < size; start += stride) {
    const filter = pixels[start];
    if (filter > 4) invalid();
    if (filter === 0) continue;
    pixels[start] = 0;
    for (let i = start + 1; i < start + stride; i++) {
      const a = i > start + channels ? pixels[i - channels] : 0;
      const b = start ? pixels[i - stride] : 0;
      const c = start && i > start + channels ? pixels[i - stride - channels] : 0;
      pixels[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >>> 1 : paeth(a, b, c);
    }
  }
  const color = channels === 3 ? Buffer.from([128,128,128]) : Buffer.from([128,128,128,255]);
  for (const [l,t,r,b] of rects) {
    const left = Math.floor(l * width) * channels, right = Math.ceil(r * width) * channels;
    for (let y = Math.floor(t * height); y < Math.ceil(b * height); y++) {
      const start = y * stride + 1;
      pixels.fill(color, start + left, start + right);
    }
  }
  return Buffer.concat([input.subarray(0, 8), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]);
}

module.exports = { pngChunk, maskPng };
