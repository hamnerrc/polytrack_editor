'use strict';
// ══════════════════════════════════════════════════
// SCENERY GENERATOR - trees, hills, rocks or a city around a track, never touching it
// ══════════════════════════════════════════════════
// Works from the track's ground plan only (the columns its parts' tiles stand on), so it serves the
// Track Builder and the Track Editor (any track code) alike. Everything stands on the block grid
// (cells of 4 × 4 units, anchors at multiples of 4) at the track's lowest level (the game's ground):
// no part of the scenery comes within `margin` units of a column the track uses, at any height - the
// road, its air above (jumps, loops) and the ground under bridges stay clear.
// Made of coloured blocks: a block is 4 × 4 units and 1 high (20 × 20 × 5 m), a "sloped" block a
// 2-high wedge rising towards -Z at rotation 0 (rotation r turns that side r quarter turns to the west).
// Seeded: the same track, settings and seed give the same scenery.

const SCENERY_ID = { BLOCK: 29, WEDGE: 71, WEDGE_CORNER: 73, HALF: 53 };
// block colours (the game's: see js/pixel-palette.js)
const SC = { slate: 1, ice: 2, sand: 3, black: 32, maroon: 33, brown: 34, olive: 35, green: 36, teal: 37, navy: 38, purple: 39, bark: 40 };
const SCENERY_STYLES = ['none', 'nature', 'city'];

/**
 * opts: { style: 'nature' | 'city', density 0-100, spread (blocks from the track), seed, env 0-2, margin (units),
 *         maxParts (no new object once the scenery has this many parts), maxHeight (units: buildings stay below) }
 * cols: Set of track columns (x * 65536 + z, any height); ground: the track's lowest tile y.
 * → { parts: [{ id, rot, x, y, z, color }], objects: { tree: n, … } }
 */
function makeScenery(cols, ground, opts) {
  const { style = 'nature', density = 40, spread = 10, seed = 1, env = 0, margin = 6, maxParts = 20000, maxHeight = Infinity } = opts;
  const out = { parts: [], objects: {} };
  if (style === 'none' || !cols.size || density <= 0) return out;
  const rnd = seededRandom(seed >>> 0 || 1);
  // the track's cells (blocks) and the area around it
  let cx0 = Infinity, cx1 = -Infinity, cz0 = Infinity, cz1 = -Infinity;
  const cellOf = v => Math.floor((v + 2) / 4);   // cell i covers x 4i - 2 .. 4i + 1
  for (const k of cols) {
    const x = Math.round(k / 65536), z = k - x * 65536;   // (k = x * 65536 + z, |z| < 32768)
    const i = cellOf(x), j = cellOf(z);
    if (i < cx0) cx0 = i; if (i > cx1) cx1 = i; if (j < cz0) cz0 = j; if (j > cz1) cz1 = j;
  }
  const R = Math.max(2, spread) + 1;
  cx0 -= R; cx1 += R; cz0 -= R; cz1 += R;
  const NX = cx1 - cx0 + 1, NZ = cz1 - cz0 + 1;
  if (NX * NZ > 4e6) return out;   // (a track that big gets no scenery)
  // distance (in cells) from each cell to the track; a cell is free if no track column is within `margin` units of it
  const near = new Uint8Array(NX * NZ);   // 1: too close to the track
  const m = Math.ceil(margin);
  for (const k of cols) {
    const x = Math.round(k / 65536), z = k - x * 65536;
    for (let i = cellOf(x - m); i <= cellOf(x + m); i++) for (let j = cellOf(z - m); j <= cellOf(z + m); j++) {
      const a = i - cx0, b = j - cz0;
      if (a >= 0 && b >= 0 && a < NX && b < NZ) near[a * NZ + b] = 1;
    }
  }
  // cells by distance to the track (breadth first, 8 neighbours), for "how far from the road"
  const dist = new Uint16Array(NX * NZ).fill(65535), queue = [];
  for (let c = 0; c < near.length; c++) if (near[c]) { dist[c] = 0; queue.push(c); }
  for (let h = 0; h < queue.length; h++) {
    const c = queue[h], a = Math.floor(c / NZ), b = c % NZ;
    for (let da = -1; da <= 1; da++) for (let db = -1; db <= 1; db++) {
      const aa = a + da, bb = b + db;
      if (aa < 0 || bb < 0 || aa >= NX || bb >= NZ) continue;
      const n = aa * NZ + bb;
      if (dist[n] > dist[c] + 1) { dist[n] = dist[c] + 1; queue.push(n); }
    }
  }
  const used = new Uint8Array(NX * NZ);
  // smooth clumps (forests and clearings): value noise over cells
  const noise = valueNoise(rnd, 6), clump = (a, b) => noise((a + cx0) / 6, (b + cz0) / 6);
  const free = (a, b, w, d, gap = 0) => {
    for (let i = a - gap; i < a + w + gap; i++) for (let j = b - gap; j < b + d + gap; j++) {
      if (i < 0 || j < 0 || i >= NX || j >= NZ) return false;
      const c = i * NZ + j;
      if (near[c] || used[c] || dist[c] > R) return false;
    }
    return true;
  };
  const take = (a, b, w, d) => { for (let i = a; i < a + w; i++) for (let j = b; j < b + d; j++) used[i * NZ + j] = 1; };
  const put = (id, rot, a, b, y, color) => out.parts.push({ id, rot, x: (a + cx0) * 4, y: ground + y, z: (b + cz0) * 4, color });
  const count = k => { out.objects[k] = (out.objects[k] || 0) + 1; };
  const pick = list => { let t = 0; for (const [, w] of list) t += w; let r = rnd() * t; for (const [v, w] of list) if ((r -= w) < 0) return v; return list[0][0]; };
  const P = sceneryKit(put, rnd, env);

  // candidate cells in random order; each may start an object (bigger ones farther out)
  const order = [];
  for (let a = 0; a < NX; a++) for (let b = 0; b < NZ; b++) if (!near[a * NZ + b] && dist[a * NZ + b] <= R) order.push(a * NZ + b);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const want = density / 100;
  for (const c of order) {
    if (used[c]) continue;
    if (out.parts.length >= maxParts) { out.capped = true; break; }
    const a = Math.floor(c / NZ), b = c % NZ, d = dist[c], k = clump(a, b);
    if (style === 'city') {
      // blocks of buildings with streets between (every 4th row and column stays open), parks here and there
      if ((a + cx0) % 4 === 0 || (b + cz0) % 4 === 0) continue;
      if (rnd() > want * 1.4) continue;
      const kind = k < 0.25 ? 'tree' : 'building';
      if (kind === 'tree') {
        if (free(a - 1, b - 1, 3, 3)) { take(a - 1, b - 1, 3, 3); P.tree(a, b); count('tree'); }
        else if (free(a, b, 1, 1)) { take(a, b, 1, 1); P.bush(a, b); count('bush'); }
        continue;
      }
      const w = 1 + (rnd() < 0.45 ? 1 : 0), dd = 1 + (rnd() < 0.45 ? 1 : 0);
      if (!free(a, b, w, dd)) continue;
      take(a, b, w, dd);
      // taller away from the road, tallest in the middle of the city's clumps
      const h = Math.min(Math.round(3 + rnd() * 5 + Math.min(d, 10) * 0.8 * (0.5 + k) + (rnd() < 0.08 ? 10 : 0)), Math.floor(maxHeight));
      if (h < 2) continue;
      P.building(a, b, w, dd, h);
      count('building');
      continue;
    }
    // nature: clumps decide where things grow; hills farther out
    if (rnd() > want * (0.25 + 1.2 * k)) continue;
    const kinds = env === 2
      ? [['dune', d >= 3 ? 2 : 0], ['mesa', d >= 4 ? 1 : 0], ['rock', 3], ['bush', 2], ['palm', 1.2]]
      : env === 1
        ? [['hill', d >= 3 ? 1.5 : 0], ['pine', 6], ['rock', 1.5], ['bush', 0.6]]
        : [['hill', d >= 3 ? 1.2 : 0], ['tree', 5], ['pine', 1.5], ['bush', 2.5], ['rock', 1.2]];
    const kind = pick(kinds);
    if (kind === 'hill' || kind === 'dune' || kind === 'mesa') {
      const r = 1 + Math.floor(rnd() * Math.min(kind === 'mesa' ? 3 : 4, (d - 1) / 1.5)), size = 2 * r + 1;
      if (!free(a - r, b - r, size, size, 0)) continue;
      take(a - r, b - r, size, size);
      P[kind](a, b, r);
      count(kind);
    } else if (kind === 'tree' || kind === 'pine' || kind === 'palm') {
      // a 3 × 3 crown on a 1-cell trunk: needs its 3 × 3 cells
      if (!free(a - 1, b - 1, 3, 3)) {
        if (kind !== 'palm' && rnd() < 0.35 && free(a, b, 1, 1)) { take(a, b, 1, 1); P.bush(a, b); count('bush'); }
        continue;
      }
      take(a - 1, b - 1, 3, 3);
      P[kind](a, b);
      count(kind);
    } else if (free(a, b, 1, 1)) {
      take(a, b, 1, 1);
      P[kind](a, b);
      count(kind);
    }
  }
  return out;
}

/** Smooth noise 0..1 over the plane (bilinear value noise on a lattice, two octaves). */
function valueNoise(rnd, n) {
  const S = 64, g = Float32Array.from({ length: S * S }, () => rnd());
  const at = (i, j) => g[(((i % S) + S) % S) * S + (((j % S) + S) % S)];
  const smooth = t => t * t * (3 - 2 * t);
  const one = (x, y) => {
    const i = Math.floor(x), j = Math.floor(y), fx = smooth(x - i), fy = smooth(y - j);
    return (at(i, j) * (1 - fx) + at(i + 1, j) * fx) * (1 - fy) + (at(i, j + 1) * (1 - fx) + at(i + 1, j + 1) * fx) * fy;
  };
  return (x, y) => 0.7 * one(x, y) + 0.3 * one(x * 2.3 + 17, y * 2.3 + 5);
}

/** The objects, each as blocks around cell (a, b) at ground level. */
function sceneryKit(put, rnd, env) {
  const B = SCENERY_ID.BLOCK, W = SCENERY_ID.WEDGE, WC = SCENERY_ID.WEDGE_CORNER;
  const leaf = () => rnd() < 0.2 ? SC.olive : SC.green;
  // a crown: layers of cells [da, db] from y up
  const plus = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]], square = [...plus, [1, 1], [1, -1], [-1, 1], [-1, -1]];
  const layer = (a, b, y, cells, colour) => { for (const [da, db] of cells) put(B, 0, a + da, b + db, y, typeof colour === 'function' ? colour() : colour); };
  // a heap with sloped sides: heights[i][j] in 2-high steps, top colour and side colour
  const heap = (a, b, r, height, top, side) => {
    const H = (i, j) => Math.abs(i) > r || Math.abs(j) > r ? 0 : height(i, j);
    for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
      const h = H(i, j);
      for (let l = 0; l < h; l++) {
        const y = 2 * l, last = l === h - 1;
        // outside (lower) neighbours of this step: north, south, west, east
        const n = H(i, j - 1) <= l, s = H(i, j + 1) <= l, w = H(i - 1, j) <= l, e = H(i + 1, j) <= l;
        const colour = last ? top : side;
        if (last && (n || s || w || e)) {
          // a wedge rising away from the open side; corners rise to the inner corner
          if (n && s || w && e) { put(B, 0, a + i, b + j, y, colour); put(SCENERY_ID.HALF, Math.floor(rnd() * 4), a + i, b + j, y + 1, colour); continue; }
          if (s && e) put(WC, 0, a + i, b + j, y, colour);
          else if (s && w) put(WC, 3, a + i, b + j, y, colour);
          else if (n && e) put(WC, 1, a + i, b + j, y, colour);
          else if (n && w) put(WC, 2, a + i, b + j, y, colour);
          else put(W, s ? 0 : w ? 3 : n ? 2 : 1, a + i, b + j, y, colour);
        } else { put(B, 0, a + i, b + j, y, colour); put(B, 0, a + i, b + j, y + 1, colour); }
      }
    }
  };
  const round = (r, peak) => (i, j) => Math.max(0, Math.round(peak * (1 - Math.hypot(i, j) / (r + 0.75))));
  return {
    tree(a, b) {
      const trunk = 2 + Math.floor(rnd() * 3);
      for (let y = 0; y < trunk; y++) put(B, 0, a, b, y, SC.bark);
      layer(a, b, trunk, plus, leaf);
      layer(a, b, trunk + 1, square, leaf);
      layer(a, b, trunk + 2, square, leaf);
      layer(a, b, trunk + 3, plus, leaf);
      if (rnd() < 0.6) layer(a, b, trunk + 4, [[0, 0]], leaf);
    },
    pine(a, b) {
      const trunk = 1 + Math.floor(rnd() * 2), snow = env === 1;
      for (let y = 0; y < trunk; y++) put(B, 0, a, b, y, SC.bark);
      let y = trunk;
      layer(a, b, y++, square, SC.green); layer(a, b, y++, square, snow ? SC.ice : SC.green);
      layer(a, b, y++, plus, SC.green); layer(a, b, y++, plus, snow ? SC.ice : SC.green);
      const top = 2 + Math.floor(rnd() * 2);
      for (let k = 0; k < top; k++) put(B, 0, a, b, y++, snow && k === top - 1 ? SC.ice : SC.green);
    },
    palm(a, b) {
      const trunk = 5 + Math.floor(rnd() * 3);
      for (let y = 0; y < trunk; y++) put(B, 0, a, b, y, SC.brown);
      layer(a, b, trunk, square, () => rnd() < 0.5 ? SC.olive : SC.green);
      put(B, 0, a, b, trunk + 1, SC.green);
    },
    bush(a, b) {
      const c = env === 2 ? SC.olive : leaf();
      put(B, 0, a, b, 0, c);
      if (rnd() < 0.5) put(SCENERY_ID.HALF, Math.floor(rnd() * 4), a, b, 1, c);
    },
    rock(a, b) {
      const c = env === 2 ? (rnd() < 0.5 ? SC.brown : SC.maroon) : SC.slate;
      put(B, 0, a, b, 0, c);
      if (rnd() < 0.7) put(W, Math.floor(rnd() * 4), a, b, 1, c);
    },
    hill(a, b, r) {
      const peak = Math.max(1, Math.round(r * (0.6 + rnd() * 0.6)));
      heap(a, b, r, round(r, peak), env === 1 ? SC.ice : SC.green, env === 1 ? SC.slate : SC.brown);
    },
    dune(a, b, r) {
      const peak = Math.max(1, Math.round(r * (0.4 + rnd() * 0.4)));
      heap(a, b, r, round(r, peak), SC.sand, SC.sand);
    },
    mesa(a, b, r) {
      // steep layers of red rock with a flat top
      const h = 2 + Math.floor(rnd() * 3), R = r + 0.5;
      for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
        if (Math.hypot(i, j) > R) continue;
        for (let y = 0; y < 2 * h; y++) put(B, 0, a + i, b + j, y, y % 3 === 2 ? SC.brown : SC.maroon);
      }
    },
    building(a, b, w, d, h) {
      const wall = [SC.slate, SC.navy, SC.teal, SC.ice, SC.sand, SC.maroon][Math.floor(rnd() * 6)];
      const glass = wall === SC.ice || wall === SC.sand ? SC.navy : SC.black;
      for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) for (let j = 0; j < d; j++)
        put(B, 0, a + i, b + j, y, y === h - 1 ? SC.slate : y % 2 ? glass : wall);
    },
  };
}

/** The track's columns (x * 65536 + z) and lowest tile from parts with tiles [x, y, z, ...] in world units. */
function sceneryColumns(tileLists) {
  const cols = new Set();
  let ground = Infinity;
  for (const t of tileLists) for (let i = 0; i < t.length; i += 3) {
    cols.add(t[i] * 65536 + t[i + 2]);
    if (t[i + 1] < ground) ground = t[i + 1];
  }
  return { cols, ground: isFinite(ground) ? ground : 0 };
}
