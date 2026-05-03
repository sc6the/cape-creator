// Minimal browser-side APNG encoder.
//
// Inputs: array of frames, each {rgba: Uint8Array (w*h*4), delayMs}.
// Output: Uint8Array of an APNG file, decodable by Chrome/Firefox/Safari and
// by the UAM ApngDecoder used in the mod.
//
// Spec basics implemented:
//   - 8-bit truecolor + alpha (color type 6).
//   - acTL with infinite loop count (num_plays=0).
//   - One fcTL per frame, full-canvas region, dispose=NONE, blend=SOURCE.
//   - First frame uses IDAT, subsequent frames use fdAT (with sequence prefix).

(function (global) {
  'use strict';

  const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

  // CRC32 lookup table (used for chunk CRCs).
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xFF];
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function u32(v) {
    return new Uint8Array([(v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF]);
  }
  function u16(v) {
    return new Uint8Array([(v >>> 8) & 0xFF, v & 0xFF]);
  }

  function chunk(type, data) {
    const typeBytes = new TextEncoder().encode(type);
    const length = data.length;
    const buf = new Uint8Array(4 + 4 + length + 4);
    buf.set(u32(length), 0);
    buf.set(typeBytes, 4);
    buf.set(data, 8);
    const crcInput = new Uint8Array(4 + length);
    crcInput.set(typeBytes, 0);
    crcInput.set(data, 4);
    buf.set(u32(crc32(crcInput)), 8 + length);
    return buf;
  }

  // Raw RGBA → PNG-format scanlines (1 byte filter prefix per row, filter=0).
  function filterScanlines(rgba, width, height) {
    const stride = width * 4;
    const out = new Uint8Array(height * (stride + 1));
    for (let y = 0; y < height; y++) {
      out[y * (stride + 1)] = 0;
      out.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
    return out;
  }

  async function deflate(bytes) {
    // CompressionStream('deflate') outputs a zlib stream (header + data + adler32),
    // which is exactly what PNG IDAT/fdAT expects.
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    const chunks = [];
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  function buildIHDR(width, height) {
    const data = new Uint8Array(13);
    data.set(u32(width), 0);
    data.set(u32(height), 4);
    data[8]  = 8;   // bit depth
    data[9]  = 6;   // color type: truecolor + alpha
    data[10] = 0;   // compression
    data[11] = 0;   // filter
    data[12] = 0;   // interlace
    return data;
  }

  function buildAcTL(numFrames, numPlays) {
    const data = new Uint8Array(8);
    data.set(u32(numFrames), 0);
    data.set(u32(numPlays), 4);
    return data;
  }

  // fcTL chunk:
  //   sequence_number (4)
  //   width (4) | height (4) | x_offset (4) | y_offset (4)
  //   delay_num (2) | delay_den (2)
  //   dispose_op (1) | blend_op (1)
  function buildFcTL(seq, width, height, xOff, yOff, delayNum, delayDen, disposeOp, blendOp) {
    const data = new Uint8Array(26);
    data.set(u32(seq), 0);
    data.set(u32(width), 4);
    data.set(u32(height), 8);
    data.set(u32(xOff), 12);
    data.set(u32(yOff), 16);
    data.set(u16(delayNum), 20);
    data.set(u16(delayDen), 22);
    data[24] = disposeOp;
    data[25] = blendOp;
    return data;
  }

  function buildFdAT(seq, compressed) {
    const data = new Uint8Array(4 + compressed.length);
    data.set(u32(seq), 0);
    data.set(compressed, 4);
    return data;
  }

  function concat(buffers) {
    let total = 0;
    for (const b of buffers) total += b.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const b of buffers) { out.set(b, off); off += b.length; }
    return out;
  }

  // ------------- Public API -------------

  // Encode a single static PNG.
  async function encodePng(width, height, rgba) {
    const filtered = filterScanlines(rgba, width, height);
    const idat = await deflate(filtered);
    return concat([
      PNG_SIG,
      chunk('IHDR', buildIHDR(width, height)),
      chunk('IDAT', idat),
      chunk('IEND', new Uint8Array(0)),
    ]);
  }

  // Encode an APNG given a list of frames.
  // Each frame: {rgba: Uint8Array (width*height*4), delayMs: number}
  async function encodeApng(width, height, frames) {
    if (!frames.length) throw new Error('No frames');
    if (frames.length === 1) return encodePng(width, height, frames[0].rgba);

    const parts = [PNG_SIG];
    parts.push(chunk('IHDR', buildIHDR(width, height)));
    parts.push(chunk('acTL', buildAcTL(frames.length, 0)));

    // delay_den = 1000 → delay_num = delayMs (millisecond precision).
    const DEN = 1000;
    let seq = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      parts.push(chunk('fcTL', buildFcTL(
        seq++, width, height, 0, 0, Math.max(1, f.delayMs | 0), DEN, 0, 0
      )));
      const filtered = filterScanlines(f.rgba, width, height);
      const compressed = await deflate(filtered);
      if (i === 0) {
        parts.push(chunk('IDAT', compressed));
      } else {
        parts.push(chunk('fdAT', buildFdAT(seq++, compressed)));
      }
    }
    parts.push(chunk('IEND', new Uint8Array(0)));
    return concat(parts);
  }

  global.APNG = { encodePng, encodeApng };
})(window);
