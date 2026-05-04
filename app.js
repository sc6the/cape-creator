/* GifCapes Cape Creator — minimal app
 *
 * Pipeline:
 *   1. Decode the uploaded file into a list of {rgba, w, h, delayMs} frames
 *      at NATIVE resolution (so detail isn't lost).
 *   2. Compose each frame onto a 352×272 canvas: bg color fills the cape
 *      body, the source is drawn into the FRONT face (16,16)-(176,272)
 *      with a user-controlled (x, y, scale) transform, clipped to that
 *      region so nothing bleeds onto the sides/back.
 *   3. Preview shows only the FRONT face (160×256); export is still the full sheet.
 *   4. Export PNG (single frame) or APNG (multi-frame).
 */
(function () {
  'use strict';

  // -----------------------------------------------------------------------
  // Constants
  // -----------------------------------------------------------------------
  const W = 352;
  const H = 272;
  // FRONT face on the cape sheet — the surface visible from behind the
  // player. UV layout: x=[1..11]/22, y=[1..17]/17 → at our 16× scale that's
  // (16, 16) to (176, 272), sized 160 × 256.
  const FRONT = { x: 16, y: 16, w: 160, h: 256 };

  const MIN_SCALE = 0.05;
  const MAX_SCALE = 30;
  // Many cape mods cap animated capes at 60 frames. If a source has more, drop every
  // other frame until we're at or under the cap, rolling the dropped frame's
  // delay into the kept neighbor so the animation runs at the same speed.
  const MAX_FRAMES = 60;

  // -----------------------------------------------------------------------
  // DOM
  // -----------------------------------------------------------------------
  const fileInput   = document.getElementById('file');
  const drop        = document.getElementById('drop');
  const dropTitle   = document.getElementById('drop-title');
  const dropSub     = document.getElementById('drop-sub');
  const bgColor     = document.getElementById('bg-color');
  const bgHex       = document.getElementById('bg-hex');
  const preview     = document.getElementById('preview');
  const previewInfo = document.getElementById('preview-info');
  const exportBtn   = document.getElementById('export');
  const imgurBtn    = document.getElementById('to-imgur');
  const imgurId     = document.getElementById('imgur-id');
  const imgurSave   = document.getElementById('imgur-save');

  const pctx = preview.getContext('2d');
  // Full 352×272 compose buffer; preview blits only the FRONT rect from here.
  const sheet = document.createElement('canvas');
  sheet.width = W;
  sheet.height = H;
  const sctx = sheet.getContext('2d');

  imgurId.value = localStorage.getItem('uamcc:imgur-id') || '';

  // -----------------------------------------------------------------------
  // State
  // -----------------------------------------------------------------------
  /** @type Array<{rgba: Uint8Array, w: number, h: number, delayMs: number}> */
  let sourceFrames = [];
  let originalName = 'cape';
  let isAnimated = false;

  // Source frames cached as offscreen <canvas> elements so drawImage can
  // smooth-scale them. Built lazily on first preview render.
  let frameCanvases = [];

  let bgRgba = [14, 15, 18, 255];

  // Transform: position + scale of the source within the FRONT face.
  // x, y are pixel offsets relative to FRONT.x/FRONT.y (so 0,0 = pinned to
  // top-left of the front face). scale multiplies source dimensions.
  let transform = { x: 0, y: 0, scale: 1 };
  let dragStart = null;

  // Animation playback state.
  let animIdx = 0;
  let animLastTime = 0;
  let animFrameId = null;

  // -----------------------------------------------------------------------
  // Color helpers
  // -----------------------------------------------------------------------
  function hexToRgb(hex) {
    hex = (hex || '').trim();
    if (hex[0] === '#') hex = hex.slice(1);
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    if (hex.length !== 6 && hex.length !== 8) return null;
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255,
    ];
  }
  function rgbToHex(r, g, b) {
    const h = n => n.toString(16).padStart(2, '0');
    return `#${h(r)}${h(g)}${h(b)}`;
  }

  function syncBgColor(fromPicker) {
    if (fromPicker) {
      bgHex.value = bgColor.value;
    } else {
      const c = hexToRgb(bgHex.value);
      if (!c) return;
      bgColor.value = rgbToHex(c[0], c[1], c[2]);
    }
    const c = hexToRgb(bgHex.value);
    if (c) {
      bgRgba = c;
      drawPreviewFrame();
    }
  }
  bgColor.addEventListener('input',  () => syncBgColor(true));
  bgHex.addEventListener('input',    () => syncBgColor(false));
  bgHex.addEventListener('change',   () => syncBgColor(false));

  // -----------------------------------------------------------------------
  // Decoding
  // -----------------------------------------------------------------------
  function guessTypeFromName(name) {
    if (/\.gif$/i.test(name))  return 'image/gif';
    if (/\.apng$/i.test(name)) return 'image/apng';
    if (/\.png$/i.test(name))  return 'image/png';
    if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
    if (/\.webp$/i.test(name)) return 'image/webp';
    return '';
  }

  async function decodeFrames(file) {
    const buf  = await file.arrayBuffer();
    const type = file.type || guessTypeFromName(file.name);

    if (type === 'image/gif' || /\.gif$/i.test(file.name)) {
      // Use our own GIF parser (gif.js). ImageDecoder isn't reliable across
      // browsers for animated GIFs.
      const { width, height, frames } = GIF.decodeGif(buf);
      // Long GIFs use a 20ms floor (common decoder behavior, avoids pathological
      // timing). ≤60 frames keep a 10ms floor so 1 cs (10ms) frames aren't doubled.
      const minDelay = frames.length <= MAX_FRAMES ? 10 : 20;
      return frames.map(f => {
        const raw = f.delayMs <= 0 ? 100 : f.delayMs;
        return { rgba: f.rgba, w: width, h: height, delayMs: Math.max(minDelay, raw) };
      });
    }

    if (type === 'image/apng' || /\.apng$/i.test(file.name)) {
      if (!('ImageDecoder' in window)) {
        throw new Error('APNG decode needs Chrome/Edge 94+, Firefox 132+, or Safari 17.4+. Try a GIF or PNG.');
      }
      return await decodeAnimated(buf, 'image/apng');
    }

    return [await decodeStatic(buf, type || 'image/png')];
  }

  async function decodeAnimated(buf, type) {
    const decoder = new ImageDecoder({ data: buf, type });
    await decoder.completed;
    const track = decoder.tracks.selectedTrack;
    const count = track ? track.frameCount : 1;
    const out = [];
    for (let i = 0; i < count; i++) {
      const r = await decoder.decode({ frameIndex: i });
      const w = r.image.displayWidth;
      const h = r.image.displayHeight;
      const tmp = document.createElement('canvas');
      tmp.width = w; tmp.height = h;
      tmp.getContext('2d').drawImage(r.image, 0, 0);
      const rgba = new Uint8Array(tmp.getContext('2d').getImageData(0, 0, w, h).data);
      const ms = r.image.duration ? Math.round(r.image.duration / 1000) : 100;
      out.push({ rgba, w, h, delayMs: Math.max(20, ms) });
      if (typeof r.image.close === 'function') r.image.close();
    }
    return out;
  }

  async function decodeStatic(buf, type) {
    const blob = new Blob([buf], { type });
    const url  = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload  = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      const w = img.naturalWidth, h = img.naturalHeight;
      const tmp = document.createElement('canvas');
      tmp.width = w; tmp.height = h;
      tmp.getContext('2d').drawImage(img, 0, 0);
      const rgba = new Uint8Array(tmp.getContext('2d').getImageData(0, 0, w, h).data);
      return { rgba, w, h, delayMs: 100 };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Drop every second frame repeatedly until frame count <= cap. Each pass
  // halves the count, so 60 < n ≤ 120 → 1 pass, n ≤ 240 → 2 passes, etc.
  // Dropped frames' delays are added to the kept neighbor so playback speed
  // is preserved.
  function decimateFrames(frames, cap) {
    let cur = frames;
    while (cur.length > cap) {
      const out = [];
      for (let i = 0; i < cur.length; i += 2) {
        const kept = { ...cur[i] };
        if (i + 1 < cur.length) kept.delayMs += cur[i + 1].delayMs;
        out.push(kept);
      }
      cur = out;
    }
    return cur;
  }

  // -----------------------------------------------------------------------
  // File handling
  // -----------------------------------------------------------------------
  async function handleFile(file) {
    if (!file) return;
    drop.classList.remove('drag');
    dropTitle.textContent = 'Decoding…';
    dropSub.textContent   = file.name;
    stopAnim();
    try {
      const decoded = await decodeFrames(file);
      const beforeCount = decoded.length;
      sourceFrames = decimateFrames(decoded, MAX_FRAMES);
      isAnimated   = sourceFrames.length > 1;
      originalName = (file.name || 'cape').replace(/\.[^.]+$/, '');
      if (beforeCount !== sourceFrames.length) {
        toast(`${beforeCount} frames → ${sourceFrames.length} (${MAX_FRAMES}-frame limit)`, '');
      }

      // Build offscreen canvases per frame (cached for fast drawImage).
      frameCanvases = sourceFrames.map(f => {
        const c = document.createElement('canvas');
        c.width = f.w; c.height = f.h;
        c.getContext('2d').putImageData(
          new ImageData(new Uint8ClampedArray(f.rgba), f.w, f.h), 0, 0);
        return c;
      });

      // Initial transform: fit-inside the front face, centered.
      const f0 = sourceFrames[0];
      const fitScale = Math.min(FRONT.w / f0.w, FRONT.h / f0.h);
      transform = {
        scale: fitScale,
        x: (FRONT.w - f0.w * fitScale) / 2,
        y: (FRONT.h - f0.h * fitScale) / 2,
      };

      drop.classList.add('has-image');
      dropTitle.textContent = isAnimated
        ? `${sourceFrames.length}-frame animation loaded`
        : 'Image loaded';
      dropSub.textContent = file.name + ' · click to replace';
      exportBtn.disabled = false;
      imgurBtn.disabled  = false;

      animIdx = 0;
      drawPreviewFrame();
      if (isAnimated) startAnim();
    } catch (e) {
      drop.classList.remove('has-image');
      dropTitle.textContent = 'Upload image';
      dropSub.textContent   = 'Couldn\'t decode';
      console.error(e);
      toast('Decode failed: ' + (e.message || e), 'error');
    }
  }

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) handleFile(fileInput.files[0]);
    fileInput.value = '';
  });
  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  // -----------------------------------------------------------------------
  // Compose / render
  // -----------------------------------------------------------------------
  function compose(idx, ctx) {
    ctx.fillStyle = `rgb(${bgRgba[0]}, ${bgRgba[1]}, ${bgRgba[2]})`;
    ctx.fillRect(0, 0, W, H);
    if (!sourceFrames.length) return;
    const f = sourceFrames[idx];
    const src = frameCanvases[idx];
    ctx.save();
    ctx.beginPath();
    ctx.rect(FRONT.x, FRONT.y, FRONT.w, FRONT.h);
    ctx.clip();
    // Smooth on downscale (for photos), nearest on upscale (for pixel art).
    ctx.imageSmoothingEnabled = transform.scale < 1;
    ctx.drawImage(src,
      FRONT.x + transform.x,
      FRONT.y + transform.y,
      f.w * transform.scale,
      f.h * transform.scale);
    ctx.restore();
  }

  function drawPreviewFrame() {
    if (!sourceFrames.length) {
      pctx.fillStyle = `rgb(${bgRgba[0]}, ${bgRgba[1]}, ${bgRgba[2]})`;
      pctx.fillRect(0, 0, FRONT.w, FRONT.h);
      previewInfo.textContent = '— no image loaded —';
      return;
    }
    compose(animIdx, sctx);
    pctx.drawImage(sheet, FRONT.x, FRONT.y, FRONT.w, FRONT.h, 0, 0, FRONT.w, FRONT.h);
    previewInfo.textContent = isAnimated
      ? `${sourceFrames.length} frames · scroll to zoom · drag to move`
      : `static · scroll to zoom · drag to move`;
  }

  // -----------------------------------------------------------------------
  // Animation loop
  // -----------------------------------------------------------------------
  function startAnim() {
    stopAnim();
    if (sourceFrames.length < 2) return;
    animLastTime = performance.now();
    const tick = (now) => {
      const delay = sourceFrames[animIdx].delayMs;
      if (now - animLastTime >= delay) {
        animLastTime = now;
        animIdx = (animIdx + 1) % sourceFrames.length;
        drawPreviewFrame();
      }
      animFrameId = requestAnimationFrame(tick);
    };
    animFrameId = requestAnimationFrame(tick);
  }
  function stopAnim() {
    if (animFrameId) cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }

  // -----------------------------------------------------------------------
  // Mouse: drag to move, scroll to zoom
  // -----------------------------------------------------------------------
  function eventToCanvasPx(ev) {
    const rect = preview.getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left) / rect.width  * FRONT.w,
      y: (ev.clientY - rect.top)  / rect.height * FRONT.h,
    };
  }

  preview.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || !sourceFrames.length) return;
    const p = eventToCanvasPx(ev);
    dragStart = { mx: p.x, my: p.y, tx: transform.x, ty: transform.y };
    preview.style.cursor = 'grabbing';
  });
  window.addEventListener('mousemove', (ev) => {
    if (!dragStart) return;
    const p = eventToCanvasPx(ev);
    transform.x = dragStart.tx + (p.x - dragStart.mx);
    transform.y = dragStart.ty + (p.y - dragStart.my);
    drawPreviewFrame();
  });
  window.addEventListener('mouseup', () => {
    if (dragStart) preview.style.cursor = 'grab';
    dragStart = null;
  });

  preview.addEventListener('wheel', (ev) => {
    if (!sourceFrames.length) return;
    ev.preventDefault();
    const p = eventToCanvasPx(ev);
    const f = sourceFrames[animIdx];

    // Convert cursor → image-space coords so we can keep the point under the
    // cursor anchored as we change scale.
    const imgX = (p.x - transform.x) / transform.scale;
    const imgY = (p.y - transform.y) / transform.scale;

    const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
    const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, transform.scale * factor));

    transform.x = p.x - imgX * newScale;
    transform.y = p.y - imgY * newScale;
    transform.scale = newScale;
    drawPreviewFrame();
    // Touch f to silence unused-var lint when minified.
    void f;
  }, { passive: false });

  // Default cursor when an image is loaded.
  preview.style.cursor = 'grab';

  // -----------------------------------------------------------------------
  // Build final bytes
  // -----------------------------------------------------------------------
  async function buildBytes() {
    if (!sourceFrames.length) throw new Error('No image loaded');

    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    const octx = out.getContext('2d');

    const composed = sourceFrames.map((f, i) => {
      compose(i, octx);
      return {
        rgba: new Uint8Array(octx.getImageData(0, 0, W, H).data),
        delayMs: f.delayMs,
      };
    });

    if (composed.length === 1) {
      return { bytes: await APNG.encodePng(W, H, composed[0].rgba), ext: 'png' };
    }
    return { bytes: await APNG.encodeApng(W, H, composed), ext: 'apng' };
  }

  // -----------------------------------------------------------------------
  // Download
  // -----------------------------------------------------------------------
  exportBtn.addEventListener('click', async () => {
    exportBtn.classList.add('loading');
    try {
      const { bytes, ext } = await buildBytes();
      const blob = new Blob([bytes], { type: 'image/png' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${originalName}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Downloaded ${a.download}`, 'success');
    } catch (e) {
      toast('Export failed: ' + e.message, 'error');
    } finally {
      exportBtn.classList.remove('loading');
    }
  });

  // -----------------------------------------------------------------------
  // Imgur upload
  // -----------------------------------------------------------------------
  imgurSave.addEventListener('click', () => {
    localStorage.setItem('uamcc:imgur-id', imgurId.value.trim());
    toast('Imgur Client-ID saved', 'success');
  });

  imgurBtn.addEventListener('click', async () => {
    const clientId = (imgurId.value || localStorage.getItem('uamcc:imgur-id') || '').trim();
    if (!clientId) {
      document.querySelector('.settings').open = true;
      imgurId.focus();
      toast('Add an Imgur Client-ID first', 'error');
      return;
    }
    imgurBtn.classList.add('loading');
    try {
      const { bytes, ext } = await buildBytes();
      const blob = new Blob([bytes], { type: 'image/png' });
      const fd = new FormData();
      fd.append('image', blob, `cape.${ext}`);
      fd.append('type', 'image');
      fd.append('name',  `cape.${ext}`);
      fd.append('title', 'GifCapes cape');
      const res = await fetch('https://api.imgur.com/3/image', {
        method: 'POST',
        headers: { 'Authorization': 'Client-ID ' + clientId },
        body: fd,
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        const msg = (json && json.data && json.data.error)
          ? (typeof json.data.error === 'string' ? json.data.error : json.data.error.message)
          : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      const link = json.data.link;
      try {
        await navigator.clipboard.writeText(link);
        toast('Uploaded! Link copied to clipboard.', 'success');
      } catch {
        prompt('Uploaded! Copy this link:', link);
      }
    } catch (e) {
      toast('Imgur upload failed: ' + e.message, 'error');
    } finally {
      imgurBtn.classList.remove('loading');
    }
  });

  // -----------------------------------------------------------------------
  // Toast
  // -----------------------------------------------------------------------
  let toastTimeout;
  function toast(msg, kind = '') {
    let el = document.querySelector('.toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'toast show ' + kind;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.remove('show'), 2800);
  }

  // -----------------------------------------------------------------------
  // Init
  // -----------------------------------------------------------------------
  drawPreviewFrame();
})();
