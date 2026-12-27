'use strict';

// Baseline 4:2:0 JPEG. Recode only entropy symbols, retaining the original
// quantization tables. Clearing all coefficients makes an MCU opaque grey.
// Track input and output DC predictors separately so the first unmasked
// block AFTER a mask retains exactly its old DC value.
function requireJpeg(ok) {
  if (!ok) throw new Error('JPEG 编码无效或不支持，请使用 8 位基线 4:2:0 JPEG，或非隔行 RGB/RGBA PNG');
}

function parseTables(payload, tables) {
  let pos = 0;
  while (pos < payload.length) {
    const id = payload[pos++], offset = pos;
    requireJpeg((id & ~0x13) === 0 && offset + 16 <= payload.length);
    pos += 16;
    const read = new Map(), write = new Map();
    for (let size = 1, code = 0; size <= 16; size++, code *= 2) {
      for (let n = payload[offset + size - 1]; n; n--, code++) {
        requireJpeg(code < (1 << size) - 1 && pos < payload.length);
        const value = payload[pos++];
        requireJpeg(!write.has(value));
        read.set((1 << size) | code, value);
        write.set(value, [code, size]);
      }
    }
    tables.set(id, { read, write });
  }
}

function readHeader(input) {
  requireJpeg(input[0] === 255 && input[1] === 216);
  const headers = [input.subarray(0, 2)], tables = new Map(), quantizers = new Set();
  let width, height, components;
  for (let pos = 2; pos + 4 <= input.length;) {
    requireJpeg(input[pos] === 255);
    const marker = input[pos + 1], end = pos + 2 + input.readUInt16BE(pos + 2);
    requireJpeg(end >= pos + 4 && end <= input.length);
    const part = input.subarray(pos, end), b = part.subarray(4);
    pos = end;
    if (marker === 0xc0) {
      requireJpeg(!width && b.length === 15 && b[0] === 8 && b[5] === 3);
      height = b.readUInt16BE(1); width = b.readUInt16BE(3);
      requireJpeg(width && height && width <= 8192 && height <= 8192 && width * height <= 16777216);
      components = [6, 9, 12].map((j, n) => {
        requireJpeg(b[j] === n + 1 && b[j + 1] === (n ? 0x11 : 0x22));
        return b[j + 2];
      });
    } else if (marker === 0xdb) {
      requireJpeg(b.length && b.length % 65 === 0);
      for (let j = 0; j < b.length; j += 65) {
        requireJpeg(b[j] < 4 && !b.subarray(j + 1, j + 65).includes(0));
        quantizers.add(b[j]);
      }
    } else if (marker === 0xc4) {
      parseTables(b, tables);
    } else if (marker === 0xda) {
      requireJpeg(components && b.length === 10 && b[0] === 3 && b[7] === 0 && b[8] === 63 && b[9] === 0);
      const scan = [1, 3, 5].map((j, n) => {
        const dc = tables.get(b[j + 1] >> 4), ac = tables.get(16 | (b[j + 1] & 15));
        requireJpeg(b[j] === n + 1 && dc && ac && quantizers.has(components[n]));
        return { count: n ? 1 : 4, dc, ac, src: 0, dst: 0 };
      });
      headers.push(part);
      return { headers, scan, width, height, pos };
    } else {
      // Strip comments and APP segments, including thumbnails. Do not
      // guess how display orientation or an Adobe transform was applied.
      requireJpeg((marker >= 224 && marker <= 239 && marker !== 225 && marker !== 238) || marker === 254);
      continue;
    }
    headers.push(part);
  }
  requireJpeg(false);
}

function maskJpeg(input, rects) {
  const { headers, scan, width, height, pos } = readHeader(input);
  // Include adjacent chroma samples even for masks touching odd last rows.
  const regions = rects.map(([l,t,r,b]) => [
    Math.floor(l * width) - 2, Math.floor(t * height) - 2, Math.ceil(r * width) + 2, Math.ceil(b * height) + 2,
  ]);
  let offset = pos, current = 0, remaining = 0, bits = 0, available = 0, written = 0;
  const encoded = Buffer.alloc(input.length + Math.ceil(width / 16) * Math.ceil(height / 16) * 64 + 1024);
  function take(n) {
    while (remaining < n) {
      requireJpeg(offset < input.length);
      const v = input[offset++];
      if (v === 255) requireJpeg(input[offset++] === 0);
      current = (current << 8) | v;
      remaining += 8;
    }
    remaining -= n;
    return (current >>> remaining) & ((1 << n) - 1);
  }
  function emit(code, n) {
    bits = (bits << n) | code;
    available += n;
    while (available >= 8) {
      available -= 8;
      const v = (bits >>> available) & 255;
      requireJpeg(written + 1 < encoded.length);
      encoded[written++] = v;
      if (v === 255) encoded[written++] = 0;
    }
  }
  function read(table) {
    let key = 1;
    for (let i = 0; i < 16; i++) {
      key = (key << 1) | take(1);
      const value = table.read.get(key);
      if (value !== undefined) return value;
    }
    requireJpeg(false);
  }
  function put(table, value) {
    const symbol = table.write.get(value);
    if (!symbol) throw new Error('JPEG 优化码表未包含遮挡所需的符号，请换用标准基线 JPEG 或 PNG');
    emit(symbol[0], symbol[1]);
  }
  for (let y = 0; y < height; y += 16) for (let x = 0; x < width; x += 16) {
    const masked = regions.some(([l,t,r,b]) => x < r && x + 16 > l && y < b && y + 16 > t);
    for (const c of scan) for (let j = 0; j < c.count; j++) {
      const size = read(c.dc);
      requireJpeg(size <= 11);
      const raw = take(size);
      c.src += size && raw < (1 << (size - 1)) ? raw + 1 - (1 << size) : raw;
      const target = masked ? 0 : c.src, delta = target - c.dst, len = 32 - Math.clz32(Math.abs(delta));
      requireJpeg(len <= 11);
      put(c.dc, len);
      emit(delta < 0 ? delta + (1 << len) - 1 : delta, len);
      c.dst = target;
      if (masked) put(c.ac, 0);
      for (let k = 1; k < 64;) {
        const symbol = read(c.ac), n = symbol & 15;
        requireJpeg(n <= 10 && (n !== 0 || symbol === 0 || symbol === 240));
        const value = take(n);
        if (!masked) { put(c.ac, symbol); emit(value, n); }
        if (!symbol) break;
        k += (symbol >>> 4) + 1;
        requireJpeg(k <= 64);
      }
    }
  }
  requireJpeg(input[offset] === 255 && input[offset + 1] === 217);
  if (available) emit((1 << (8 - available)) - 1, 8 - available);
  return Buffer.concat([...headers, encoded.subarray(0, written), Buffer.from([255,217])]);
}

module.exports = { maskJpeg };
