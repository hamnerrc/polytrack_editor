'use strict';
// ══════════════════════════════════════════════════
// PIXEL ART - full-colour, matched to the game's real block colours
// ══════════════════════════════════════════════════
//
// Three targets:
//  - "preview": the map preview the game shows on a track's page before you enter it. The game
//    draws that picture itself, one pixel per block, with exactly five colours (see PREVIEW_COLORS).
//  - "game": flat on the ground in the 3D view. PIXEL_PALETTE (js/pixel-palette.js) holds the colour
//    every flat block really has on screen, measured per environment, plus the colour of bare ground.
//  - "upright": standing up like a painting, with the car spawning in front of it, facing it, at a
//    distance that frames it. Square pixels (blocks tipped onto their side, 4 × 4 units each) or fine
//    rows (flat blocks stacked, 4 units wide × 1 tall: 4× the detail up and down). The track's sun is
//    aimed at the picture at the angle whose lighting reproduces the image best; UPRIGHT_PALETTE
//    (js/pixel-palette-upright.js) holds the measured colours for each sun angle.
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

/**
 * Palette of an upright picture: [{ id, color, axis, rgb, lab }] for one environment, pixel style
 * ('square' / 'rows'), sun angle (index into UPRIGHT_SUN_PHIS) and fog (0-1, from the picture's
 * distance). Faces that look the same are merged.
 */
function uprightPalette(envName, style, phiIndex, fog) {
  const out = [];
  for (const e of UPRIGHT_PALETTE[envName]) {
    if (e.style !== style) continue;
    const rgb = uprightFogged(e.rgb[phiIndex], fog);
    if (out.some(o => Math.max(...o.rgb.map((v, k) => Math.abs(v - rgb[k]))) <= 3)) continue;
    out.push({ id: e.id, color: e.color, axis: e.axis, rgb, lab: rgbToOklab(rgb) });
  }
  return out;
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

// ── Colours the blocks can't show well ─────────────
// Warned about, never refused: the picture is still built from the closest colours.
const HARD_COLOUR_DIST = 0.15;   // weighted OKLab distance (as in nearest): clearly a different colour
const HARD_COLOUR_SHARE = 0.2;   // warn when at least this share of the picture is that far off

/**
 * Share of the samples whose colour is far from every palette colour, and the main such colours.
 * each(fn) calls fn(r, g, b) for every sample (pictures: opaque pixels; models: shell voxels).
 */
function hardColourStats(each, palette) {
  const cache = new Map(), groups = new Map();
  let n = 0, bad = 0;
  each((r, g, b) => {
    const key = (r >> 3) << 10 | (g >> 3) << 5 | (b >> 3);
    let m = cache.get(key);
    if (!m) { m = nearest(palette, [r, g, b]); cache.set(key, m); }
    n++;
    if (Math.sqrt(m.dist) <= HARD_COLOUR_DIST) return;
    bad++;
    const gk = (r >> 5) << 6 | (g >> 5) << 3 | (b >> 5);   // similar colours together (8 levels per channel)
    const gr = groups.get(gk) || { n: 0, r: 0, g: 0, b: 0 };
    gr.n++; gr.r += r; gr.g += g; gr.b += b;
    groups.set(gk, gr);
  });
  const top = [...groups.values()].sort((a, b) => b.n - a.n).slice(0, 3).map(gr => {
    const rgb = [gr.r / gr.n, gr.g / gr.n, gr.b / gr.n].map(Math.round);
    return { rgb, share: gr.n / n, closest: palette[nearest(palette, rgb).index].rgb };
  });
  return { share: n ? bad / n : 0, top };
}

/** hardColourStats over the opaque pixels of a picture (at most ~200k of them). */
function hardColours(src, palette) {
  const { w, h, data } = src, step = Math.max(1, Math.floor(w * h / 200000));
  return hardColourStats(fn => {
    for (let i = 0; i < w * h; i += step) if (data[i * 4 + 3] >= 128) fn(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
  }, palette);
}

/**
 * Show (or hide) the "colours the blocks can't show well" warning in el. what: "of the picture" etc.;
 * intro replaces the opening "About N %"; extra is appended.
 */
function renderColourWarning(el, hc, what, { intro = null, extra = '' } = {}) {
  if (!hc || hc.share < HARD_COLOUR_SHARE) { el.hidden = true; return; }
  const sw = rgb => { const s = document.createElement('span'); s.className = 'swatch inline'; s.style.background = cssRgb(rgb); s.title = cssRgb(rgb); return s; };
  const pct = Math.round(hc.share * 100);
  el.replaceChildren(`${intro ? intro(pct) : `About ${pct} %`} ${what} is in colours PolyTrack's blocks can't show well: `,
    ...hc.top.flatMap((t, i) => [i ? ', ' : '', sw(t.rgb), ' becomes ', sw(t.closest)]),
    `. It is still built from the closest colours, but those parts won't look as good.` + extra);
  el.hidden = false;
}

/** The warning under "Colours" when much of the picture is in colours the blocks can't show well. */
function updateColorWarning() {
  const preview = state.pixels?.target === 'preview';
  renderColourWarning($('colorWarn'), state.pixels?.hardColours, 'of the picture', {
    intro: preview ? pct => `The map preview has only 5 colours, so about ${pct} %` : null,
    extra: $('pixelDither').checked || preview ? '' : ' Dithering can help: it mixes block colours.',
  });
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
function downsample(img, res, keepAspect, rowsPerPixel = 1) {
  let tw = res, th = res;
  if (keepAspect) {
    if (img.width >= img.height) th = Math.round(img.height * (res / img.width));
    else tw = Math.round(img.width * (res / img.height));
  }
  tw = clamp(tw, 1, pixelMaxRes()); th = clamp(th, 1, pixelMaxRes()) * rowsPerPixel;   // fine rows: 4 per square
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
    state.pixelImageName = file.name;
    showTargetOptions();   // the map-preview size limit depends on the image's shape
    resampleImage();
    toast(`${state.pixels.w} × ${state.pixels.h} blocks, ${state.pixels.used.length} colours`);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    // not a program error: say what to do, and keep the picture that was loaded before (if any)
    const msg = `"${file.name}" isn't an image the browser can open. Choose a PNG, JPG, GIF or WebP file.`;
    log(msg, 'err');
    toast(msg);
    $('imgDrop').classList.toggle('has-file', !!state.pixelImage);
    $('imgName').innerHTML = state.pixelImage ? '<b></b>' : '<b>Drop an image</b> or click to choose';
    if (state.pixelImage) $('imgName').firstChild.textContent = state.pixelImageName || 'previous image';
  };
  img.src = url;
}

/** Downsample the loaded image to the chosen size and colour-match it. */
function resampleImage() {
  if (!state.pixelImage) return;
  state.pixelSource = downsample(state.pixelImage, int('resValue', 64, 4, pixelMaxRes()), $('preserveAspect').checked, uprightRows() ? 4 : 1);
  state.pixelSource.rowsPerPixel = uprightRows() ? 4 : 1;
  requantize();
}

/** Re-run colour matching for the loaded image with the current options. */
function requantize() {
  const src = state.pixelSource;
  if (!src) return;
  const useGround = $('pixelUseGround').checked, dither = $('pixelDither').checked;
  const choice = $('pixelEnv').value, target = $('pixelTarget').value;
  const style = $('uprightStyle').value;
  if ((src.rowsPerPixel || 1) !== (uprightRows() ? 4 : 1)) { resampleImage(); return; }   // fine rows need 4× the rows
  // "Auto" picks the environment whose colours (incl. its ground) reproduce the image best;
  // upright pictures also try every measured sun angle
  const sample = Math.max(1, Math.floor(src.w * src.h / (target === 'upright' ? 15000 : 40000)));
  const candidates = [];
  for (const env of choice === 'auto' ? ENVIRONMENTS : [choice]) {
    if (target === 'upright') {
      const { seenFog } = uprightLayout(src.w, src.h, style);
      UPRIGHT_SUN_PHIS.forEach((phi, k) => {
        const palette = uprightPalette(env, style, k, seenFog);
        candidates.push({ env, palette, phi, score: quantize(src, palette, false, sample).error });
      });
    } else {
      const palette = pixelPalette(target, env, useGround);
      candidates.push({ env, palette, score: quantize(src, palette, false, sample).error });
    }
  }
  const best = candidates.reduce((a, b) => b.score < a.score ? b : a);
  const { cells } = quantize(src, best.palette, dither);

  const counts = new Map();
  for (const c of cells) if (c >= 0) counts.set(c, (counts.get(c) || 0) + 1);
  state.pixels = {
    w: src.w, h: src.h, cells, env: best.env, palette: best.palette, target,
    style: target === 'upright' ? style : null, phi: best.phi ?? null,
    ...(target === 'upright' ? (({ fog, seenFog, fogOff, lookAround, tooBig }) => ({ fog, seenFog, fogOff, lookAround, tooBig }))(uprightLayout(src.w, src.h, style)) : { fog: 0, seenFog: 0 }),
    aspect: target === 'upright' && style === 'rows' ? 0.25 : 1,   // pixel height / width
    background: target === 'preview' ? PREVIEW_COLORS.background : target === 'upright' ? UPRIGHT_SKY : groundRgb(best.env),
    used: [...counts].sort((a, b) => b[1] - a[1]).map(([index, count]) => ({ ...best.palette[index], count })),
    hardColours: hardColours(src, best.palette),
  };
  if (target === 'preview') planPreview();
  scheduleCode('pixel', 0);
  showPixelView();
  showTargetOptions();
  refreshPixelStats();
  drawPixelPreview();
  renderPixelLegend();
  updateColorWarning();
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
    const first = !px.planInfo;
    if (first) { dbg(`Preview plan: first ${info.size} parts for ${px.planPixels} pixels (${Math.round(performance.now() - t0)} ms)`); px.resolvePlan(); }
    px.planInfo = info;
    // keep the code in step with the plan: at once for the first and the final plan, otherwise every few seconds
    const now = performance.now();
    if (first || info.final || now - (px.codeAt || 0) > 2500) { px.codeAt = now; scheduleCode('pixel', 0); }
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
  const px = state.pixels;
  setStat('D', px.target === 'preview' ? 'Map preview' : px.target === 'game' ? 'In game' : `Upright · sun ${px.phi}° · ` + (px.lookAround ? 'look around, fog off' : px.fogOff ? 'fog off' : `fog ${Math.round(px.fog * 100)}%`));
  $('pixCount').textContent = blocks === null ? '…' : blocks.toLocaleString();
  $('pixRatio').textContent = blocks ? (filled / blocks).toFixed(2) : '-';
  $('pixRatio').parentElement.hidden = px.target !== 'preview';   // one block per pixel elsewhere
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
  const pad = 36, { w, aspect = 1 } = state.pixels, h = state.pixels.h * aspect;   // fine rows are 4× wider than tall
  const scale = Math.max(1, Math.min((box.clientWidth - pad) / w, (box.clientHeight - pad) / h));
  cvs.style.width = Math.floor(w * scale) + 'px';
  cvs.style.height = Math.floor(h * scale) + 'px';
}

/**
 * Largest picture per target, in blocks along the longest side. In the game there is no
 * simplification - every block is there to see - so in-game pictures go up to 2048 (fine rows: 512
 * squares wide, i.e. up to 2048 rows). The map preview is limited by what the game can show (below).
 */
const PIXEL_MAX_RES = { preview: 1024, game: 2048, upright: 2048, uprightRows: 512 };
const uprightRows = () => $('pixelTarget').value === 'upright' && $('uprightStyle').value === 'rows';
const pixelMaxRes = () => PIXEL_MAX_RES[uprightRows() ? 'uprightRows' : $('pixelTarget').value] || 256;

/**
 * The game shows a track's map preview on its track page in a box of at most 310 × 210 points
 * (measured: that size on any window from 1440 × 900 up, smaller on small windows), scaled down with
 * pixelated (nearest-neighbour) scaling. A bigger picture just loses rows and columns there - the
 * editor's preview would promise detail the game throws away. The useful size is where the picture
 * still fits that box one pixel per screen pixel: 310 × 210 times this screen's pixel density (2 on
 * most laptops and phones), for this image's shape. Going past it is allowed, with a warning.
 * (1024 is the game's own limit: it crops larger previews.)
 */
const GAME_THUMB_BOX = { w: 310, h: 210 };
function previewUsefulRes() {
  const dpr = clamp(window.devicePixelRatio || 1, 1, 3);
  const bw = Math.floor(GAME_THUMB_BOX.w * dpr), bh = Math.floor(GAME_THUMB_BOX.h * dpr);
  const img = state.pixelImage;
  if (!$('preserveAspect').checked) return bh;   // square picture
  if (!img) return bw;
  // longest side = res; the other side scales with the image
  return img.width >= img.height ? Math.min(bw, Math.floor(bh * img.width / img.height))
    : Math.min(bh, Math.floor(bw * img.height / img.width));
}

/** Show the options of the chosen target and apply its size limit; true if the size had to shrink. */
function showTargetOptions() {
  const target = $('pixelTarget').value, max = pixelMaxRes();
  for (const el of document.querySelectorAll('.only-preview')) el.hidden = target !== 'preview';
  for (const el of document.querySelectorAll('.only-upright')) el.hidden = target !== 'upright';
  for (const el of document.querySelectorAll('.not-upright')) el.hidden = target === 'upright';
  for (const el of document.querySelectorAll('.only-game')) el.hidden = target !== 'game';
  $('resRange').max = max; $('resValue').max = max;
  // mark the sizes where a warning starts on the slider (map preview: what the game can show;
  // upright: where fog has to be turned off, and the game's view distance)
  const ticks = $('resTicks');
  ticks.replaceChildren(...(target === 'preview' ? [previewUsefulRes()] : target === 'upright' ? uprightLimits() : []).map(v => {
    const o = document.createElement('option');
    o.value = v;
    return o;
  }));
  const shrank = +$('resValue').value > max;
  if (shrank) $('resValue').value = $('resRange').value = max;
  updateResWarning();
  return shrank;
}

/** Picture size (w × h pixel rows) the size slider gives for the loaded image. */
function pictureSize(res) {
  const img = state.pixelImage, keep = $('preserveAspect').checked;
  let w = res, h = res;
  if (img && keep) { if (img.width >= img.height) h = Math.max(1, Math.round(img.height * res / img.width)); else w = Math.max(1, Math.round(img.width * res / img.height)); }
  return { w, h: h * (uprightRows() ? 4 : 1) };
}
/** Largest size (slider value) whose upright picture's layout passes `ok`. */
function uprightResFor(ok) {
  let lo = 4, hi = pixelMaxRes();
  while (lo < hi) { const m = (lo + hi + 1) >> 1; const { w, h } = pictureSize(m); if (ok(uprightLayout(w, h, $('uprightStyle').value))) lo = m; else hi = m - 1; }
  return lo;
}
/**
 * [largest size that stays clear with fog on, largest that fits the screen (fog off), largest whose
 * every corner the game draws when the player looks around].
 */
const uprightLimits = () => [uprightResFor(l => !l.fogOff), uprightResFor(l => !l.lookAround), uprightResFor(l => !l.tooBig)];

/**
 * Warn (while the slider moves) when a bigger picture won't help: a map preview bigger than the game
 * can show, or an upright picture so big (so far away) that the game's fog washes it out.
 */
function updateResWarning() {
  const warn = $('resWarn'), target = $('pixelTarget').value, res = int('resValue', 64);
  updateGameStartHint();
  if (target === 'upright') {
    const { w, h } = pictureSize(res), { D, fog, fogOff, lookAround, tooBig } = uprightLayout(w, h, $('uprightStyle').value);
    const m = Math.round(D * UNIT_METRES).toLocaleString(), [clear, fits, drawn] = uprightLimits();
    const view = (UPRIGHT_FOG.far * UNIT_METRES).toLocaleString();
    warn.hidden = !fogOff;
    warn.textContent = tooBig
      ? `Too big to see: even from right in front of it, the corners of a picture this size are more than ${view} m away, past the game's view distance, so they are never drawn. Up to ${drawn} every part can be seen.`
      : lookAround
        ? `Past ${fits} the picture is bigger than the screen: it stands ${m} m away, as far as it can while even its farthest corner stays inside the game's ${view} m view distance. Players see the middle from the start and look around for the rest: in PolyTrack press / for the spectator camera, hold W for a second to move off the start block (it hides the bottom of the picture), then drag with the mouse to look around. Fog has to be off (Settings → Fog → Off). Works up to ${drawn}.`
        : `Past ${clear}, players have to turn fog off: to fit the screen a bigger picture stands farther away (this one ${m} m), and with fog on it would be ${Math.round(fog * 100)}% fogged (pale blue). Colours are matched for fog off (in PolyTrack: Settings → Fog → Off). Up to ${fits} the whole picture fits the screen; up to ${drawn} if players look around.`;
    return;
  }
  if (target !== 'preview') { warn.hidden = true; return; }
  const useful = previewUsefulRes();
  const dpr = clamp(window.devicePixelRatio || 1, 1, 3);
  warn.hidden = res <= useful;
  warn.textContent = `Past ${useful} this won't help: the game shows map previews at most ${GAME_THUMB_BOX.w} × ${GAME_THUMB_BOX.h} points`
    + (dpr > 1 ? ` (${Math.floor(GAME_THUMB_BOX.w * dpr)} × ${Math.floor(GAME_THUMB_BOX.h * dpr)} pixels on this screen)` : '')
    + `, so it shrinks bigger pictures and rows and columns of pixels disappear. It will look worse than this preview, and uses more blocks.`;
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
      : `${BLOCK_LABELS[p.id]} · ID ${p.id}` + (p.color ? `, colour ${p.color}` : '')
        + (state.pixels.target === 'upright' ? (state.pixels.style === 'rows' ? ' · flat, stacked' : ' · on its side') : '');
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
  const ox = int('offsetX', 0, -OFFSET_MAX, OFFSET_MAX), oy = int('offsetY', 0, -OFFSET_MAX, OFFSET_MAX), oz = int('offsetZ', 0, -OFFSET_MAX, OFFSET_MAX);
  const { w, h, cells, palette, target } = state.pixels;
  if (target === 'upright') return uprightLines(state.pixels, ox, oy, oz);
  if (target === 'preview') {
    // the best plan found so far; whole-block offsets keep the parts aligned with the 4 × 4-unit pixel grid
    return previewPartsToLines(previewPlan(), Math.round(ox / CS) * CS, oy, Math.round(oz / CS) * CS);
  }
  // one line per colour, positions packed [x, y, z, ...] (pictures go up to 2048 × 2048 blocks)
  const counts = new Uint32Array(palette.length);
  for (const c of cells) if (c >= 0 && palette[c].id !== null) counts[c]++;
  const lines = [], byColour = [];
  palette.forEach((p, c) => {
    if (!counts[c]) return;
    byColour[c] = { id: p.id, color: p.color, rot: 0, packed: new Int32Array(counts[c] * 3), n: 0, unique: true };
    lines.push(byColour[c]);
  });
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    const c = cells[py * w + px];
    if (c < 0 || palette[c].id === null) continue;   // transparent / ground-coloured: leave empty
    const l = byColour[c], i = l.n++ * 3;
    l.packed[i] = ox + px * CS; l.packed[i + 1] = oy; l.packed[i + 2] = oz + py * CS;
  }
  // The game needs a start block. "sky": high above the middle of the picture, to look down on it;
  // "side": on the ground just outside the picture's top-left corner, to drive onto it.
  if (lines.length) {
    const start = $('gameStart').value === 'side' ? { x: ox - 2 * CS, y: oy, z: oz - 2 * CS }
      : { x: ox + 2 * w - 2, y: oy + skyStartLayout(w, h).H, z: oz + 2 * h - 2 };   // blocks sit at ox + 4i: centre ox + 2(w-1)
    lines.push({ id: BLOCK.START, rot: 0, points: [start] });
  }
  return lines;
}

// ── Flat in-game pictures seen from the sky ────────
// The spectator camera (in PolyTrack: "/") starts where the car's camera is and can look straight down
// (drag with the mouse). With the start floating above the middle of the picture, looking down from there
// shows all of it: 70° vertical field of view on a 16:10 screen (wider screens just show more around it).
// The car faces -Z, so the top of the picture is at the top of the screen.
const SKY_VIEW = { tanHalfV: Math.tan(35 * Math.PI / 180), aspect: 1.6, margin: 0.92 };
// Right on top of the start block it hides the middle of the view, so players rise a little: Shift + C
// for about a second (400 m/s = 80 units a second; in PolyTrack 0.6.3 the spectator camera's C key
// moves it up and Z down, the other way round from the names in its key settings - measured). The
// start is that much lower than the height the picture is planned to be seen from.
const SKY_RISE = 80;   // units
/**
 * Where the start goes above a flat picture of w × h blocks (4 × 4 units each): `view` is the camera
 * height above the picture (after rising) from which looking straight down shows the whole picture -
 * or, if that would be out of the camera's range, as much as fits; H is the start's height.
 */
function skyStartLayout(w, h) {
  const t = SKY_VIEW.tanHalfV * SKY_VIEW.margin;
  const fit = Math.max(2 * h / t, 2 * w / (t * SKY_VIEW.aspect));   // half sizes: 2w and 2h units
  const view = Math.min(UPRIGHT_VIEW_DEPTH, fit);
  return { H: Math.round(Math.max(12, view - SKY_RISE)), view, fits: fit <= UPRIGHT_VIEW_DEPTH, fog: uprightFogAt(view) };
}

/** Explain where the start is for flat in-game pictures (and what players do to see the picture). */
function updateGameStartHint() {
  const hint = $('gameStartHint');
  if ($('pixelTarget').value !== 'game') return;
  if ($('gameStart').value === 'side') {
    hint.textContent = 'The car starts on the ground just outside the top-left corner, to drive onto the picture.';
    hint.classList.remove('warn-hint');
    return;
  }
  const { w, h } = pictureSize(int('resValue', 64)), { H, view, fits, fog } = skyStartLayout(w, h);
  const m = v => Math.round(v * UNIT_METRES).toLocaleString();
  const foggy = fog > UPRIGHT_FOG_WARN;
  hint.textContent = `The car starts ${m(H)} m above the middle of the picture. To see it in PolyTrack: press / for the spectator camera, `
    + `drag the mouse down to look straight down, then hold Shift + C for about a second to rise above the start block. `
    + (fits ? `From about ${m(view)} m up the whole picture fills the view.`
      : `At ${m(view)} m the camera can only just see the ground, and the picture is bigger than the view: look around or fly (W A S D) for the rest.`)
    + (foggy ? ` From that height the game's fog would cover ${Math.round(fog * 100)}% of it: turn fog off (Settings → Fog → Off).` : '');
  hint.classList.toggle('warn-hint', foggy || !fits);
}

/**
 * Track code for the current picture. Runs automatically whenever the picture or an option changes,
 * and again as the map-preview planner finds plans with fewer blocks (see scheduleCode).
 */
// ── Upright pictures ───────────────────────────────
// Where the game puts the chase camera when the car spawns on a start block at the origin, rotation 0
// (measured): 0.47 units up, 0.83 units behind, looking along -Z, 2° down, 70° vertical field of view.
const SPAWN_CAMERA = { up: 0.47, back: 0.83, pitchTan: 0.036, tanHalfV: Math.tan(35 * Math.PI / 180) };
/**
 * The part of the screen the picture should fill, as tangents of the view angle (screen centre = 0):
 * above the car (its roof reaches about -0.17) and below the top edge, and inside the sides of a
 * 16:10 window (wider windows just show more around it).
 */
const UPRIGHT_FRAME = { bottom: -0.12, top: 0.62, half: 0.92 * Math.tan(35 * Math.PI / 180) * 1.6 };
const UPRIGHT_SKY = [150, 196, 236];   // stand-in for the sky behind the picture in the editor preview

/**
 * The game's fog (three.js, read from the game's code and checked with photos from 400 and 1000 units):
 * the final sRGB colour is mixed with the fog colour by smoothstep(0, 2000, depth), depth in units along
 * the view direction; 2000 units = 10 000 m is also where the camera stops drawing. So a picture 400 units
 * away is only ~10 % fogged, 1000 units 50 %. The mix happens before the screen clips bright colours,
 * which is why UPRIGHT_PALETTE stores fog-free colours whose channels can exceed 255.
 */
const UPRIGHT_FOG = { far: 2000, rgb: [155, 208, 255] };
// Players can turn fog off (Settings → Fog); the camera still draws nothing past 2000 units. The
// camera looks 2° down, so the bottom of a picture is a little deeper than its centre: keep 1 % spare.
const UPRIGHT_VIEW_DEPTH = 0.99 * UPRIGHT_FOG.far;
// The far limit is a plane across the view (three.js clips on depth along the view direction), so a
// picture that fits the screen only needs its face inside that depth. A bigger one can only be seen
// by looking around (the spectator camera, "/"), and whatever the player turns to look at must then be
// inside the view distance in a straight line from the camera - its corners included.
// Closest it may stand (units, camera to face): any closer and the player is pressed against it.
// "Position in the world" limit. The game's track format stores coordinates in at most 3 bytes
// (up to 8,388,607 units); a code past that is rejected by the game as a whole.
const OFFSET_MAX = 1000000;
const UPRIGHT_MIN_D = 12;
// With more fog than this a picture is washed out: bigger pictures are made for fog off (with a warning)
const UPRIGHT_FOG_WARN = 1 / 3;
/** How much fog (0-1) covers something `depth` units in front of the camera. */
function uprightFogAt(depth) {
  const t = clamp(depth / UPRIGHT_FOG.far, 0, 1);
  return t * t * (3 - 2 * t);
}
/** On-screen colour of a fog-free colour (channels may exceed 255) seen through `fog` (0-1). */
function uprightFogged(rgb, fog) {
  const f = Math.min(1, fog);
  return rgb.map((v, k) => clamp(Math.round((1 - f) * v + f * UPRIGHT_FOG.rgb[k]), 0, 255));
}

/**
 * Where an upright picture of w × h pixels (rows: h fine rows) stands: camera → front face distance
 * D, bottom row height yb and front face zf (start block at the origin), and the fog it is seen through.
 * Units: a square pixel is 4 × 4, a fine row 4 wide × 1 tall.
 * Up to the view distance the picture fills the frame above the car. Past it the picture is bigger
 * than the screen ("lookAround"): its centre stays at the same place on screen, and it comes closer as
 * it grows, so that its farthest corner stays inside the view distance wherever the player looks.
 */
function uprightLayout(w, h, style) {
  const ph = style === 'rows' ? 1 : 4;                   // pixel height in units
  const Wp = 4 * w, Hp = ph * h;
  const F = UPRIGHT_FRAME, C = SPAWN_CAMERA, L = UPRIGHT_VIEW_DEPTH;
  // the picture's centre is k × D above the camera (screen tangent, corrected for the camera looking slightly down)
  const k = (F.top + F.bottom) / 2 - C.pitchTan;
  // camera → picture distance that fills the frame: the tighter of height and width decides
  const fit = Math.max(UPRIGHT_MIN_D, Hp / (F.top - F.bottom), (Wp / 2) / F.half);
  let D = fit, lookAround = false, tooBig = false;
  if (fit > L) {
    // farthest corner (a top corner) in range: D² + (Wp/2)² + (kD + Hp/2)² <= L²
    const a = 1 + k * k, b = k * Hp, c = (Wp / 2) ** 2 + (Hp / 2) ** 2 - L * L, disc = b * b - 4 * a * c;
    D = disc >= 0 ? (-b + Math.sqrt(disc)) / (2 * a) : -1;
    lookAround = true;
    if (D < UPRIGHT_MIN_D) { tooBig = true; D = UPRIGHT_MIN_D; }
  }
  const centreUp = D * k;
  // whole units; when looking around, round towards the camera so the corners stay in range
  const zf = lookAround ? Math.ceil(C.back - D) : Math.round(C.back - D);
  const depth = C.back - zf, fog = uprightFogAt(depth);
  const fogOff = lookAround || fog > UPRIGHT_FOG_WARN;
  const yb = Math.round(C.up + centreUp - Hp / 2);
  return {
    D: depth, yb, zf,
    fog,                                   // how much fog covers it with the game's fog on (the default)
    fogOff,                                // too much: made for players who turn fog off
    seenFog: fogOff ? 0 : fog,             // the fog its colours are matched for
    lookAround,                            // bigger than the screen: players look around to see it all
    tooBig,                                // corners out of range even standing right in front of it
    corner: Math.hypot(depth, Wp / 2, Math.max(Math.abs(yb - C.up), Math.abs(yb + Hp - C.up))),   // camera → farthest corner
  };
}

/**
 * Upright picture as track lines: the picture stands in a vertical plane facing +Z, the start block
 * (rotation 0, car looking -Z) sits in front of it, centred, at the distance and height that frame it.
 * The picture's bottom edge is below the camera, so for all but tiny pictures the start is raised
 * (a floating start platform) until the picture's bottom row is on or above the ground: the game
 * rejects a track with any block below ground.
 * Also returns the sun byte via px.sun.
 */
function uprightLines(px, ox, oy, oz) {
  const { w, h, cells, palette, style } = px;
  const { yb, zf } = uprightLayout(w, h, style);
  oy += Math.max(0, -(oy + yb));                           // bottom edge (cells from yb up) not below ground
  // one line per colour, positions packed [x, y, z, ...] (pictures go up to 2048 blocks per side)
  const counts = new Uint32Array(palette.length);
  for (const c of cells) if (c >= 0 && palette[c].id !== null) counts[c]++;
  const groups = new Map();
  palette.forEach((p, c) => {
    if (counts[c]) groups.set(c, { id: p.id, color: p.color, rot: 0, axis: style === 'rows' ? 0 : p.axis, packed: new Int32Array(counts[c] * 3), n: 0, unique: true });
  });
  for (let py = 0; py < h; py++) for (let x = 0; x < w; x++) {
    const c = cells[py * w + x];
    if (c < 0 || palette[c].id === null) continue;        // transparent: the sky shows through
    const p = palette[c], r = h - 1 - py, l = groups.get(c), i = l.n++ * 3;   // rows count from the bottom
    l.packed[i] = ox - 2 * w + 4 * x + 2;
    if (style === 'rows') { l.packed[i + 1] = oy + yb + r; l.packed[i + 2] = oz + zf - 2; }   // flat block: cells z-2..z+1, front face at z+2
    else { l.packed[i + 1] = oy + yb + 4 * r + 2; l.packed[i + 2] = oz + (p.axis === 4 ? zf - 1 : zf); }   // tipped: one unit thick
  }
  const lines = [...groups.values()];
  if (lines.length) lines.push({ id: BLOCK.START, rot: 0, points: [{ x: ox, y: oy, z: oz }] });
  // sun: compass angle of the face normal (+Z = 90°) turned by the chosen angle; byte = degrees / 2
  px.sun = ((Math.round((90 + (px.phi || 0)) / 2) % 180) + 180) % 180;
  return lines;
}

async function generatePixel() {
  const px = state.pixels;
  if (!px) { showNoCode('Choose an image to start'); return; }
  if (px.target === 'preview' && !px.planInfo) { showNoCode('Planning the blocks…'); return; }   // the plan schedules the code
  const lines = buildPixelLines();
  if (!lines.length) { showNoCode('Nothing to build - every pixel matches the empty background'); return; }
  dbg(`=== Pixel code (${px.env}) ===`);
  const env = ENVIRONMENTS.indexOf(px.env);
  emitCode(await encodeTrack(lines, text('pixelTrackName', 'Pixel Art'), text('pixelAuthor', 'Builder'), env, px.target === 'upright' ? px.sun : 0), lines);
  if (px.target === 'preview' && px.optimizing) log(`Code ready - ${state.code.length.toLocaleString()} characters (best plan so far; updates as fewer blocks are found)`, 'ok');
  refreshPixelStats();
}
CODE_MAKERS.pixel = generatePixel;

// Upright pictures need measured colours (js/pixel-palette-upright.js); runs before the option cards are built.
if (!UPRIGHT_PALETTE.Summer.length) document.querySelector('#pixelTarget option[value="upright"]')?.remove();

function initPixel() {
  for (const id of ['pixelEnv', 'pixelUseGround', 'pixelDither']) $(id).addEventListener('change', requantize);
  $('uprightStyle').addEventListener('change', () => { showTargetOptions(); resampleImage(); });
  $('gameStart').addEventListener('change', () => { updateGameStartHint(); scheduleCode('pixel', 0); });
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
  // the code is marked out of date straight away, so nobody copies the old size's code in between
  const resChanged = () => { clearTimeout(resTimer); resTimer = setTimeout(resampleImage, 120); if (state.pixelImage) scheduleCode('pixel', 2000); };
  $('resRange').addEventListener('input', () => { $('resValue').value = $('resRange').value; updateResWarning(); resChanged(); });
  $('resValue').addEventListener('change', () => {
    $('resValue').value = clamp(int('resValue', 64), 4, pixelMaxRes());
    $('resRange').value = $('resValue').value; updateResWarning(); resChanged();
  });
  $('preserveAspect').addEventListener('change', () => { showTargetOptions(); resampleImage(); });
  bindRangeOutput('pixelOptimizeSec', v => v + ' s');
  // more time: carry on from the current plan rather than starting over
  $('pixelOptimizeSec').addEventListener('change', continuePlan);
  for (const id of ['pixelTrackName', 'pixelAuthor', 'offsetX', 'offsetY', 'offsetZ'])
    for (const ev of ['input', 'change']) $(id).addEventListener(ev, () => scheduleCode('pixel', 400));
  // show the position that is really used (whole units, within the limit)
  for (const id of ['offsetX', 'offsetY', 'offsetZ'])
    $(id).addEventListener('change', () => { $(id).value = int(id, 0, -OFFSET_MAX, OFFSET_MAX); });
}
