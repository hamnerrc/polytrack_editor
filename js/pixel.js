'use strict';
// ══════════════════════════════════════════════════
// PIXEL ART - full-colour, matched to the game's real block colours
// ══════════════════════════════════════════════════
//
// Two targets:
//  - "preview": the map preview the game shows on a track's page before you enter it. The game
//    draws that picture itself, one pixel per block, with exactly five colours (see PREVIEW_COLORS).
//  - "game": the 3D view while driving. PIXEL_PALETTE (js/pixel-palette.js) holds the colour every
//    flat block really has on screen, measured per environment, plus the colour of bare ground.
// Each image pixel is assigned the palette entry that looks closest (distance in the perceptual OKLab space), optionally with
// Floyd–Steinberg dithering so gradients and in-between colours are approximated by block patterns.

const ENVIRONMENTS = ['Summer', 'Winter', 'Desert'];   // index = environment byte in the track code
const BLOCK_LABELS = { 29: 'Block', 25: 'Road', 75: 'Checkpoint', 76: 'Finish', 92: 'Start' };

/**
 * Colours of the game's map preview (taken from the game's own thumbnail drawing code, verified by
 * the tests): every block is drawn in one environment-dependent colour, except checkpoints, starts
 * and finishes; cells without a block show the dark panel behind the picture.
 */
const PREVIEW_COLORS = {
  background: [33, 43, 88],
  base: { Summer: [255, 255, 255], Winter: [190, 216, 247], Desert: [237, 226, 175] },
  checkpoint: [226, 192, 38],
  start: [51, 140, 224],
  finish: [209, 41, 41],
};
/**
 * With only ~16 colours available, a wrong hue (a purple band in a blue sky) looks far worse than a
 * slightly wrong brightness, so hue / saturation differences count more than lightness differences.
 */
const CHROMA_WEIGHT = 4;

// ── Colour maths ───────────────────────────────────
const srgbToLinear = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
function rgbToOklab([r, g, b]) {
  r = srgbToLinear(r); g = srgbToLinear(g); b = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

/** Palette for a target + environment: [{ id, color, rgb, lab }]; id null = no block (empty cell). */
function pixelPalette(target, envName, useEmpty) {
  const entries = target === 'preview' ? [
    { id: null, color: 0, rgb: PREVIEW_COLORS.background },
    { id: BLOCK.ROAD, color: 0, rgb: PREVIEW_COLORS.base[envName] },
    { id: BLOCK.CHECKPOINT, color: 0, rgb: PREVIEW_COLORS.checkpoint },
    { id: BLOCK.START, color: 0, rgb: PREVIEW_COLORS.start },
    { id: BLOCK.FINISH, color: 0, rgb: PREVIEW_COLORS.finish },
  ] : PIXEL_PALETTE[envName];
  return entries
    .filter(p => useEmpty || p.id !== null)
    .map(p => ({ ...p, lab: rgbToOklab(p.rgb) }));
}

function nearest(palette, rgb) {
  const lab = rgbToOklab(rgb);
  let best = 0, bestD = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i].lab;
    const d = (p[0] - lab[0]) ** 2 + CHROMA_WEIGHT * ((p[1] - lab[1]) ** 2 + (p[2] - lab[2]) ** 2);
    if (d < bestD) { bestD = d; best = i; }
  }
  return { index: best, dist: bestD };
}

/**
 * Map an RGBA image onto a palette. sample > 1 only looks at every sample-th pixel (for scoring).
 * Returns { cells: Int16Array (palette index, -1 = transparent → no block), error: mean OKLab distance }.
 */
function quantize(src, palette, dither, sample = 1) {
  const { w, h, data } = src;
  const keys = new Int32Array(1 << 16).fill(-1), idx = new Int16Array(1 << 16), dst = new Float32Array(1 << 16);
  const match = (r, g, b) => {
    const key = (r << 16) | (g << 8) | b, slot = Math.imul(key, 0x9E3779B1) >>> 16;
    if (keys[slot] !== key) {
      const m = nearest(palette, [r, g, b]);
      keys[slot] = key; idx[slot] = m.index; dst[slot] = m.dist;
    }
    return slot;
  };
  const cells = new Int16Array(w * h);
  let error = 0, n = 0;
  if (!dither) {
    for (let i = 0; i < w * h; i += sample) {
      if (data[i * 4 + 3] < 128) { cells[i] = -1; continue; }
      const slot = match(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      cells[i] = idx[slot]; error += Math.sqrt(dst[slot]); n++;
    }
    return { cells, error: n ? error / n : 0 };
  }
  // Floyd–Steinberg: push the colour error onto the pixels still to come
  const buf = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { buf[i * 3] = data[i * 4]; buf[i * 3 + 1] = data[i * 4 + 1]; buf[i * 3 + 2] = data[i * 4 + 2]; }
  const spread = (i, er, eg, eb, f) => { buf[i * 3] += er * f; buf[i * 3 + 1] += eg * f; buf[i * 3 + 2] += eb * f; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (data[i * 4 + 3] < 128) { cells[i] = -1; continue; }
    const r = Math.round(clamp(buf[i * 3], 0, 255)), g = Math.round(clamp(buf[i * 3 + 1], 0, 255)), b = Math.round(clamp(buf[i * 3 + 2], 0, 255));
    const slot = match(r, g, b), index = idx[slot];
    cells[i] = index; error += Math.sqrt(dst[slot]); n++;
    const got = palette[index].rgb, er = r - got[0], eg = g - got[1], eb = b - got[2];
    if (x + 1 < w) spread(i + 1, er, eg, eb, 7 / 16);
    if (y + 1 < h) {
      if (x > 0) spread(i + w - 1, er, eg, eb, 3 / 16);
      spread(i + w, er, eg, eb, 5 / 16);
      if (x + 1 < w) spread(i + w + 1, er, eg, eb, 1 / 16);
    }
  }
  return { cells, error: n ? error / n : 0 };
}

// ── Image loading ──────────────────────────────────
/** Downsample an image to at most `res` pixels on its longest side; returns { w, h, data: RGBA }. */
function downsample(img, res, keepAspect) {
  let tw = res, th = res;
  if (keepAspect) {
    if (img.width >= img.height) th = Math.round(img.height * (res / img.width));
    else tw = Math.round(img.width * (res / img.height));
  }
  tw = clamp(tw, 1, pixelMaxRes()); th = clamp(th, 1, pixelMaxRes());
  const off = document.createElement('canvas');
  off.width = tw; off.height = th;
  const oc = off.getContext('2d', { willReadFrequently: true });
  oc.imageSmoothingEnabled = true;
  oc.imageSmoothingQuality = 'high';
  oc.drawImage(img, 0, 0, tw, th);
  return { w: tw, h: th, data: oc.getImageData(0, 0, tw, th).data };
}

/** Load the chosen image file and colour-match it (runs automatically when a file or the size changes). */
function processUpload() {
  const file = $('imgUpload').files[0];
  if (!file) { toast('Choose an image file first'); return; }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    state.pixelImage = img;
    resampleImage();
    toast(`${state.pixels.w} × ${state.pixels.h} blocks, ${state.pixels.used.length} colours`);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    reportError(new Error(`Could not load "${file.name}" as an image`));
  };
  img.src = url;
}

/** Downsample the loaded image to the chosen size and colour-match it. */
function resampleImage() {
  if (!state.pixelImage) return;
  state.pixelSource = downsample(state.pixelImage, int('resValue', 64, 4, pixelMaxRes()), $('preserveAspect').checked);
  requantize();
}

/** Re-run colour matching for the loaded image with the current options. */
function requantize() {
  const src = state.pixelSource;
  if (!src) return;
  const useGround = $('pixelUseGround').checked, dither = $('pixelDither').checked;
  const choice = $('pixelEnv').value, target = $('pixelTarget').value;
  // "Auto" picks the environment whose colours (incl. its ground) reproduce the image best
  const candidates = (choice === 'auto' ? ENVIRONMENTS : [choice]).map(env => {
    const palette = pixelPalette(target, env, useGround);
    return { env, palette, score: quantize(src, palette, false, Math.max(1, Math.floor(src.w * src.h / 40000))).error };
  });
  const best = candidates.reduce((a, b) => b.score < a.score ? b : a);
  const { cells } = quantize(src, best.palette, dither);

  const counts = new Map();
  for (const c of cells) if (c >= 0) counts.set(c, (counts.get(c) || 0) + 1);
  state.pixels = {
    w: src.w, h: src.h, cells, env: best.env, palette: best.palette, target,
    background: target === 'preview' ? PREVIEW_COLORS.background : groundRgb(best.env),
    used: [...counts].sort((a, b) => b[1] - a[1]).map(([index, count]) => ({ ...best.palette[index], count })),
  };
  if (target === 'preview') planPreview();
  showPixelView();
  showTargetOptions();
  refreshPixelStats();
  drawPixelPreview();
  renderPixelLegend();
}

/** Map-preview rank per pixel (0 empty, 1 base, 2 checkpoint, 3 start, 4 finish). */
const PREVIEW_ID_RANK = { [BLOCK.ROAD]: 1, [BLOCK.CHECKPOINT]: 2, [BLOCK.START]: 3, [BLOCK.FINISH]: 4 };
function previewRanks() {
  const { w, h, cells, palette } = state.pixels;
  const W = w, H = h, rank = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = cells[y * w + x];
    if (c >= 0 && palette[c].id !== null) rank[y * W + x] = PREVIEW_ID_RANK[palette[c].id];
  }
  return { W, H, rank };
}

/**
 * Work out the fewest parts that paint the colour-matched picture into the map preview
 * (js/pixel-cover.js). The planner runs in a Web Worker, so even big pictures never make the page
 * stutter: a first plan arrives quickly, then better plans - and a tighter proof of the minimum - keep
 * arriving for the chosen number of seconds (or until the plan is proven optimal).
 * state.pixels.planInfo = { size, lb, proven, plan: Int32Array [shapeIndex, px, pz, ...], final }.
 */
let coverWorker;        // undefined = not tried yet, false = unavailable (use the main thread)
let planSeq = 0;
function planPreview() {
  const px = state.pixels, id = ++planSeq, t0 = performance.now();
  const { W, H, rank } = previewRanks();
  Object.assign(px, { planId: id, planInfo: null, optimizing: true, planPixels: rank.reduce((n, r) => n + (r > 0), 0) });
  px.planReady = new Promise(res => { px.resolvePlan = res; });
  px.onPlan = info => {
    if (state.pixels !== px || px.planId !== id) return;   // a newer image / setting took over
    if (!px.planInfo) { dbg(`Preview plan: first ${info.size} parts for ${px.planPixels} pixels (${Math.round(performance.now() - t0)} ms)`); px.resolvePlan(); }
    px.planInfo = info;
    px.optimizing = !info.final;
    if (info.final) dbg(`Preview plan: ${info.size} parts, proven minimum ${info.lb}${info.proven ? ' - optimal' : ''} (${((performance.now() - t0) / 1000).toFixed(1)} s)`, 'ok');
    refreshPixelStats();
  };
  if (coverWorker === undefined) {
    coverWorker = startCoverWorker() || false;
    if (coverWorker) {
      coverWorker.onmessage = e => { if (state.pixels?.planId === e.data.id) state.pixels.onPlan(e.data); };
      coverWorker.onerror = e => {
        // e.g. workers blocked: fall back to planning on the page
        dbg('Planner worker failed (' + (e.message || 'error') + ') - planning on the page instead', 'warn');
        coverWorker = false;
        if (state.pixels?.target === 'preview') planPreview();
      };
    }
  }
  const ms = num('pixelOptimizeSec', 5) * 1000;
  if (coverWorker) coverWorker.postMessage({ type: 'plan', id, w: W, h: H, rank, ms }, [rank.buffer]);
  else planOnPage(px, id, W, H, rank, ms);
}

/** Give the planner more time, carrying on from its current plan. */
function continuePlan() {
  const px = state.pixels;
  if (!px?.planInfo || px.target !== 'preview' || px.planInfo.proven) return;
  const ms = num('pixelOptimizeSec', 5) * 1000;
  px.optimizing = ms > 0;
  if (coverWorker) coverWorker.postMessage({ type: 'more', id: px.planId, ms });
  else px.pagePlanner?.more(ms);
  refreshPixelStats();
}

/** Main-thread fallback: the same planner in ~30 ms slices with pauses, so the page stays responsive. */
function planOnPage(px, id, w, h, rank, ms) {
  setTimeout(() => {
    const planner = COVER_LIB.previewPlanner(w, h, rank);
    let until = performance.now() + ms, running = false;
    const report = final => {
      const plan = planner.plan(), flat = new Int32Array(plan.length * 3);
      plan.forEach((p, i) => { flat[3 * i] = p.shape.gi; flat[3 * i + 1] = p.px; flat[3 * i + 2] = p.pz; });
      px.onPlan({ id, size: planner.size(), lb: planner.lowerBound(), proven: planner.proven(), plan: flat, final });
    };
    const tick = () => {
      if (px.planId !== id) return;
      const before = planner.size();
      if (!planner.proven()) planner.improve(30);
      const done = performance.now() >= until || planner.proven();
      if (done) { running = false; report(true); return; }
      if (planner.size() !== before) report(false);
      setTimeout(tick, 12);
    };
    px.pagePlanner = { more(extra) { until = performance.now() + extra; if (!running) { running = true; setTimeout(tick, 0); } } };
    report(ms <= 0 || planner.proven());
    if (ms > 0) px.pagePlanner.more(ms);
  }, 0);
}

/** The current plan as [{ shape, px, pz }]. */
function previewPlan() {
  const flat = state.pixels.planInfo.plan, out = [];
  for (let i = 0; i < flat.length; i += 3) out.push({ shape: PREVIEW_SHAPES[flat[i]], px: flat[i + 1], pz: flat[i + 2] });
  return out;
}

/** Number of parts the generated track will contain (excluding the start block of the in-game target); null while planning. */
function pixelPartCount() {
  const { cells, palette, target, planInfo } = state.pixels;
  if (target === 'preview') return planInfo ? planInfo.size : null;
  let blocks = 0;
  for (const c of cells) if (c >= 0 && palette[c].id !== null) blocks++;
  return blocks;
}

function refreshPixelStats() {
  if (state.mode !== 'pixel' || !state.pixels) return;
  const { w, h, cells, palette } = state.pixels;
  let filled = 0;
  for (const c of cells) if (c >= 0 && palette[c].id !== null) filled++;
  const blocks = pixelPartCount();
  setStat('A', filled.toLocaleString());
  setStat('B', state.pixels.used.filter(p => p.id !== null).length);
  setStat('C', state.pixels.env);
  setStat('D', state.pixels.target === 'preview' ? 'Map preview' : 'In game');
  $('pixCount').textContent = blocks === null ? '…' : blocks.toLocaleString();
  $('pixRatio').textContent = blocks ? (filled / blocks).toFixed(2) : '-';
  $('pixOptimizing').hidden = !state.pixels.optimizing;
  // the proof: no plan can use fewer blocks than the lower bound
  const info = state.pixels.target === 'preview' ? state.pixels.planInfo : null;
  $('pixProof').hidden = !info;
  if (info) {
    $('pixLb').textContent = info.lb.toLocaleString();
    $('pixLbLabel').textContent = info.proven ? 'Proven minimum - this plan is optimal'
      : `Proven minimum - plan is within ${(100 * (info.size - info.lb) / Math.max(1, info.lb)).toFixed(1)}%`;
    $('pixProof').classList.toggle('optimal', info.proven);
  }
  $('pixW').textContent = w;
  $('pixH').textContent = h;
}

const groundRgb = env => PIXEL_PALETTE[env].find(p => p.id === null).rgb;
const cssRgb = rgb => `rgb(${rgb.join(',')})`;

/**
 * Preview using the colours the blocks really have in the game (empty cells show the ground).
 * The canvas holds one pixel per block and is scaled up crisply (image-rendering: pixelated) to fit
 * the stage.
 */
function drawPixelPreview() {
  const cvs = $('previewCanvas');
  if (!state.pixels) return;
  const { w, h, cells, palette, background } = state.pixels;
  cvs.width = w; cvs.height = h;
  const ctx = cvs.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const rgb = cells[i] < 0 ? background : palette[cells[i]].rgb;
    img.data.set(rgb, i * 4);
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  fitPixelPreview();
}

/** Scale the preview canvas to the largest size that fits its box. */
function fitPixelPreview() {
  const cvs = $('previewCanvas'), box = cvs.parentElement;
  if (!state.pixels || !box.clientWidth) return;
  const pad = 36, { w, h } = state.pixels;
  const scale = Math.max(1, Math.min((box.clientWidth - pad) / w, (box.clientHeight - pad) / h));
  cvs.style.width = Math.floor(w * scale) + 'px';
  cvs.style.height = Math.floor(h * scale) + 'px';
}

/** Options that only apply to one target (e.g. the block-saving search for the map preview). */
/**
 * Largest picture per target, in blocks along the longest side. The game draws map previews 1:1 up
 * to 1024 × 1024 pixels (larger tracks get clipped); one block per pixel in the game gets heavy
 * long before that.
 */
const PIXEL_MAX_RES = { preview: 1024, game: 256 };
const pixelMaxRes = () => PIXEL_MAX_RES[$('pixelTarget').value] || 256;

/** Show the options of the chosen target and apply its size limit; true if the size had to shrink. */
function showTargetOptions() {
  const target = $('pixelTarget').value, max = pixelMaxRes();
  for (const el of document.querySelectorAll('.only-preview')) el.hidden = target !== 'preview';
  $('resRange').max = max; $('resValue').max = max;
  if (+$('resValue').value > max) { $('resValue').value = $('resRange').value = max; return true; }
  return false;
}

function renderPixelLegend() {
  const { used, env } = state.pixels;
  $('pixelEnvInfo').textContent = `Environment: ${env}` + ($('pixelEnv').value === 'auto' ? ' (best match)' : '');
  $('pixelLegend').replaceChildren(...used.map(p => {
    const row = document.createElement('div');
    row.className = 'map-row';
    const sw = document.createElement('div');
    sw.className = 'swatch';
    sw.style.background = cssRgb(p.rgb);
    const label = document.createElement('span');
    label.textContent = p.id === null ? 'Empty (no block)'
      : `${BLOCK_LABELS[p.id]} · ID ${p.id}` + (p.color ? `, colour ${p.color}` : '');
    const count = document.createElement('span');
    count.className = 'legend-count';
    count.textContent = p.count.toLocaleString();
    row.append(sw, label, count);
    return row;
  }));
}

// ── Track generation ───────────────────────────────
/**
 * Image x → +X, image y → +Z, i.e. upright when seen from above with north up.
 * Map preview: the planned parts (often one part paints many pixels). In-game view: one block per pixel.
 */
function buildPixelLines() {
  if (!state.pixels) return [];
  const ox = int('offsetX'), oy = int('offsetY'), oz = int('offsetZ');
  const { w, h, cells, palette, target } = state.pixels;
  if (target === 'preview') {
    // the best plan found so far; whole-block offsets keep the parts aligned with the 4 × 4-unit pixel grid
    return previewPartsToLines(previewPlan(), Math.round(ox / CS) * CS, oy, Math.round(oz / CS) * CS);
  }
  const groups = new Map();
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    const c = cells[py * w + px];
    if (c < 0 || palette[c].id === null) continue;   // transparent / ground-coloured: leave empty
    if (!groups.has(c)) groups.set(c, { id: palette[c].id, color: palette[c].color, rot: 0, points: [] });
    groups.get(c).points.push({ x: ox + px * CS, y: oy, z: oz + py * CS });
  }
  const lines = [...groups.values()];
  // For driving, the game needs a start block: park one just outside the picture's top-left corner.
  if (lines.length) lines.push({ id: BLOCK.START, rot: 0, points: [{ x: ox - 2 * CS, y: oy, z: oz - 2 * CS }] });
  return lines;
}

async function generatePixel() {
  if (!state.pixels) { toast('Choose an image first'); return; }
  if (state.pixels.target === 'preview' && !state.pixels.planInfo) { log('Planning…', 'warn'); await state.pixels.planReady; }
  const lines = buildPixelLines();
  if (!lines.length) { toast('Nothing to build - every pixel matches the empty background'); return; }
  log('Compressing…', 'warn');
  dbg(`=== Pixel Generate (${state.pixels.env}) ===`);
  try {
    const env = ENVIRONMENTS.indexOf(state.pixels.env);
    emitCode(await encodeTrack(lines, text('pixelTrackName', 'Pixel Art'), text('pixelAuthor', 'Builder'), env), lines);
    refreshPixelStats();
    toast(state.pixels.optimizing ? 'Generated with the best plan so far - still searching for fewer blocks, generate again when it finishes'
      : 'Pixel art track generated!');
  } catch (e) {
    reportError(e);
  }
}

function initPixel() {
  for (const id of ['pixelEnv', 'pixelUseGround', 'pixelDither']) $(id).addEventListener('change', requantize);
  $('pixelTarget').addEventListener('change', () => { if (showTargetOptions()) resampleImage(); else requantize(); });
  showTargetOptions();
  // a new file is processed straight away
  const drop = $('imgDrop');
  $('imgUpload').addEventListener('change', () => {
    const file = $('imgUpload').files[0];
    drop.classList.toggle('has-file', !!file);
    $('imgName').innerHTML = file ? '<b></b>' : '<b>Drop an image</b> or click to choose';
    if (file) { $('imgName').firstChild.textContent = file.name; processUpload(); }
  });
  drop.addEventListener('dragover', () => drop.classList.add('over'));
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'));
  // size: slider and number box stay in step; re-sample shortly after the last change
  let resTimer;
  const resChanged = () => { clearTimeout(resTimer); resTimer = setTimeout(resampleImage, 120); };
  $('resRange').addEventListener('input', () => { $('resValue').value = $('resRange').value; resChanged(); });
  $('resValue').addEventListener('change', () => { $('resRange').value = $('resValue').value; resChanged(); });
  $('preserveAspect').addEventListener('change', resampleImage);
  bindRangeOutput('pixelOptimizeSec', v => v + ' s');
  // more time: carry on from the current plan rather than starting over
  $('pixelOptimizeSec').addEventListener('change', continuePlan);
}
