/* Self-contained GIF decoder.
 *
 * Reads GIF87a/89a, returns {width, height, frames} where each frame is a
 * full-canvas RGBA buffer with disposal/transparency already applied. We
 * roll our own instead of trusting ImageDecoder because some browsers/
 * builds produce only the first frame for animated GIFs.
 */
(function (global) {
  'use strict';

  function decodeGif(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let pos = 0;

    if (bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) {
      throw new Error('Not a GIF (bad header)');
    }
    pos = 6;

    const width  = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
    const height = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
    const packed = bytes[pos]; pos += 1;
    pos += 2; // bg color index, pixel aspect — we don't use either.

    let gct = null;
    if (packed & 0x80) {
      const gctSize = 1 << ((packed & 0x07) + 1);
      gct = bytes.subarray(pos, pos + gctSize * 3);
      pos += gctSize * 3;
    }

    const frames = [];
    let canvas = new Uint8Array(width * height * 4); // current canvas state, all transparent
    let saveBeforeNext = null; // dispose=PREVIOUS snapshot
    let pendingGCE = null;

    while (pos < bytes.length) {
      const block = bytes[pos++];
      if (block === 0x3B) break; // trailer

      if (block === 0x21) {
        // Extension introducer.
        const label = bytes[pos++];
        if (label === 0xF9) {
          // Graphic Control Extension.
          pos += 1; // sub-block size = 4
          const flags    = bytes[pos++];
          const delayCs  = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
          const transIdx = bytes[pos++];
          pos += 1; // terminator
          pendingGCE = {
            // Raw ms (no floor). Sub-20ms delays are common on short GIFs; app.js
            // applies a per-upload minimum so we don't halve FPS on ≤60-frame GIFs.
            delayMs:  delayCs * 10,
            transIdx: (flags & 0x01) ? transIdx : -1,
            dispose:  (flags >> 2) & 0x07,
          };
        } else {
          pos = skipSubBlocks(bytes, pos);
        }
      } else if (block === 0x2C) {
        // Image Descriptor.
        const left = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
        const top  = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
        const fw   = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
        const fh   = bytes[pos] | (bytes[pos + 1] << 8); pos += 2;
        const fp   = bytes[pos++];

        let palette = gct;
        if (fp & 0x80) {
          const lctSize = 1 << ((fp & 0x07) + 1);
          palette = bytes.subarray(pos, pos + lctSize * 3);
          pos += lctSize * 3;
        }
        if (!palette) throw new Error('Frame has no color table');

        const interlaced = !!(fp & 0x40);

        const lzwMin = bytes[pos++];
        const sub = readSubBlocks(bytes, pos);
        pos = sub.end;

        const indices = lzwDecompress(sub.data, lzwMin, fw * fh);

        // Save canvas BEFORE applying this frame, in case the *next* frame's
        // disposal needs to revert to it. (Spec quirk: dispose applies to the
        // frame that just rendered, not the upcoming one.)
        const transIdx = pendingGCE ? pendingGCE.transIdx : -1;
        const dispose  = pendingGCE ? pendingGCE.dispose  : 0;
        const beforeThisFrame = (dispose === 3) ? canvas.slice() : null;

        // De-interlace row order if needed.
        const rowOrder = interlaced ? interlaceRowOrder(fh) : null;

        for (let py = 0; py < fh; py++) {
          const srcRow = rowOrder ? rowOrder[py] : py;
          const cy = top + py;
          if (cy < 0 || cy >= height) continue;
          const rowBase = srcRow * fw;
          for (let px = 0; px < fw; px++) {
            const idx = indices[rowBase + px];
            if (idx === transIdx) continue;
            const cx = left + px;
            if (cx < 0 || cx >= width) continue;
            const dstIdx = (cy * width + cx) * 4;
            const palOff = idx * 3;
            canvas[dstIdx]     = palette[palOff];
            canvas[dstIdx + 1] = palette[palOff + 1];
            canvas[dstIdx + 2] = palette[palOff + 2];
            canvas[dstIdx + 3] = 255;
          }
        }

        frames.push({
          rgba: canvas.slice(),
          delayMs: pendingGCE ? pendingGCE.delayMs : 100,
        });

        // Apply dispose for the *next* frame's starting canvas.
        if (dispose === 2) {
          // Background: clear this frame's region to transparent.
          for (let py = 0; py < fh; py++) {
            const cy = top + py;
            if (cy < 0 || cy >= height) continue;
            for (let px = 0; px < fw; px++) {
              const cx = left + px;
              if (cx < 0 || cx >= width) continue;
              const dstIdx = (cy * width + cx) * 4;
              canvas[dstIdx]     = 0;
              canvas[dstIdx + 1] = 0;
              canvas[dstIdx + 2] = 0;
              canvas[dstIdx + 3] = 0;
            }
          }
        } else if (dispose === 3 && saveBeforeNext) {
          canvas = saveBeforeNext;
        }
        saveBeforeNext = beforeThisFrame;

        pendingGCE = null;
      } else {
        // Unknown block — bail rather than risk reading garbage.
        break;
      }
    }

    if (!frames.length) throw new Error('No frames decoded');
    return { width, height, frames };
  }

  function readSubBlocks(bytes, pos) {
    const chunks = [];
    while (true) {
      const len = bytes[pos++];
      if (len === 0) break;
      chunks.push(bytes.subarray(pos, pos + len));
      pos += len;
    }
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return { data: out, end: pos };
  }

  function skipSubBlocks(bytes, pos) {
    while (true) {
      const len = bytes[pos++];
      if (len === 0) return pos;
      pos += len;
    }
  }

  // Returns an array `r` such that the de-interlaced row at output position y
  // is the input row r[y]. GIF interlaces in 4 passes (rows 0,8,16…; 4,12…;
  // 2,6…; 1,3…).
  function interlaceRowOrder(h) {
    const r = new Array(h);
    let outRow = 0;
    const passes = [[0, 8], [4, 8], [2, 4], [1, 2]];
    for (const [start, step] of passes) {
      for (let row = start; row < h; row += step) {
        r[outRow++] = row;
      }
    }
    return r;
  }

  function lzwDecompress(data, minCodeSize, expectedLen) {
    const clearCode = 1 << minCodeSize;
    const eoiCode   = clearCode + 1;
    let codeSize    = minCodeSize + 1;

    const initDict = () => {
      const d = new Array(clearCode + 2);
      for (let i = 0; i < clearCode; i++) d[i] = [i];
      d[clearCode] = null;
      d[eoiCode]   = null;
      return d;
    };
    let dict = initDict();

    const out = new Uint8Array(expectedLen);
    let outPos = 0;
    let bitBuffer = 0, bitCount = 0;
    let dataPos = 0;
    let prev = null;

    while (true) {
      while (bitCount < codeSize && dataPos < data.length) {
        bitBuffer |= data[dataPos++] << bitCount;
        bitCount += 8;
      }
      if (bitCount < codeSize) break;

      const mask = (1 << codeSize) - 1;
      const code = bitBuffer & mask;
      bitBuffer >>>= codeSize;
      bitCount   -= codeSize;

      if (code === clearCode) {
        codeSize = minCodeSize + 1;
        dict     = initDict();
        prev     = null;
        continue;
      }
      if (code === eoiCode) break;

      let entry;
      if (code < dict.length && dict[code]) {
        entry = dict[code];
        if (prev !== null) dict.push(prev.concat([entry[0]]));
      } else {
        if (prev === null) break;
        entry = prev.concat([prev[0]]);
        dict.push(entry);
      }
      for (let i = 0; i < entry.length; i++) {
        if (outPos < out.length) out[outPos++] = entry[i];
      }
      prev = entry;

      if (dict.length >= (1 << codeSize) && codeSize < 12) codeSize++;
    }
    return out;
  }

  global.GIF = { decodeGif };
})(window);
