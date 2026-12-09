'use strict';
// ══════════════════════════════════════════════════
// TRACK EDITOR: a track code + pictures and models, placed like in a map editor
// ══════════════════════════════════════════════════
// Load any track code (the game's own exports or this site's), then add to it:
//  · a picture in the map preview - the overhead thumbnail on the track's page, which ignores height:
//    built high above the highest part, so it never touches the road. Only parts that change nothing
//    in a race: plain parts and finish gates (unreachable up there); checkpoint colours only when the
//    track has checkpoints, and then with an order the track already has (any one of a number counts);
//    never start parts (a second start would put players there in multiplayer).
//  · an upright painting facing the start, framed above the car as seen from the spawn (the Pixel Art tab's
//    upright layout, but the track can't be raised: see editPaintingSpot), colours matched for its
//    distance (fog) and the sun.
//  · a 3D model from the 3D Model tab.
//  · scenery (js/scenery.js) all around, clear of the road, the other items and the view to the painting.
// The map shows the track's footprint (as the game's thumbnail does: start blue, checkpoints yellow,
// finish red) with the items on top: drag them, pan, zoom; the code below is the track with them.
// Coordinates: the game's units (1 block = 4 × 1 × 4), north (-Z) up on the map.

const EDIT = {
  track: null,        // editAnalyse(decoded)
  items: [],          // see editAdd*
  sel: -1,
  view: { cx: 0, cz: 0, scale: 2, fitted: false, mode: 'map' },   // map centre (units), pixels per unit; map / 3d / start
  drag: null,
  uid: 0,
  sun: null,          // the sun byte the code uses (a painting may set it)
};
const EDIT_SKY_GAP = 24;                   // units between the highest part and a map-preview picture
const EDIT_PAINT_CLEAR = 3;                // units of air between the track and a painting over it (the car drives under)
const EDIT_KIND = { other: 0, cp: 1, start: 2, finish: 3 };
const EDIT_COLORS = { other: [140, 150, 168], cp: [226, 192, 38], start: [51, 140, 224], finish: [209, 41, 41], ground: [33, 43, 88] };
const EDIT_FINISH_IDS = new Set(PART_CATALOG.filter(c => /Finish/.test(c.name)).map(c => c.id));
const EDIT_CATALOG = new Map(PART_CATALOG.map(c => [c.id, c]));

// ── Part footprints and turns (as the game does them) ──
/** A footprint tile (x, y, z) of a part turned by rotation / axis - the game's own rule. */
function rotateTile(x, y, z, rot, axis) {
  const neg = axis === 1 || axis === 3 || axis === 5;
  if (neg) {
    if (rot === 1) [x, z] = [-z - 1, x]; else if (rot === 2) [x, z] = [-x - 1, -z - 1]; else if (rot === 3) [x, z] = [z, -x - 1];
  } else if (rot === 1) [x, z] = [z, -x - 1]; else if (rot === 2) [x, z] = [-x - 1, -z - 1]; else if (rot === 3) [x, z] = [-z - 1, x];
  if (axis === 1) [x, y] = [-x - 1, -y - 1];
  else if (axis === 2) [x, y] = [y, -x - 1];
  else if (axis === 3) [x, y] = [-y - 1, x];
  else if (axis === 4) [y, z] = [-z - 1, y];
  else if (axis === 5) [y, z] = [z, -y - 1];
  return [x, y, z];
}
const editTileCache = new Map();
/** The tiles a part covers, relative to its grid point: Int32Array [x, y, z, ...]. */
function editPartTiles(id, rot, axis) {
  const key = id * 32 + axis * 4 + rot;
  let t = editTileCache.get(key);
  if (!t) {
    const base = EDIT_CATALOG.get(id)?.t || [0, 0, 0];
    t = new Int32Array(base.length);
    for (let i = 0; i < base.length; i += 3) t.set(rotateTile(base[i], base[i + 1], base[i + 2], rot, axis), i);
    editTileCache.set(key, t);
  }
  return t;
}
const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
/** A part's turn after k more quarter turns about +Y (k = 1: north becomes west): [rot, axis]. */
function turnOrient(rot, axis, k) {
  if (!(k & 3)) return [rot, axis];
  const q = qmul(PART_QUATS[0][k & 3], PART_QUATS[axis][rot]);
  for (let a = 0; a < 6; a++) for (let r = 0; r < 4; r++) {
    const p = PART_QUATS[a][r];
    if (Math.abs(p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3]) > 0.999) return [r, a];
  }
  return [rot, axis];
}
/** (dx, dz) after k quarter turns about +Y (k = 1: (0, -1) → (-1, 0)). */
function turnXZ(dx, dz, k) {
  k &= 3;
  return k === 0 ? [dx, dz] : k === 1 ? [dz, -dx] : k === 2 ? [-dx, -dz] : [-dz, dx];
}
/** Numeric key of a tile (the coordinates a track can reach), string past that. */
function tileKey(x, y, z) {
  return x > -524288 && x < 524288 && z > -524288 && z < 524288 && y >= 0 && y < 4096
    ? ((x + 524288) * 1048576 + (z + 524288)) * 4096 + y : `${x},${y},${z}`;
}
/** Every point of a line list: fn(x, y, z, line, pointIndex). */
function eachLinePoint(lines, fn) {
  for (const l of lines) {
    if (l.packed) for (let i = 0; i < l.packed.length; i += 3) fn(l.packed[i], l.packed[i + 1], l.packed[i + 2], l, i / 3);
    else l.points.forEach((p, i) => fn(p.x, p.y, p.z, l, i));
  }
}
/** Lines turned k quarter turns about (cx, cz) (whole units) and moved by (dx, dy, dz). */
function moveLines(lines, k, cx, cz, dx, dy, dz) {
  return lines.map(l => {
    const [rot, axis] = turnOrient(l.rot || 0, l.axis || 0, k);
    const out = { ...l, rot, axis };
    if (l.packed) {
      const q = new Int32Array(l.packed.length);
      for (let i = 0; i < q.length; i += 3) {
        const [x, z] = turnXZ(l.packed[i] - cx, l.packed[i + 2] - cz, k);
        q[i] = cx + x + dx; q[i + 1] = l.packed[i + 1] + dy; q[i + 2] = cz + z + dz;
      }
      out.packed = q;
    } else out.points = l.points.map(p => { const [x, z] = turnXZ(p.x - cx, p.z - cz, k); return { ...p, x: cx + x + dx, y: p.y + dy, z: cz + z + dz }; });
    return out;
  });
}

// ── The track ──
function editAnalyse(t) {
  const occ = new Set(), top = new Map();   // top: column (x, z) → highest tile + 1
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = 0, z0 = Infinity, z1 = -Infinity;
  const kinds = new Uint8Array(t.parts.length), cpOrders = new Set();
  let start = null;
  t.parts.forEach((p, i) => {
    kinds[i] = CHECKPOINT_IDS.has(p.id) ? EDIT_KIND.cp : START_IDS.has(p.id) ? EDIT_KIND.start : EDIT_FINISH_IDS.has(p.id) ? EDIT_KIND.finish : EDIT_KIND.other;
    if (kinds[i] === EDIT_KIND.cp && p.cp != null) cpOrders.add(p.cp);
    if (kinds[i] === EDIT_KIND.start && (!start || (p.start ?? 0) < (start.start ?? 0))) start = p;
    const tl = editPartTiles(p.id, p.rot, p.axis);
    for (let k = 0; k < tl.length; k += 3) {
      const x = p.x + tl[k], y = p.y + tl[k + 1], z = p.z + tl[k + 2];
      occ.add(tileKey(x, y, z));
      const ck = x * 65536 + z;
      if (!(top.get(ck) > y)) top.set(ck, y + 1);
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; if (y + 1 > y1) y1 = y + 1; if (y < y0) y0 = y;
    }
  });
  if (!t.parts.length) { x0 = z0 = -8; x1 = z1 = 8; }
  return {
    ...t, kinds, occ, top, cpOrders: [...cpOrders].sort((a, b) => a - b),
    bounds: { x0, x1: x1 + 1, z0, z1: z1 + 1, y0: isFinite(y0) ? y0 : 0, y1 },
    start: start && start.axis === 0 ? { x: start.x, y: start.y, z: start.z, rot: start.rot } : start ? { x: start.x, y: start.y, z: start.z, rot: 0, odd: true } : null,
  };
}

/** The track's parts as encoder lines (checkpoint and start orders kept). */
function editTrackLines(t) {
  const groups = new Map();
  for (const p of t.parts) {
    const key = `${p.id},${p.rot},${p.axis},${p.color}`;
    let l = groups.get(key);
    if (!l) groups.set(key, l = { id: p.id, rot: p.rot, axis: p.axis, color: p.color, points: [] });
    l.points.push({ x: p.x, y: p.y, z: p.z, cpIndex: p.cp ?? 0, startIndex: p.start ?? 0 });
  }
  return [...groups.values()];
}

async function editLoadCode(code, { quiet = false } = {}) {
  const box = $('editError'), ticket = EDIT.loads = (EDIT.loads || 0) + 1;
  try {
    const t = await decodeTrack(code);
    if (ticket !== EDIT.loads) return;   // a newer code was loaded meanwhile: it wins
    EDIT.track = editAnalyse(t);
    EDIT.code0 = String(code).replace(/\s+/g, '');
    EDIT.view.fitted = false;
    box.hidden = true;
    $('editTrackName').value = (t.name || 'Track') + ' + art';
    $('editAuthor').value = t.author || 'Builder';
    for (const it of EDIT.items) editBuildItem(it);   // (heights and placement follow the new track)
    editRefresh();
    if (!quiet) toast(`Loaded "${t.name}": ${t.parts.length.toLocaleString()} parts`);
  } catch (e) {
    if (ticket !== EDIT.loads) return;
    box.textContent = e.message + (EDIT.track ? ' Still showing the track loaded before.' : '');
    box.hidden = false;
    log(e.message, 'err');
  }
}
function editLoadFromBox() {
  const code = $('editCode').value.trim();
  if (!code) { toast('Paste a track code first'); return; }
  editLoadCode(code);
}

// ── Items ──
async function editLoadImage(file) {
  const problem = await imageFileProblem(file).catch(() => null);
  if (problem?.fatal) throw new Error(problem.msg);
  if (problem) toast(problem.msg);
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error(`"${file.name}" isn't an image the browser can open. Choose a PNG, JPG, GIF or WebP file.`)); };
    img.src = url;
  });
}
function editEnvName() { return ENVIRONMENTS[EDIT.track?.environment] || 'Summer'; }

async function editAddPicture(file, type) {
  if (!file) return;
  if (!EDIT.track) { toast('Load a track first'); return; }
  try {
    const img = await editLoadImage(file);
    const it = type === 'preview'
      ? { uid: ++EDIT.uid, type, name: file.name, img, res: 40, dither: false, px: null, pz: null }
      : { uid: ++EDIT.uid, type, name: file.name, img, res: 32, dither: false, side: 0, push: 0, lift: 0, lightBest: true };
    editBuildItem(it);
    EDIT.items.push(it);
    EDIT.sel = EDIT.items.length - 1;
    editRefresh();
  } catch (e) { toast(e.message); log(e.message, 'err'); }
}

/** The 3D Model tab's current blocks, as an item (from its corner; placed beside the track). */
function editAddModel() {
  if (!EDIT.track) { toast('Load a track first'); return; }
  const lines = typeof buildModelLines === 'function' && modelState.vox && modelState.voxKey === modelKey(modelState.layout) && !modelState.pending ? buildModelLines() : [];
  const parts = lines.filter(l => l.id !== BLOCK.START);
  if (!parts.length) { toast('Build a model in the 3D Model tab first (choose a file there)'); return; }
  // (its lowest tile on the ground: a Block on its side reaches 2 units below its own position)
  let mx = Infinity, mz = Infinity, my = Infinity;
  for (const l of parts) {
    const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0);
    let low = 0;
    for (let k = 1; k < tl.length; k += 3) low = Math.min(low, tl[k]);
    eachLinePoint([l], (x, y, z) => { if (x < mx) mx = x; if (y + low < my) my = y + low; if (z < mz) mz = z; });
  }
  const rel = moveLines(parts, 0, 0, 0, -mx, -my, -mz);
  const it = { uid: ++EDIT.uid, type: 'model', name: modelState.mesh?.name || '3D model', rel, env: modelState.colours?.env, turn: 0, x: null, y: 0, z: null };
  editBuildItem(it);
  EDIT.items.push(it);
  EDIT.sel = EDIT.items.length - 1;
  editRefresh();
}

/** Scenery around the track (js/scenery.js), clear of the road, the other items and the view to a painting. */
function editAddScenery() {
  if (!EDIT.track) { toast('Load a track first'); return; }
  if (EDIT.items.some(it => it.type === 'scenery')) { toast('The track has scenery already: change it under "Selected"'); EDIT.sel = EDIT.items.findIndex(it => it.type === 'scenery'); editRefresh(); return; }
  const it = { uid: ++EDIT.uid, type: 'scenery', name: 'Nature', style: 'nature', density: 40, spread: 10, seed: 1 };
  editBuildItem(it);
  EDIT.items.push(it);
  EDIT.sel = EDIT.items.length - 1;
  editRefresh();
}

function editRemoveItem(i = EDIT.sel) {
  if (i < 0 || i >= EDIT.items.length) return;
  EDIT.items.splice(i, 1);
  EDIT.sel = Math.min(EDIT.sel, EDIT.items.length - 1);
  editRefresh();
}

/** Colour-match and lay out an item; its placed lines in it.lines, its map picture in it.map. */
function editBuildItem(it) {
  const t = EDIT.track;
  if (!t) return;
  if (it.type === 'preview') editBuildPreview(it, t);
  else if (it.type === 'painting') editBuildPainting(it, t);
  else if (it.type === 'scenery') { editBuildScenery(it, t); return; }
  else editPlaceModel(it, t);
  it.ver = (it.ver || 0) + 1;   // (the scenery keeps clear of it: rebuilt when this changes)
}

function editBuildPreview(it, t) {
  const env = editEnvName();
  // (no start colour ever; checkpoint colour only where the track has a checkpoint order to share)
  const palette = pixelPalette('preview', env, false).filter(p => p.id !== BLOCK.START && (p.id !== BLOCK.CHECKPOINT || t.cpOrders.length));
  if (it.res !== it.built?.res || it.dither !== it.built?.dither || env !== it.built?.env || palette.length !== it.built?.n) {
    const src = downsample(it.img, it.res, true), { cells } = quantize(src, palette, it.dither);
    const rank = new Uint8Array(src.w * src.h);
    for (let i = 0; i < cells.length; i++) if (cells[i] >= 0) rank[i] = PREVIEW_ID_RANK[palette[cells[i]].id];
    const planner = COVER_LIB.previewPlanner(src.w, src.h, rank);
    planner.improve(Math.min(1500, 50 + src.w * src.h / 4));
    it.plan = planner.plan();
    it.w = src.w; it.h = src.h;
    it.map = { w: src.w, h: src.h, scale: 4, rgb: Array.from(cells, c => c >= 0 && palette[c].id !== null ? palette[c].rgb : null) };
    it.built = { res: it.res, dither: it.dither, env, n: palette.length };
  }
  // beside the track (east of it) at first; on the 4 × 4 pixel grid of the preview
  if (it.px == null) { it.px = Math.ceil((t.bounds.x1 + 8) / 4); it.pz = Math.floor(((t.bounds.z0 + t.bounds.z1) / 2) / 4 - it.h / 2); }
  const y0 = t.bounds.y1 + EDIT_SKY_GAP;
  it.lines = previewPartsToLines(it.plan, 4 * it.px, y0, 4 * it.pz);
  const cp = t.cpOrders[0] ?? 0;
  for (const l of it.lines) if (CHECKPOINT_IDS.has(l.id)) for (const p of l.points) p.cpIndex = cp;
  it.mapAt = { x: 4 * it.px + 2, z: 4 * it.pz + 2 };   // (the game's preview pixel P covers x 4 P + 2 .. 4 P + 5)
  it.y0 = y0;
}

/**
 * Where a painting stands, seen from the car's camera at the start: as near as it fills the view
 * (UPRIGHT_FRAME), its bottom on the ground - or, where the track runs under it, EDIT_PAINT_CLEAR units
 * over the track's highest tile there, so the car drives beneath - and only as much farther back as its
 * top then needs to stay in view. (The Pixel Art tab raises the start instead; here the track stays put.)
 * D: the frame-filling distance (uprightLayout). → { Z: face z ahead of the start (negative), dist: camera →
 * face, B: bottom (absolute), raised: units over where it would float, back: units farther than D + push }
 */
function editPaintingSpot(it, t, s, D) {
  const C = SPAWN_CAMERA, F = UPRIGHT_FRAME, Hp = 4 * it.h, w = it.w;
  const camY = s.y + C.up, k = (F.top + F.bottom) / 2 - C.pitchTan, topTan = F.top - C.pitchTan;
  // the highest track tile within a unit of its foot: x -2w .. 2w (moved aside), the face z and the unit behind
  const trackTop = Z => {
    let top = -Infinity;
    for (let x = -2 * w - 1; x <= 2 * w; x++) for (let z = Z - 2; z <= Z + 1; z++) {
      const [rx, rz] = turnXZ(x + 0.5 + it.side, z + 0.5, s.rot), h = t.top.get(Math.floor(s.x + rx) * 65536 + Math.floor(s.z + rz));
      if (h > top) top = h;
    }
    return top;
  };
  const Z0 = Math.round(C.back - D) - it.push;
  let Z = Z0, spot;
  for (let i = 0; i < 24; i++) {
    const dist = C.back - Z, ideal = Math.max(0, Math.round(camY + k * dist - Hp / 2)), low = trackTop(Z) + EDIT_PAINT_CLEAR;
    const B = Math.max(ideal, low) + it.lift;
    spot = { Z, dist, B, raised: Math.max(0, low - ideal) };   // (raised: over the track, more than the ground needs)
    const need = (B + Hp - camY) / topTan;   // the nearest its top is in view from
    if (need <= dist + 0.5 || need > UPRIGHT_VIEW_DEPTH) break;
    Z = Math.floor(C.back - need);
  }
  spot.back = Z0 - spot.Z;
  return spot;
}

function editBuildPainting(it, t) {
  const env = editEnvName(), s = t.start || { x: 0, y: 0, z: 0, rot: 0 };
  // the face looks back at the start: compass angle of its normal (0 = +X, 90 = +Z)
  const normal = 90 - 90 * s.rot;
  if (it.res !== it.src?.res) { it.src = downsample(it.img, it.res, true); it.src.res = it.res; }
  const src = it.src, layout = uprightLayout(src.w, src.h, 'square');
  it.w = src.w; it.h = src.h; it.layout = layout;
  const spot = it.spot = editPaintingSpot(it, t, s, layout.D);
  // colours as seen through the fog at that distance (or for fog off, when that is too much fog)
  it.fog = uprightFogAt(spot.dist);
  it.fogOff = layout.lookAround || it.fog > UPRIGHT_FOG_WARN;
  const seenFog = it.fogOff ? 0 : Math.round(it.fog * 100) / 100;
  if (it.res !== it.built?.res || it.dither !== it.built?.dither || env !== it.built?.env || it.lightBest !== it.built?.lightBest
    || seenFog !== it.built?.seenFog || (!it.lightBest && t.sun !== it.built?.sun)) {
    let k;
    if (it.lightBest) {
      // the sun angle whose colours show the picture best (the track's sun is then set to it)
      let best = Infinity;
      UPRIGHT_SUN_PHIS.forEach((phi, i) => {
        const e = quantize(src, uprightPalette(env, 'square', i, seenFog), false, Math.max(1, Math.floor(src.w * src.h / 15000))).error;
        if (e < best) { best = e; k = i; }
      });
    } else {
      // the track's own sun: the measured angle nearest to it
      let rel = (((2 * t.sun - normal) % 360) + 360) % 360;
      if (rel > 180) rel = 360 - rel;
      k = UPRIGHT_SUN_PHIS.reduce((b, phi, i) => Math.abs(phi - rel) < Math.abs(UPRIGHT_SUN_PHIS[b] - rel) ? i : b, 0);
    }
    const palette = uprightPalette(env, 'square', k, seenFog);
    const { cells } = quantize(src, palette, it.dither);
    it.px = { w: src.w, h: src.h, cells, palette, style: 'square', phi: UPRIGHT_SUN_PHIS[k] };
    it.map = { w: src.w, h: 1, scale: 4, rgb: Array.from({ length: src.w }, (_, x) => {
      // (from above: the colour of the top-most filled pixel in each column)
      for (let y = 0; y < src.h; y++) { const c = cells[y * src.w + x]; if (c >= 0) return palette[c].rgb; }
      return null;
    }) };
    it.built = { res: it.res, dither: it.dither, env, lightBest: it.lightBest, sun: t.sun, seenFog };
  }
  it.sun = ((Math.round((normal + it.px.phi) / 2) % 180) + 180) % 180;
  // laid out by uprightLines for a start at the origin facing -Z (bottom on the ground, face at zf), then
  // moved to the spot (aside, bottom B, face Z), turned and moved to the start
  const { yb, zf } = layout, { w, h, cells, palette } = it.px;
  const rel = uprightLines(it.px, 0, 0, 0).filter(l => l.id !== BLOCK.START);
  const shifted = moveLines(rel, 0, 0, 0, it.side, spot.B - Math.max(yb, 0), spot.Z - zf);
  it.lines = moveLines(shifted, s.rot, 0, 0, s.x, 0, s.z);
  // every pixel's middle on the face, in track units (for the 3D view and the tests)
  it.pixels = [];
  for (let py = 0; py < h; py++) for (let x = 0; x < w; x++) {
    const c = cells[py * w + x];
    if (c < 0 || palette[c].id === null) continue;
    const [rx, rz] = turnXZ(-2 * w + 4 * x + 2 + it.side, spot.Z, s.rot);
    it.pixels.push({ x: s.x + rx, y: spot.B + 4 * (h - 1 - py) + 2, z: s.z + rz, rgb: palette[c].rgb });
  }
  // the middle of its face, for the map
  const [fx, fz] = turnXZ(it.side, spot.Z, s.rot);
  it.face = { x: s.x + fx, z: s.z + fz };
}

function editPlaceModel(it, t) {
  let wx = 0, wz = 0;
  eachLinePoint(it.rel, (x, y, z) => { wx = Math.max(wx, x + 2); wz = Math.max(wz, z + 2); });
  if (it.x == null) { it.x = Math.ceil(t.bounds.x0 - wx - 12); it.z = Math.round((t.bounds.z0 + t.bounds.z1) / 2 - wz / 2); }
  const c = Math.round(wx / 2), cz = Math.round(wz / 2);
  it.lines = moveLines(it.rel, it.turn, c, cz, it.x, it.y, it.z);
}

function editBuildScenery(it, t) {
  // (only when something it depends on changed: a big track's scenery takes a moment)
  const deps = [EDIT.loads, it.style, it.density, it.spread, it.seed, ...EDIT.items.filter(o => o !== it && o.type !== 'scenery').map(o => `${o.uid}:${o.ver}`)].join('|');
  if (it.deps === deps && it.lines) return;
  it.deps = deps;
  // keep out: the track's columns, the other items', the car's view of a painting, and the whole square under
  // a map-preview picture (the preview ignores height: a block under it would show in the picture)
  const cols = new Set(t.top.keys());
  for (const o of EDIT.items) {
    if (o === it || o.type === 'scenery' || !o.lines) continue;
    if (o.type === 'preview') {
      for (let x = o.mapAt.x - 4; x < o.mapAt.x + 4 * o.w + 4; x++) for (let z = o.mapAt.z - 4; z < o.mapAt.z + 4 * o.h + 4; z++) cols.add(x * 65536 + z);
      continue;
    }
    for (const l of o.lines) {
      const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0);
      eachLinePoint([l], (x, y, z) => { for (let k = 0; k < tl.length; k += 3) cols.add((x + tl[k]) * 65536 + z + tl[k + 2]); });
    }
    if (o.type === 'painting' && t.start) {
      // the triangle from the car to the painting's two ends
      const s = t.start, [ax, az] = turnXZ(-2 * o.w + o.side, o.spot.Z, s.rot), [bx, bz] = turnXZ(2 * o.w + o.side, o.spot.Z, s.rot);
      const P = [[s.x, s.z], [s.x + ax, s.z + az], [s.x + bx, s.z + bz]];
      const xs = P.map(p => p[0]), zs = P.map(p => p[1]);
      const side = (p, q, x, z) => (q[0] - p[0]) * (z - p[1]) - (q[1] - p[1]) * (x - p[0]);
      for (let x = Math.floor(Math.min(...xs)); x <= Math.ceil(Math.max(...xs)); x++) for (let z = Math.floor(Math.min(...zs)); z <= Math.ceil(Math.max(...zs)); z++) {
        const d1 = side(P[0], P[1], x + 0.5, z + 0.5), d2 = side(P[1], P[2], x + 0.5, z + 0.5), d3 = side(P[2], P[0], x + 0.5, z + 0.5);
        if ((d1 >= 0 && d2 >= 0 && d3 >= 0) || (d1 <= 0 && d2 <= 0 && d3 <= 0)) cols.add(x * 65536 + z);
      }
    }
  }
  const sc = makeScenery(cols, t.bounds.y0, { style: it.style, density: it.density, spread: it.spread, seed: it.seed, env: t.environment });
  it.name = it.style === 'city' ? 'City' : 'Nature';
  it.objects = sc.objects; it.capped = sc.capped; it.count = sc.parts.length;
  const groups = new Map();
  let i0 = Infinity, i1 = -Infinity, j0 = Infinity, j1 = -Infinity;
  for (const p of sc.parts) {
    const k = `${p.id},${p.rot},${p.color}`;
    if (!groups.has(k)) groups.set(k, { id: p.id, rot: p.rot, axis: 0, color: p.color, points: [] });
    groups.get(k).points.push({ x: p.x, y: p.y, z: p.z });
    const i = p.x / 4, j = p.z / 4;
    if (i < i0) i0 = i; if (i > i1) i1 = i; if (j < j0) j0 = j; if (j > j1) j1 = j;
  }
  it.lines = [...groups.values()];
  // the map: the colour of the highest block in each cell
  if (!sc.parts.length) { it.map = null; return; }
  const w = i1 - i0 + 1, h = j1 - j0 + 1, rgb = new Array(w * h).fill(null), top = new Int32Array(w * h).fill(-1e9);
  const colour = editPartRgb();
  for (const p of sc.parts) {
    const c = (p.z / 4 - j0) * w + (p.x / 4 - i0);
    if (p.y >= top[c]) { top[c] = p.y; rgb[c] = colour(p.id, p.color); }
  }
  it.map = { w, h, scale: 4, rgb };
  it.mapAt = { x: i0 * 4 - 2, z: j0 * 4 - 2 };
  it.w = w; it.h = h;
}

/** Tiles of an item's parts that land on the track's tiles. */
/** editClashes, counted again only when the item or the track changed (the map redraws on every move). */
function editClashCount(it) {
  const key = `${EDIT.loads}:${it.type === 'scenery' ? it.deps : it.ver}`;
  if (it.clashKey !== key) { it.clashKey = key; it.clash = it.lines && EDIT.track ? editClashes(it) : 0; }
  return it.clash;
}
function editClashes(it) {
  const t = EDIT.track;
  let n = 0;
  for (const l of it.lines) {
    const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0);
    const at = (x, y, z) => { for (let k = 0; k < tl.length; k += 3) if (t.occ.has(tileKey(x + tl[k], y + tl[k + 1], z + tl[k + 2]))) { n++; return; } };
    if (l.packed) for (let i = 0; i < l.packed.length; i += 3) at(l.packed[i], l.packed[i + 1], l.packed[i + 2]);
    else for (const p of l.points) at(p.x, p.y, p.z);
  }
  return n;
}

// ── The map preview, as the game draws it (its createThumbnail) ──
/**
 * The overhead picture on the track's page: one pixel per 4 × 4 units (x - 2 .. x + 1), the tiles of
 * every part in the environment's base colour, then checkpoints, starts and finishes over them; cropped
 * to the parts (at least 10 pixels a side, centred), at most 1024. → { w, h, data: RGBA }
 */
function editThumbnail(lines, environment) {
  const tiles = [[], [], [], []];   // base, checkpoint, start, finish: flat [px, pz, ...]
  let e = Infinity, t = Infinity, n = -Infinity, i = -Infinity;
  for (const l of lines) {
    const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0);
    const kind = START_IDS.has(l.id) ? 2 : CHECKPOINT_IDS.has(l.id) ? 1 : EDIT_FINISH_IDS.has(l.id) ? 3 : 0;
    eachLinePoint([l], (x, y, z) => {
      for (let k = 0; k < tl.length; k += 3) {
        const px = Math.floor((x + tl[k] - 2) / 4), pz = Math.floor((z + tl[k + 2] - 2) / 4);
        tiles[0].push(px, pz);
        if (kind) tiles[kind].push(px, pz);
        if (px < e) e = px; if (pz < t) t = pz; if (px > n) n = px; if (pz > i) i = pz;
      }
    });
  }
  if (!isFinite(e)) e = t = n = i = 0;
  const r = 10, a = n - e + 1;
  if (a <= r) { n += Math.ceil((r - a) / 2); e -= Math.ceil((r - a) / 2); }
  const b = i - t + 1;
  if (b <= r) { i += Math.ceil((r - b) / 2); t -= Math.ceil((r - b) / 2); }
  const w = Math.min(1024, n - e + 1), h = Math.min(1024, i - t + 1), data = new Uint8ClampedArray(w * h * 4);
  const base = PREVIEW_COLORS.base[ENVIRONMENTS[environment] || 'Summer'];
  const cols = [base, PREVIEW_COLORS.checkpoint, PREVIEW_COLORS.start, PREVIEW_COLORS.finish];
  for (let k = 0; k < 4; k++) {
    const list = tiles[k], c = cols[k];
    for (let j = 0; j < list.length; j += 2) {
      const x = list[j] - e, z = list[j + 1] - t;
      if (x < 0 || z < 0 || x >= w || z >= h) continue;
      const o = (z * w + x) * 4;
      data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
    }
  }
  return { w, h, data };
}
function editAllLines() {
  const lines = editTrackLines(EDIT.track);
  for (const it of EDIT.items) lines.push(...it.lines);
  return lines;
}
/** The predicted map preview in the corner of the map. */
function editDrawThumbnail() {
  const cv = $('editThumb');
  if (!EDIT.track) return;
  const th = editThumbnail(editAllLines(), EDIT.track.environment);
  cv.width = th.w; cv.height = th.h;
  cv.getContext('2d').putImageData(new ImageData(th.data, th.w, th.h), 0, 0);
  // (scaled to fit 150 × 100, pixels kept sharp - the game shows it at most 310 × 210)
  const z = Math.min(150 / th.w, 100 / th.h);
  cv.style.width = Math.round(th.w * z) + 'px'; cv.style.height = Math.round(th.h * z) + 'px';
}

// ── The code ──
async function generateEdit() {
  const t = EDIT.track;
  if (!t) { showNoCode('Paste a track code to start'); return; }
  const lines = editAllLines();
  // a painting lit its best sets the track's sun
  const painting = EDIT.items.find(it => it.type === 'painting' && it.lightBest);
  EDIT.sun = painting ? painting.sun : t.sun;
  emitCode(await encodeTrack(lines, text('editTrackName', 'Track'), text('editAuthor', 'Builder'), t.environment, EDIT.sun), lines);
  const added = EDIT.items.reduce((n, it) => n + it.lines.reduce((m, l) => m + (l.packed ? l.packed.length / 3 : l.points.length), 0), 0);
  if (added) log(`Code ready - the track and ${added.toLocaleString()} added parts, ${state.code.length.toLocaleString()} characters`, 'ok');
}
CODE_MAKERS.edit = generateEdit;

// ── Map ──
function editRefresh() {
  for (const it of EDIT.items) if (it.type === 'scenery') editBuildItem(it);   // (it keeps clear of the others)
  editRenderItems();
  editRenderSelected();
  editStats();
  editDraw();
  editDrawThumbnail();
  scheduleCode('edit', 120);
}

function editStats() {
  const t = EDIT.track;
  $('editEmpty').hidden = !!t || state.mode !== 'edit';
  $('editWrap').hidden = !t || state.mode !== 'edit';
  if (!t) { $('editTrackInfo').textContent = ''; return; }
  const n = EDIT.items.reduce((s, it) => s + it.lines.reduce((m, l) => m + (l.packed ? l.packed.length / 3 : l.points.length), 0), 0);
  $('editTrackInfo').textContent = `"${t.name}" by ${t.author || '?'}: ${t.parts.length.toLocaleString()} parts, ${editEnvName()}, `
    + `${t.cpOrders.length} checkpoint${t.cpOrders.length === 1 ? '' : 's'}${t.start ? '' : ', no start'}.`;
  setStat('A', t.parts.length.toLocaleString(), 'Track parts');
  setStat('B', n.toLocaleString(), 'Added parts');
  setStat('C', EDIT.items.length, 'Pictures & models');
  setStat('D', editEnvName(), 'Environment');
}

function editRenderItems() {
  const box = $('editItems');
  box.textContent = '';
  EDIT.items.forEach((it, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'edit-item' + (i === EDIT.sel ? ' on' : '');
    const label = { preview: 'Map preview', painting: 'Painting', model: '3D model', scenery: 'Scenery' }[it.type];
    const clash = editClashCount(it);
    b.innerHTML = `<b></b><span></span>`;
    b.firstChild.textContent = label;
    b.lastChild.textContent = it.name + (clash ? ` · ${clash} parts on the track!` : '');
    if (clash) b.classList.add('bad');
    b.onclick = () => { EDIT.sel = i; editRefresh(); };
    box.append(b);
  });
}

function editRenderSelected() {
  const it = EDIT.items[EDIT.sel];
  $('editItemSec').hidden = !it;
  $('editDetailsN').textContent = it ? 4 : 3;   // (the steps stay in order with the item's section hidden)
  if (!it) return;
  $('editItemTitle').textContent = { preview: 'Map-preview picture', painting: 'Painting', model: '3D model', scenery: 'Scenery' }[it.type];
  for (const el of document.querySelectorAll('[data-edit-for]')) el.hidden = !el.dataset.editFor.split(' ').includes(it.type);
  if (it.type === 'preview' || it.type === 'painting') { $('editRes').value = it.res; $('editDither').checked = it.dither; }
  if (it.type === 'scenery') {
    $('editSceneryStyle').value = it.style; $('editSceneryDensity').value = it.density; $('editScenerySpread').value = it.spread; $('editScenerySeed').value = it.seed;
  }
  if (it.type === 'painting') {
    $('editPush').value = it.push; $('editSide').value = it.side; $('editLift').value = it.lift; $('editLightBest').checked = it.lightBest;
  }
  if (it.type === 'model') $('editModelY').value = it.y;
  const notes = [];
  if (it.type === 'preview') notes.push(`${it.w} × ${it.h} pixels, ${it.lines.reduce((n, l) => n + l.points.length, 0)} parts, ${Math.round(it.y0 * UNIT_METRES)} m up.`);
  if (it.type === 'painting') {
    const sp = it.spot;
    notes.push(`${it.w} × ${it.h} pixels, ${Math.round(sp.dist * UNIT_METRES)} m from the car, ${Math.round(sp.B * UNIT_METRES)} m up.`);
    if (sp.raised) notes.push(`Raised ${Math.round(sp.raised * UNIT_METRES)} m so the track runs under it${sp.back > 0 ? ', and set back to keep it all in view' : ''}.`);
    else if (sp.back > 0) notes.push(`Set ${Math.round(sp.back * UNIT_METRES)} m farther back: standing on the ground it needs that to show whole.`);
    if (it.fogOff) notes.push('Far enough to need fog off to see it well (Settings → Fog).');
    if (EDIT.track.start?.odd) notes.push('The start is not upright: placed as if it were.');
    if (!EDIT.track.start) notes.push('The track has no start: placed as if one were at the origin.');
    if (it.lightBest && EDIT.items.find(x => x.type === 'painting' && x.lightBest) === it) notes.push(`The track's sun is turned to light it best.`);
  }
  if (it.type === 'scenery') {
    const list = Object.entries(it.objects).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n.toLocaleString()} ${(typeof SCENERY_NAMES !== 'undefined' ? SCENERY_NAMES[k][n === 1 ? 0 : 1] : k)}`);
    notes.push(it.count ? `${list.join(', ')}: ${it.count.toLocaleString()} blocks, for ${editEnvName()}.` : 'No room for scenery: raise the spread.');
    if (it.capped) notes.push('As many blocks as one track should carry: lower the density or spread.');
    if (EDIT.items.some(o => o.type === 'painting')) notes.push('The view from the start to the painting stays clear.');
    notes.push(EDIT.items.some(o => o.type === 'preview') ? 'It shows in the map preview like every part, but never under the sky picture.' : 'Like every part, it shows in the map preview.');
  }
  if (it.type === 'model' && it.env && it.env !== editEnvName()) notes.push(`Its colours were matched for ${it.env}; the track is ${editEnvName()}.`);
  const clash = editClashCount(it);
  if (clash) notes.push(`${clash} of its parts are on the track's own parts - move it.`);
  $('editItemNote').textContent = notes.join(' ');
  $('editItemNote').classList.toggle('warn-hint', !!clash);
}

/** Change a setting of the selected item (from the sidebar). */
function editSet(key, value) {
  const it = EDIT.items[EDIT.sel];
  if (!it) return;
  it[key] = value;
  editBuildItem(it);
  editRefresh();
}
function editTurnModel(d) {
  const it = EDIT.items[EDIT.sel];
  if (it?.type !== 'model') return;
  it.turn = (it.turn + d + 4) % 4;
  editBuildItem(it);
  editRefresh();
}

const editW2S = (x, z, W, H) => [(x - EDIT.view.cx) * EDIT.view.scale + W / 2, (z - EDIT.view.cz) * EDIT.view.scale + H / 2];

function editFitView(W, H) {
  const t = EDIT.track;
  let { x0, x1, z0, z1 } = t.bounds;
  for (const it of EDIT.items) { const b = editItemBox(it); x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1); z0 = Math.min(z0, b.z0); z1 = Math.max(z1, b.z1); }
  EDIT.view.cx = (x0 + x1) / 2; EDIT.view.cz = (z0 + z1) / 2;
  EDIT.view.scale = Math.min(W / (x1 - x0 + 24), H / (z1 - z0 + 24));
  EDIT.view.fitted = true;
}

/** An item's footprint box in units (for the map and for picking it). */
function editItemBox(it) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const l of it.lines || []) {
    const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0);
    let tx0 = 0, tx1 = 0, tz0 = 0, tz1 = 0;
    for (let k = 0; k < tl.length; k += 3) { tx0 = Math.min(tx0, tl[k]); tx1 = Math.max(tx1, tl[k] + 1); tz0 = Math.min(tz0, tl[k + 2]); tz1 = Math.max(tz1, tl[k + 2] + 1); }
    eachLinePoint([l], (x, y, z) => { x0 = Math.min(x0, x + tx0); x1 = Math.max(x1, x + tx1); z0 = Math.min(z0, z + tz0); z1 = Math.max(z1, z + tz1); });
  }
  if (!isFinite(x0)) return { x0: 0, x1: 0, z0: 0, z1: 0 };
  return { x0, x1, z0, z1 };
}

/** The track's footprint as a picture, 1 pixel per unit (or coarser for huge tracks), made once per track. */
function editTrackBitmap(t) {
  if (t.bitmap) return t.bitmap;
  const { x0, x1, z0, z1 } = t.bounds;
  const step = Math.max(1, Math.ceil(Math.sqrt((x1 - x0) * (z1 - z0) / 16e6)));
  const w = Math.max(1, Math.ceil((x1 - x0) / step)), h = Math.max(1, Math.ceil((z1 - z0) / step));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d'), img = g.createImageData(w, h), top = new Int32Array(w * h).fill(-1);
  // (higher parts drawn over lower ones, a little lighter; checkpoints, start and finish over all, as in the game)
  const order = t.parts.map((p, i) => i).sort((a, b) => (t.kinds[a] > 0) - (t.kinds[b] > 0) || t.parts[a].y - t.parts[b].y);
  const ymax = Math.max(1, t.bounds.y1);
  for (const i of order) {
    const p = t.parts[i], kind = Object.keys(EDIT_KIND)[t.kinds[i]], rgb = EDIT_COLORS[kind];
    const tl = editPartTiles(p.id, p.rot, p.axis);
    for (let k = 0; k < tl.length; k += 3) {
      const X = Math.floor((p.x + tl[k] - x0) / step), Z = Math.floor((p.z + tl[k + 2] - z0) / step), y = p.y + tl[k + 1];
      if (X < 0 || Z < 0 || X >= w || Z >= h) continue;
      const o = Z * w + X;
      if (t.kinds[i] === 0 && top[o] > y) continue;
      top[o] = y;
      const lift = t.kinds[i] ? 1 : 0.75 + 0.25 * y / ymax;
      img.data[o * 4] = rgb[0] * lift; img.data[o * 4 + 1] = rgb[1] * lift; img.data[o * 4 + 2] = rgb[2] * lift; img.data[o * 4 + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return (t.bitmap = { canvas: c, step });
}

function editItemBitmap(it) {
  if (it.mapBitmap?.src === it.map) return it.mapBitmap.canvas;
  const m = it.map, c = document.createElement('canvas');
  c.width = m.w; c.height = m.h;
  const g = c.getContext('2d'), img = g.createImageData(m.w, m.h);
  m.rgb.forEach((rgb, i) => { if (rgb) { img.data[i * 4] = rgb[0]; img.data[i * 4 + 1] = rgb[1]; img.data[i * 4 + 2] = rgb[2]; img.data[i * 4 + 3] = 255; } });
  g.putImageData(img, 0, 0);
  it.mapBitmap = { src: m, canvas: c };
  return c;
}

function editDraw() {
  const cv = $('editCanvas');
  if (!cv || state.mode !== 'edit' || !EDIT.track) return;
  if (EDIT.view.mode !== 'map') { editScene(); return; }
  const { ctx, W, H } = fitCanvas(cv), t = EDIT.track;
  if (!EDIT.view.fitted) editFitView(W, H);
  const S = EDIT.view.scale;
  ctx.fillStyle = `rgb(${EDIT_COLORS.ground})`;
  ctx.fillRect(0, 0, W, H);
  // grid: blocks (4 units) when zoomed in, else every 64 units
  const g = S * 4 >= 10 ? 4 : S * 64 >= 24 ? 64 : 1024;
  ctx.strokeStyle = 'rgba(255,255,255,0.06)'; ctx.lineWidth = 1;
  ctx.beginPath();
  const [gx0, gz0] = [EDIT.view.cx - W / 2 / S, EDIT.view.cz - H / 2 / S];
  for (let x = Math.ceil(gx0 / g) * g; x < gx0 + W / S; x += g) { const sx = Math.round((x - gx0) * S) + 0.5; ctx.moveTo(sx, 0); ctx.lineTo(sx, H); }
  for (let z = Math.ceil(gz0 / g) * g; z < gz0 + H / S; z += g) { const sz = Math.round((z - gz0) * S) + 0.5; ctx.moveTo(0, sz); ctx.lineTo(W, sz); }
  ctx.stroke();
  ctx.imageSmoothingEnabled = false;
  const bm = editTrackBitmap(t), [tx, tz] = editW2S(t.bounds.x0, t.bounds.z0, W, H);
  ctx.drawImage(bm.canvas, tx, tz, bm.canvas.width * bm.step * S, bm.canvas.height * bm.step * S);
  // the start, and what the car's camera sees from it
  if (t.start) {
    const s = t.start, [fx, fz] = turnXZ(0, -1, s.rot), [rx, rz] = turnXZ(1, 0, s.rot);
    const cam = { x: s.x - fx * SPAWN_CAMERA.back, z: s.z - fz * SPAWN_CAMERA.back };   // (the car stands centred on the start's grid point)
    const half = SPAWN_CAMERA.tanHalfV * 1.6, far = Math.max(t.bounds.x1 - t.bounds.x0, t.bounds.z1 - t.bounds.z0, 400);
    const [cx, cz] = editW2S(cam.x, cam.z, W, H);
    const [lx, lz] = editW2S(cam.x + (fx - rx * half) * far, cam.z + (fz - rz * half) * far, W, H);
    const [qx, qz] = editW2S(cam.x + (fx + rx * half) * far, cam.z + (fz + rz * half) * far, W, H);
    ctx.fillStyle = 'rgba(120,190,255,0.08)'; ctx.strokeStyle = 'rgba(120,190,255,0.35)';
    ctx.beginPath(); ctx.moveTo(cx, cz); ctx.lineTo(lx, lz); ctx.lineTo(qx, qz); ctx.closePath(); ctx.fill(); ctx.stroke();
    const r = Math.max(7, 2.5 * S);
    ctx.fillStyle = `rgb(${EDIT_COLORS.start})`; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(cx + fx * r * 1.4, cz + fz * r * 1.4); ctx.lineTo(cx - fx * r + rx * r, cz - fz * r + rz * r); ctx.lineTo(cx - fx * r - rx * r, cz - fz * r - rz * r); ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  // items (scenery first: everything else stands on it or flies over it)
  for (const it of EDIT.items) if (it.type === 'scenery' && it.map) {
    ctx.globalAlpha = 0.8; ctx.drawImage(editItemBitmap(it), ...editW2S(it.mapAt.x, it.mapAt.z, W, H), it.w * 4 * S, it.h * 4 * S); ctx.globalAlpha = 1;
  }
  EDIT.items.forEach((it, i) => {
    const b = editItemBox(it), [x0, z0] = editW2S(b.x0, b.z0, W, H), [x1, z1] = editW2S(b.x1, b.z1, W, H);
    if (it.type === 'preview') ctx.drawImage(editItemBitmap(it), ...editW2S(it.mapAt.x, it.mapAt.z, W, H), it.w * 4 * S, it.h * 4 * S);
    else if (it.type === 'scenery') return;   // (drawn first; no frame: it is all around the track)
    else if (it.type === 'painting') {
      // a line of the picture's colours where it stands (seen from above), and the line of sight to it
      const s = t.start || { x: 0, z: 0, rot: 0 }, [rx, rz] = turnXZ(1, 0, s.rot), len = it.w * 4;
      const [ax, az] = editW2S(it.face.x - rx * len / 2, it.face.z - rz * len / 2, W, H);
      const c = editItemBitmap(it), cw = Math.max(6, S * 2);
      // (the line of sight from the car, dashed, then the picture's colours on a light bar)
      const [sx, sz] = editW2S(s.x, s.z, W, H), [mx, mz] = editW2S(it.face.x, it.face.z, W, H);
      ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(sx, sz); ctx.lineTo(mx, mz); ctx.stroke(); ctx.setLineDash([]);
      ctx.save(); ctx.translate(ax, az); ctx.rotate(Math.atan2(rz, rx));
      ctx.fillStyle = '#e8edf5'; ctx.fillRect(-2, -cw / 2 - 2, len * S + 4, cw + 4);
      ctx.drawImage(c, 0, -cw / 2, len * S, cw);
      ctx.restore();
    } else {
      ctx.fillStyle = 'rgba(255,122,47,0.55)';
      ctx.fillRect(x0, z0, x1 - x0, z1 - z0);
    }
    const on = i === EDIT.sel, clash = editClashCount(it) > 0;
    ctx.strokeStyle = clash ? '#ff4d4d' : on ? '#ff7a2f' : 'rgba(255,255,255,0.5)';
    ctx.lineWidth = on ? 2 : 1;
    ctx.setLineDash(on ? [] : [4, 3]);
    ctx.strokeRect(Math.round(x0) - 2.5, Math.round(z0) - 2.5, Math.round(x1 - x0) + 5, Math.round(z1 - z0) + 5);
    ctx.setLineDash([]);
  });
  const sel = EDIT.items[EDIT.sel];
  $('editInfo').textContent = !sel ? 'Drag the map to pan · scroll to zoom'
    : sel.type === 'scenery' ? `${sel.name} scenery · set it in the sidebar · Delete to remove`
    : `${sel.name} · drag to move${sel.type === 'model' ? ' · R to turn' : ''} · Delete to remove`;
}

function editPick(x, z) {
  for (let i = EDIT.items.length - 1; i >= 0; i--) {
    if (EDIT.items[i].type === 'scenery') continue;   // (all around the track: chosen from the list, never dragged)
    const b = editItemBox(EDIT.items[i]), m = 4 / EDIT.view.scale;   // (a few pixels of slack)
    if (x >= b.x0 - m && x <= b.x1 + m && z >= b.z0 - m && z <= b.z1 + m) return i;
  }
  return -1;
}

function editInitMap() {
  const cv = $('editCanvas');
  const toWorld = e => {
    const r = cv.getBoundingClientRect();
    return [(e.clientX - r.left - r.width / 2) / EDIT.view.scale + EDIT.view.cx, (e.clientY - r.top - r.height / 2) / EDIT.view.scale + EDIT.view.cz];
  };
  cv.addEventListener('pointerdown', e => {
    if (!EDIT.track) return;
    cv.focus();
    const [x, z] = toWorld(e), i = e.button === 0 ? editPick(x, z) : -1;
    if (i >= 0) {
      if (EDIT.sel !== i) { EDIT.sel = i; editRenderItems(); editRenderSelected(); }
      const it = EDIT.items[i];
      EDIT.drag = { kind: 'item', it, x, z, start: { px: it.px, pz: it.pz, x: it.x, z: it.z, side: it.side, push: it.push } };
    } else EDIT.drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, cx: EDIT.view.cx, cz: EDIT.view.cz };
    cv.setPointerCapture(e.pointerId);
    editDraw();
  });
  cv.addEventListener('pointermove', e => {
    const d = EDIT.drag;
    if (!d) return;
    if (d.kind === 'pan') {
      EDIT.view.cx = d.cx - (e.clientX - d.sx) / EDIT.view.scale;
      EDIT.view.cz = d.cz - (e.clientY - d.sy) / EDIT.view.scale;
      editDraw();
      return;
    }
    const [x, z] = toWorld(e), dx = x - d.x, dz = z - d.z, it = d.it;
    if (it.type === 'preview') { it.px = d.start.px + Math.round(dx / 4); it.pz = d.start.pz + Math.round(dz / 4); }
    else if (it.type === 'model') { it.x = d.start.x + Math.round(dx); it.z = d.start.z + Math.round(dz); }
    else {
      // along the start's line of sight (further / nearer) and across it
      const s = EDIT.track.start || { rot: 0 }, [fx, fz] = turnXZ(0, -1, s.rot), [rx, rz] = turnXZ(1, 0, s.rot);
      it.push = Math.max(-Math.floor(it.layout.D - UPRIGHT_MIN_D), d.start.push + Math.round(dx * fx + dz * fz));
      it.side = d.start.side + Math.round(dx * rx + dz * rz);
    }
    d.moved = true;
    editBuildItem(it);
    editDraw();
  });
  const end = () => {
    const d = EDIT.drag;
    EDIT.drag = null;
    if (d?.kind === 'item' && d.moved) editRefresh();
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('wheel', e => {
    if (!EDIT.track) return;
    e.preventDefault();
    const [x, z] = toWorld(e), f = Math.exp(-e.deltaY * 0.0015);
    const s = clamp(EDIT.view.scale * f, 0.02, 40);
    EDIT.view.cx = x - (x - EDIT.view.cx) * EDIT.view.scale / s;
    EDIT.view.cz = z - (z - EDIT.view.cz) * EDIT.view.scale / s;
    EDIT.view.scale = s;
    editDraw();
  }, { passive: false });
  cv.addEventListener('dblclick', () => { EDIT.view.fitted = false; editDraw(); });
  cv.addEventListener('keydown', e => {
    const it = EDIT.items[EDIT.sel];
    if (!it) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); editRemoveItem(); return; }
    if ((e.key === 'r' || e.key === 'R') && it.type === 'model') { editTurnModel(e.shiftKey ? -1 : 1); return; }
    const mv = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!mv) return;
    e.preventDefault();
    if (it.type === 'preview') { it.px += mv[0]; it.pz += mv[1]; }
    else if (it.type === 'model') { it.x += mv[0] * (e.shiftKey ? 4 : 1); it.z += mv[1] * (e.shiftKey ? 4 : 1); }
    else { it.side += mv[0]; it.push -= mv[1]; }
    editBuildItem(it);
    editRefresh();
  });
}

// ── 3D (js/track-view.js) ──
function editSetView(mode) {
  EDIT.view.mode = mode;
  for (const b of document.querySelectorAll('#editViews button')) b.classList.toggle('on', b.dataset.v === mode);
  $('editCanvas').hidden = mode !== 'map';
  $('editCanvas3d').hidden = mode === 'map';
  if (mode === 'map') { editDraw(); return; }
  if (!trackView.ok && !trackView.init($('editCanvas3d'))) { toast('The 3D view needs WebGL'); editSetView('map'); return; }
  trackView.setMode(mode === 'start' ? 'start' : 'orbit');
  $('editInfo').textContent = 'Loading the part shapes…';
  trackView.loadShapes().then(() => { EDIT.sceneKey = null; editScene(); }, e => { toast(e.message); editSetView('map'); });
}
/** The colour a part shows: the track's kinds as on the map, coloured blocks in their colour. */
function editPartRgb() {
  const env = editEnvName(), byColour = new Map();
  for (const p of PIXEL_PALETTE[env] || []) if (!byColour.has(p.color)) byColour.set(p.color, p.rgb);
  const family = new Set(PART_SHAPES.map(s => s.id));
  return (id, color) => START_IDS.has(id) ? EDIT_COLORS.start : CHECKPOINT_IDS.has(id) ? EDIT_COLORS.cp : EDIT_FINISH_IDS.has(id) ? EDIT_COLORS.finish
    : family.has(id) ? byColour.get(color) || [150, 156, 168] : [150, 156, 168];
}
function editSceneKey() {
  return EDIT.items.map(it => `${it.uid}:${it.px},${it.pz},${it.x},${it.z},${it.y},${it.turn},${it.side},${it.push},${it.lift},${it.res},${it.dither},${it.lightBest},${it.style},${it.density},${it.spread},${it.seed}`).join('|') + '#' + EDIT.track.parts.length + EDIT.track.name;
}
function editScene() {
  const t = EDIT.track;
  if (!t || EDIT.view.mode === 'map' || typeof TRACK_SHAPES === 'undefined' || !trackView.ok) return;
  trackView.setMode(EDIT.view.mode === 'start' ? 'start' : 'orbit');
  // rebuilt only when the parts changed, once a burst of changes is over (a big track takes a moment)
  if (editSceneKey() !== EDIT.sceneKey) {
    clearTimeout(EDIT.sceneTimer);
    EDIT.sceneTimer = setTimeout(editBuildScene, EDIT.sceneKey ? 150 : 0);
    $('editInfo').textContent = 'Updating the 3D view…';
    return;
  }
  trackView.draw();
  editSceneInfo();
}
function editBuildScene() {
  const t = EDIT.track;
  if (!t || EDIT.view.mode === 'map' || !trackView.ok) return;
  EDIT.sceneKey = editSceneKey();
  const rgb = editPartRgb(), parts = t.parts.map(p => ({ ...p, rgb: rgb(p.id, p.color) }));
  for (const it of EDIT.items) eachLinePoint(it.lines, (x, y, z, l) => parts.push({ id: l.id, x, y, z, rot: l.rot || 0, axis: l.axis || 0,
    rgb: it.type === 'preview' && !CHECKPOINT_IDS.has(l.id) && !EDIT_FINISH_IDS.has(l.id) ? PREVIEW_COLORS.base[editEnvName()] : rgb(l.id, l.color || 0) }));
  trackView.setScene(parts, { groundRgb: groundRgb(editEnvName()), start: t.start });
  editSceneInfo();
}
function editSceneInfo() {
  $('editInfo').textContent = EDIT.view.mode === 'start' ? 'The view from the car at the start (fog as in the game)'
    : `${trackView.triangles.toLocaleString()} triangles · drag to turn, right-drag to move, scroll to zoom`;
}

function editFillTestTracks() {
  const sel = $('editTestTrack');
  for (const t of testTracks()) {
    const o = document.createElement('option');
    o.value = t.scenario; o.textContent = t.name;
    sel.append(o);
  }
  sel.onchange = () => {
    const t = testTracks().find(t => t.scenario === sel.value);
    if (t) { $('editCode').value = t.code; editLoadCode(t.code); }
  };
}

function initEdit() {
  editInitMap();
  for (const b of document.querySelectorAll('#editViews button')) b.addEventListener('click', () => editSetView(b.dataset.v));
  editFillTestTracks();
  $('editAddPreview').addEventListener('change', e => { editAddPicture(e.target.files[0], 'preview'); e.target.value = ''; });
  $('editAddPainting').addEventListener('change', e => { editAddPicture(e.target.files[0], 'painting'); e.target.value = ''; });
  $('editCode').addEventListener('paste', () => setTimeout(() => { if (/^\s*PolyTrack\d/.test($('editCode').value)) editLoadFromBox(); }, 0));
  for (const id of ['editTrackName', 'editAuthor']) $(id).addEventListener('input', () => scheduleCode('edit'));
}
