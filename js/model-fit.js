'use strict';
// 3D model → game parts: "Blocks only" and "All shapes".
//
// The game places parts on a 5 m grid (1 unit) on all three axes, turned 90° at a time (24 ways), and
// parts may overlap ("block mixing"). A Block is 4 × 1 × 4 units, so placed at any whole unit and turned
// any of its three ways (flat, on its side either way) it follows a model to the unit.
//  1. The model is sampled on a fine grid (Q cells per unit): surface (cells the triangles touch), outside
//     (flood fill from the border), the inside layer touching the surface (SEAL), deeper inside, and thin
//     surface (a sheet or rod thinner than a cell, with no inside near).
//  2. The base: a unit cell is solid when at least half of it is inside, or it holds the SEAL layer or
//     thin surface. Every solid unit cell next to a non-solid one is covered by Blocks - first those lying
//     wholly in the solid (most new cells first, snuggest first), then the one sticking out least. Every
//     path from outside into the model crosses the SEAL layer, so the base has no holes: the result is
//     the model's own shape at 5 m, with the same pieces and tunnels (tests/polytrack/topo.mjs checks it).
//  3. All shapes: every other part, turned every way, placed so that one of its faces lies on the model's
//     surface where the surface faces the same way, is added (greedy, gains re-checked lazily) where it
//     fills the notches between the base's steps and the model's surface without sticking out - how much
//     of each surface cell is inside comes from the plane of the nearest triangle through it.
// Colours: each part takes the colour of the model's surface it covers.
//
// Self-contained (no outside names): the model worker is built from this function's source.
function makeModelFitLib(triBox) {

  /** Flood fill along rows (x): every cell of value E reachable from the seeds (6 neighbours, never below
   *  row 0 - the ground) becomes V. A grid of gx × gy × gz cells, x fastest, then z, then y. */
  function spanFill(A, gx, gy, gz, E, V, seeds, nSeeds) {
    const sy = gx * gz;
    let st = new Int32Array(Math.max(1 << 16, nSeeds)), n = 0;
    for (let s = 0; s < nSeeds; s++) st[n++] = seeds[s];
    while (n) {
      const g = st[--n];
      if (A[g] !== E) continue;
      const i = g % gx, row = g - i, r = row / gx, k = r % gz, j = (r - k) / gz;
      let l = g, h = g;
      while (l > row && A[l - 1] === E) l--;
      while (h < row + gx - 1 && A[h + 1] === E) h++;
      A.fill(V, l, h + 1);
      for (let d = 0; d < 4; d++) {
        const off = d === 0 ? -gx : d === 1 ? gx : d === 2 ? -sy : sy;
        if (d === 0 ? k === 0 : d === 1 ? k === gz - 1 : d === 2 ? j === 0 : j === gy - 1) continue;
        let prev = false;
        for (let x = l + off, e = h + off; x <= e; x++) {
          const em = A[x] === E;
          if (em && !prev) { if (n === st.length) { const s2 = new Int32Array(n * 2); s2.set(st); st = s2; } st[n++] = x; }
          prev = em;
        }
      }
    }
  }
  const UNIT_M = 5, BLOCK_ID = 29;
  // cell classes (low 3 bits of a cell's byte; the high 5 bits: how much parts cover it in eighths, 0-31 -
  // more than 8 = covered more than once, kept so that a part can be taken out again)
  // (SEAL: the first inside layer, touching the surface - every path from outside into the model crosses
  // it, so once parts cover all of it the model has no holes. Classes from OUT up are outside.)
  const DEEP = 0, SHELL = 1, SURF = 2, THIN = 3, SEAL = 4, OUT = 5, NEAR = 6, NEAR_THIN = 7;
  // value of covering a whole cell, per class (× 2): the layer under the surface +1; thin surface +1.5
  // (a sheet or rod thinner than a cell: without it, it is simply missing); outside -3, but only -2
  // right next to the surface (a part a little proud of the surface shows less - but bits sticking out
  // are what makes a fitted model look rough, so both cost more than covering gains)
  // (next to a thin surface only -1: no part is as thin as a sheet can be, so it comes out thicker)
  // (the layer touching the surface +4: it must be covered in the end - the sealing pass covers what the
  // greedy leaves, whatever it costs, so the greedy had better pick good parts for it first)
  const VAL = new Int8Array([0, 2, 0, 3, 4, -6, -4, -2]);
  const LAMBDA = 0.15;          // cost of one more part, in unit³ of covered value
  const OVERLAP = 0.2;          // (× 2) cost of covering what is already covered: overlaps are wasted parts
                                // and coplanar overlapping faces can flicker in the game

  // the 26 directions to a cell's neighbours (unit vectors)
  const DIR26 = new Float64Array(78), STEP26 = [];
  for (let n = 0, dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy && !dz) continue;
    const l = Math.hypot(dx, dy, dz);
    DIR26[n * 3] = dx / l; DIR26[n * 3 + 1] = dy / l; DIR26[n * 3 + 2] = dz / l; STEP26.push([dx, dy, dz]); n++;
  }

  /** 3 × 3 rotation matrix (row-major, whole numbers) of a quaternion (x, y, z, w) turning by 90° steps. */
  function quatMat([x, y, z, w]) {
    return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
      2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
      2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)].map(v => Math.round(v));
  }

  /** The game's own footprint-tile turn (Track tiles.rotated): tile (x, y, z), rotation 0-3, axis 0-5. */
  function rotTile(t, e, i, r, s) {
    if (s === 1 || s === 3 || s === 5) {
      if (r === 1) [t, i] = [-i - 1, t]; else if (r === 2) [t, i] = [-t - 1, -i - 1]; else if (r === 3) [t, i] = [i, -t - 1];
    } else if (r === 1) [t, i] = [i, -t - 1]; else if (r === 2) [t, i] = [-t - 1, -i - 1]; else if (r === 3) [t, i] = [-i - 1, t];
    if (s === 1) [t, e] = [-t - 1, -e - 1];
    else if (s === 2) [t, e] = [e, -t - 1];
    else if (s === 3) [t, e] = [-e - 1, t];
    else if (s === 4) [e, i] = [-i - 1, e];
    else if (s === 5) [e, i] = [i, -e - 1];
    return [t, e, i];
  }

  /**
   * How much of each fine cell (Q per unit) a part fills, at its own orientation. v: triangles in units.
   * Exact along the part's thinnest axis (rays cast along it), 4 × 4 samples per cell across it - so even
   * a 0.2 m plate is measured right. Returns { d: Int32Array (i, j, k per cell), f: Uint8Array (1-8) }.
   */
  function rasterize(v, Q) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], v[i + a]); hi[a] = Math.max(hi[a], v[i + a]); }
    const ext = hi.map((h, a) => h - lo[a]);
    const A = ext.indexOf(Math.min(...ext)), B = (A + 1) % 3, C = (A + 2) % 3;
    const c0 = lo.map(x => Math.floor(x * Q + 1e-6)), c1 = hi.map(x => Math.ceil(x * Q - 1e-6));
    const n = c1.map((x, a) => Math.max(1, x - c0[a]));
    const acc = new Float64Array(n[0] * n[1] * n[2]);
    const idx = (i, j, k) => (k * n[1] + j) * n[0] + i;
    const S = 4, T = v.length / 9, hits = [];
    // triangles' bounds across the ray, to skip most of them per ray
    const tb = new Float64Array(T * 4);
    for (let t = 0; t < T; t++) {
      const o = t * 9;
      tb[t * 4] = Math.min(v[o + B], v[o + 3 + B], v[o + 6 + B]); tb[t * 4 + 1] = Math.max(v[o + B], v[o + 3 + B], v[o + 6 + B]);
      tb[t * 4 + 2] = Math.min(v[o + C], v[o + 3 + C], v[o + 6 + C]); tb[t * 4 + 3] = Math.max(v[o + C], v[o + 3 + C], v[o + 6 + C]);
    }
    const cell = [0, 0, 0];
    for (let ib = 0; ib < n[B]; ib++) for (let ic = 0; ic < n[C]; ic++) for (let sb = 0; sb < S; sb++) for (let sc = 0; sc < S; sc++) {
      // (nudged off round numbers: a ray never runs exactly along a shared edge)
      const pb = (c0[B] + ib + (sb + 0.5) / S) / Q + 1.37e-7, pc = (c0[C] + ic + (sc + 0.5) / S) / Q + 2.91e-7;
      hits.length = 0;
      for (let t = 0; t < T; t++) {
        if (pb < tb[t * 4] || pb > tb[t * 4 + 1] || pc < tb[t * 4 + 2] || pc > tb[t * 4 + 3]) continue;
        const o = t * 9;
        const b0 = v[o + B], c0_ = v[o + C], b1 = v[o + 3 + B], c1_ = v[o + 3 + C], b2 = v[o + 6 + B], c2 = v[o + 6 + C];
        const d = (b1 - b0) * (c2 - c0_) - (b2 - b0) * (c1_ - c0_);
        if (Math.abs(d) < 1e-12) continue;   // edge-on to the ray
        const l1 = ((pb - b0) * (c2 - c0_) - (b2 - b0) * (pc - c0_)) / d, l2 = ((b1 - b0) * (pc - c0_) - (pb - b0) * (c1_ - c0_)) / d;
        if (l1 < 0 || l2 < 0 || l1 + l2 > 1) continue;
        hits.push(v[o + A] + l1 * (v[o + 3 + A] - v[o + A]) + l2 * (v[o + 6 + A] - v[o + A]));
      }
      if (hits.length < 2) continue;
      hits.sort((a, b) => a - b);
      cell[B] = ib; cell[C] = ic;
      for (let h = 0; h + 1 < hits.length; h += 2) {
        const a0 = hits[h] * Q, a1 = hits[h + 1] * Q;
        for (let ia = Math.max(0, Math.floor(a0) - c0[A]); ia < n[A] && c0[A] + ia < a1; ia++) {
          const ov = Math.min(a1, c0[A] + ia + 1) - Math.max(a0, c0[A] + ia);
          if (ov <= 0) continue;
          cell[A] = ia;
          acc[idx(cell[0], cell[1], cell[2])] += ov / (S * S);
        }
      }
    }
    const d = [], f = [];
    for (let k = 0; k < n[2]; k++) for (let j = 0; j < n[1]; j++) for (let i = 0; i < n[0]; i++) {
      const q = Math.round(acc[idx(i, j, k)] * 8);
      if (q < 1) continue;
      d.push(c0[0] + i, c0[1] + j, c0[2] + k); f.push(Math.min(8, q));
    }
    return { d: Int32Array.from(d), f: Uint8Array.from(f), ext };
  }

  /** A part's flat faces (triangles grouped by direction): normal, area (unit²), centre (units). */
  function faces(v) {
    const groups = new Map();
    for (let o = 0; o < v.length; o += 9) {
      const ax = v[o + 3] - v[o], ay = v[o + 4] - v[o + 1], az = v[o + 5] - v[o + 2];
      const bx = v[o + 6] - v[o], by = v[o + 7] - v[o + 1], bz = v[o + 8] - v[o + 2];
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz);
      if (l < 1e-9) continue;
      nx /= l; ny /= l; nz /= l;
      const key = `${Math.round(nx * 8)},${Math.round(ny * 8)},${Math.round(nz * 8)}`;
      let g = groups.get(key);
      if (!g) groups.set(key, g = { n: [0, 0, 0], area: 0, c: [0, 0, 0] });
      const area = l / 2;
      g.area += area;
      g.n[0] += nx * area; g.n[1] += ny * area; g.n[2] += nz * area;
      for (let a = 0; a < 3; a++) g.c[a] += area * (v[o + a] + v[o + 3 + a] + v[o + 6 + a]) / 3;
    }
    const out = [];
    let big = 0;
    for (const g of groups.values()) big = Math.max(big, g.area);
    for (const g of groups.values()) {
      // the part's main faces only (at least half the biggest): a wedge is matched by its slope and its
      // base, a block by its big faces - not by every edge strip
      if (g.area < 0.1 || g.area < big / 2) continue;
      const l = Math.hypot(...g.n);
      out.push({ n: g.n.map(x => x / l), area: g.area, c: g.c.map(x => x / g.area) });
    }
    return out.sort((a, b) => b.area - a.area).slice(0, 6);
  }

  /**
   * Every distinct way to place every part: shapes [{ id, tris (Float32Array, metres), tiles (flat, at
   * rotation 0), thin? }] in order of preference (an orientation that fills the very same cells as an
   * earlier one is left out). quats: PART_QUATS[axis][rotation].
   */
  function prepareShapes(shapes, quats, Q) {
    const orients = [], seen = new Set();
    for (const sh of shapes) {
      const v = new Float64Array(sh.tris.length);
      for (let i = 0; i < v.length; i++) v[i] = sh.tris[i] / UNIT_M;
      const base = rasterize(v, Q), fc = faces(v);
      const thin = Math.min(...base.ext) <= 0.6 + 1e-6;   // plates, beams, walls, pillars
      for (let axis = 0; axis < 6; axis++) for (let rot = 0; rot < 4; rot++) {
        const M = quatMat(quats[axis][rot]);
        const N = base.f.length, d = new Int32Array(N * 3);
        const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
        for (let c = 0; c < N; c++) {
          // the cell centre (d + ½) turned, back to a cell: whole numbers, as the cell grid turns onto itself
          const x = 2 * base.d[c * 3] + 1, y = 2 * base.d[c * 3 + 1] + 1, z = 2 * base.d[c * 3 + 2] + 1;
          for (let a = 0; a < 3; a++) {
            const w = (M[a * 3] * x + M[a * 3 + 1] * y + M[a * 3 + 2] * z - 1) / 2;
            d[c * 3 + a] = w;
            if (w < mn[a]) mn[a] = w;
            if (w > mx[a]) mx[a] = w;
          }
        }
        // the same cells (up to whole units) as an orientation already listed: nothing new
        const sh0 = mn.map(m => Math.floor(m / Q) * Q);
        const keys = new Array(N);
        for (let c = 0; c < N; c++) keys[c] = ((((d[c * 3] - sh0[0]) * 4096 + d[c * 3 + 1] - sh0[1]) * 4096 + d[c * 3 + 2] - sh0[2]) * 16 + base.f[c]);
        keys.sort((a, b) => a - b);
        let h1 = 2166136261, h2 = 5381;
        for (const k of keys) { h1 = Math.imul(h1 ^ (k & 0xffffff), 16777619) >>> 0; h2 = (Math.imul(h2, 33) + Math.floor(k / 16777216)) >>> 0; }
        const key = h1 + ':' + h2 + ':' + N;
        if (seen.has(key)) continue;
        seen.add(key);
        let minTileY = Infinity;
        for (let t = 0; t < sh.tiles.length; t += 3) minTileY = Math.min(minTileY, rotTile(sh.tiles[t], sh.tiles[t + 1], sh.tiles[t + 2], rot, axis)[1]);
        let vol = 0;
        for (let c = 0; c < N; c++) vol += base.f[c];
        orients.push({
          id: sh.id, rot, axis, M, d, f: base.f, n: N, min: mn, max: mx, minTileY, thin, vol: vol / 8 / Q ** 3,
          faces: fc.map(F => {
            const n = [0, 1, 2].map(a => M[a * 3] * F.n[0] + M[a * 3 + 1] * F.n[1] + M[a * 3 + 2] * F.n[2]);
            const c = [0, 1, 2].map(a => M[a * 3] * F.c[0] + M[a * 3 + 1] * F.c[1] + M[a * 3 + 2] * F.c[2]);
            // the unit cell just inside the face's centre
            return { n, area: F.area, cell: c.map((x, a) => Math.floor(x - n[a] * 0.25)) };
          }),
        });
      }
    }
    return orients;
  }

  /** Fine cells per unit for a model of nxu × nyu × nzu units: as many as fit in about `budget` cells. */
  function chooseQ(nxu, nyu, nzu, budget = 40e6) {
    // (2.5 m cells tell the parts' slopes apart; finer costs 3-8 × the time for little gain)
    return nxu * 8 * nyu * nzu <= budget ? 2 : 1;
  }

  /**
   * Fit parts to the model. job: { tris (file units), R, s, off, nx, ny, nz (as the voxeliser's job:
   * x / z in blocks, y in units), Q, P (free units around the model) }, orients (prepareShapes for this
   * Q), shell: the unit-sized shell voxels with colours ({ n, ijk, rgb, share } from the voxeliser at
   * 1 unit). Returns { n, parts: Int32Array (orientation, x, y, z units, model box origin at 0, 0, 0),
   * rgb, share, value (covered / wanted) }.
   */
  function fit(job, orients, shell, progress = () => {}) {
    // (P free units all round: parts standing a little past the model are still on the grid - and the
    // gain sum takes its quick path for nearly all of them)
    const { tris, R, s, off, nx, ny, nz, Q } = job, P = job.P ?? 4;
    const NX = 4 * nx + 2 * P, NY = ny + P, NZ = 4 * nz + 2 * P;          // units
    const FX = NX * Q, FY = NY * Q, FZ = NZ * Q, SY = FX * FZ;            // fine cells
    const cells = new Uint8Array(FX * FY * FZ);                           // class | covered << 3 (0-31)
    const at = (i, j, k) => (j * FZ + k) * FX + i;
    let last = Date.now();
    const t0 = last;
    const tick = p => { if (Date.now() - last > 150) { last = Date.now(); progress(p); } };

    // 1. surface: cells the triangles touch - and, for All shapes, the plane of the nearest triangle
    //    through each (how far the cell's centre is from it, and which way it faces: later, how much of
    //    the cell is inside the model)
    const T = tris.length / 9, v = new Float64Array(9), rel = new Float64Array(9);
    const planes = !orients.every(o => o.id === BLOCK_ID);
    const pDist = planes ? new Int8Array(cells.length) : null;     // signed distance, 1/64 cell (±2 cells)
    const pDir = planes ? new Uint8Array(cells.length) : null;     // nearest of the 26 directions (1-26) | |n|₁ level << 5
    for (let t = 0; t < T; t++) {
      for (let c = 0; c < 3; c++) {
        const x = tris[t * 9 + c * 3], y = tris[t * 9 + c * 3 + 1], z = tris[t * 9 + c * 3 + 2];
        // (nudged a hair, 1/1000 cell: a face lying exactly on a cell boundary - a model's flat sides at
        // whole units - then touches the cells on one side only, not a band two cells thick)
        v[c * 3] = (((R[0] * x + R[1] * y + R[2] * z) * s + off[0]) * 4 + P) * Q + 1e-3;
        v[c * 3 + 1] = ((R[3] * x + R[4] * y + R[5] * z) * s * 4 + off[1]) * Q + 1e-3;
        v[c * 3 + 2] = (((R[6] * x + R[7] * y + R[8] * z) * s + off[2]) * 4 + P) * Q + 1e-3;
      }
      // (a face lying on the ground isn't a surface to build: the ground closes the model there, as in
      // "Blocks only" - else its underside would want a layer of parts under the floor)
      if (Math.max(v[1], v[4], v[7]) < 0.05 * Q) continue;
      const cl = (x, a, b) => x < a ? a : x > b ? b : x;
      const i0 = cl(Math.floor(Math.min(v[0], v[3], v[6])), 1, FX - 2), i1 = cl(Math.floor(Math.max(v[0], v[3], v[6])), 1, FX - 2);
      const j0 = cl(Math.floor(Math.min(v[1], v[4], v[7])), 0, FY - 2), j1 = cl(Math.floor(Math.max(v[1], v[4], v[7])), 0, FY - 2);
      const k0 = cl(Math.floor(Math.min(v[2], v[5], v[8])), 1, FZ - 2), k1 = cl(Math.floor(Math.max(v[2], v[5], v[8])), 1, FZ - 2);
      // (cells farther from the triangle's plane than their half-diagonal along its normal are skipped
      // before the full test)
      const ex = v[3] - v[0], ey = v[4] - v[1], ez = v[5] - v[2], fx = v[6] - v[0], fy = v[7] - v[1], fz = v[8] - v[2];
      const pnx = ey * fz - ez * fy, pny = ez * fx - ex * fz, pnz = ex * fy - ey * fx;
      const reach = 0.5 * (Math.abs(pnx) + Math.abs(pny) + Math.abs(pnz)) * (1 + 1e-5) + 1e-9;
      const len = Math.hypot(pnx, pny, pnz) || 1, ux_ = pnx / len, uy_ = pny / len, uz_ = pnz / len;
      let dirCode = 0;
      if (planes) {
        let bd = -2;
        for (let q = 0; q < 26; q++) { const dt = ux_ * DIR26[q * 3] + uy_ * DIR26[q * 3 + 1] + uz_ * DIR26[q * 3 + 2]; if (dt > bd) { bd = dt; dirCode = q + 1; } }
        dirCode |= Math.round((Math.abs(ux_) + Math.abs(uy_) + Math.abs(uz_) - 1) / 0.7321 * 7) << 5;
      }
      for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
        const g = at(i, j, k);
        const d = pnx * (i + 0.5 - v[0]) + pny * (j + 0.5 - v[1]) + pnz * (k + 0.5 - v[2]);
        if (d > reach || d < -reach) continue;
        const q = Math.max(-127, Math.min(127, Math.round(d / len * 64)));
        if (cells[g] && (!planes || Math.abs(q) >= Math.abs(pDist[g]))) continue;   // (a nearer plane already)
        for (let c = 0; c < 3; c++) { rel[c * 3] = v[c * 3] - i - 0.5; rel[c * 3 + 1] = v[c * 3 + 1] - j - 0.5; rel[c * 3 + 2] = v[c * 3 + 2] - k - 0.5; }
        if (!triBox(rel, 0.5 + 1e-5)) continue;
        cells[g] = SURF;
        if (planes) { pDist[g] = q; pDir[g] = dirCode; }
      }
      if ((t & 1023) === 0) tick(0.3 * t / T);
    }

    const tg = [Date.now() - t0];
    // 2. outside: flood fill from the border (never through the ground)
    let q = new Int32Array(1 << 16), qh = 0, qn = 0;
    const push = a => {
      if (qn === q.length) { const q2 = new Int32Array(q.length * 2); for (let i = 0; i < qn; i++) q2[i] = q[(qh + i) & (q.length - 1)]; q = q2; qh = 0; }
      q[(qh + qn) & (q.length - 1)] = a; qn++;
    };
    const pop = () => { const g = q[qh]; qh = (qh + 1) & (q.length - 1); qn--; return g; };
    // (DEEP is 0, so "unvisited inside" until the fill says otherwise; OUT marks visited)
    {
      const seeds = [];
      for (let j = 0; j < FY; j++) for (let k = 0; k < FZ; k++) for (let i = 0; i < FX; i++) {
        if (i > 0 && i < FX - 1 && k > 0 && k < FZ - 1 && j < FY - 1) continue;
        const g = at(i, j, k);
        if (cells[g] === DEEP) seeds.push(g);
      }
      spanFill(cells, FX, FY, FZ, DEEP, OUT, seeds, seeds.length);
    }
    // Neighbours without bounds checks: every cell on the sides and top of the grid is outside by now
    // (the triangles never mark them), so a step off one row lands on another such cell, and a step
    // past either end of the array reads undefined - never DEEP. (Below the ground: past the start.)
    const N6 = [1, -1, FX, -FX, SY, -SY];
    tick(0.4);
    tg.push(Date.now() - t0);

    // 3. the inside layer under the surface (1 unit deep) is SHELL; surface with no inside within 2
    //    cells is THIN (a sheet or a pole thinner than a cell)
    // (cells inside, on the surface and next to it are never on the grid's edge: same unchecked steps)
    qh = qn = 0;
    // (the first layer, touching the surface, is SEAL)
    for (let g = 0; g < cells.length; g++) {
      if (cells[g] !== SURF) continue;
      for (let d = 0; d < 6; d++) { const h = g + N6[d]; if (cells[h] === DEEP) { cells[h] = SEAL; push(h); } }
    }
    // (breadth first, a layer at a time: Q layers in all)
    for (let layer = 1; layer < Q; layer++) {
      for (let m = qn; m > 0; m--) {
        const g = pop();
        for (let d = 0; d < 6; d++) { const h = g + N6[d]; if (cells[h] === DEEP) { cells[h] = SHELL; push(h); } }
      }
    }
    qh = qn = 0;
    tg.push(Date.now() - t0);
    // surface near inside: not thin (3 steps through surface cells from any inside cell - the corner cells
    // of a box's surface band are 3 steps out)
    const near = new Uint8Array(cells.length >> 3 || 1);   // bit set: surface cell close to the inside
    const mark = g => { near[g >> 3] |= 1 << (g & 7); };
    const marked = g => near[g >> 3] & (1 << (g & 7));
    qh = qn = 0;
    // (from the surface side: a surface cell with an inside cell next to it - far fewer than inside cells)
    for (let g = 0; g < cells.length; g++) {
      if (cells[g] !== SURF) continue;
      for (let d = 0; d < 6; d++) { const c = cells[g + N6[d]]; if (c === SHELL || c === DEEP || c === SEAL) { mark(g); push(g); break; } }
    }
    for (let step = 2; step <= 3; step++) {
      for (let m = qn; m > 0; m--) {
        const g = pop();
        for (let d = 0; d < 6; d++) { const h = g + N6[d]; if (cells[h] === SURF && !marked(h)) { mark(h); push(h); } }
      }
    }
    qh = qn = 0;
    let wanted = 0;
    for (let g = 0; g < cells.length; g++) {
      if (cells[g] === SURF && !marked(g)) cells[g] = THIN;
      if (VAL[cells[g]] > 0) wanted++;
    }
    tg.push(Date.now() - t0);
    // outside right next to the surface
    for (let g = 0; g < cells.length; g++) {
      if (cells[g] !== SURF && cells[g] !== THIN) continue;
      const near = cells[g] === THIN ? NEAR_THIN : NEAR;
      for (let d = 0; d < 6; d++) { const h = g + N6[d]; if (cells[h] === OUT || (near === NEAR_THIN && cells[h] === NEAR)) cells[h] = near; }
    }
    tick(0.5);
    tg.push(Date.now() - t0);

    // 3b. All shapes: how much of each surface cell is inside the model, in eighths (into pDir): from the
    //     nearest triangle's plane - the side of it that is inside is the one where, a step or two along
    //     its normal, the cells are inside (or, the other way, outside)
    const frac = pDir;
    if (planes) {
      const inner = c => c === DEEP || c === SHELL || c === SEAL, outer = c => c >= OUT;
      for (let g = 0; g < cells.length; g++) {
        if (cells[g] !== SURF) continue;
        const code = pDir[g], dir = (code & 31) - 1, w = 1 + (code >> 5) * 0.7321 / 7, d = pDist[g] / 64;
        let side = 0;
        if (dir >= 0) {
          const [dx, dy, dz] = STEP26[dir];
          for (let m = 1; m <= 3 && !side; m++) {
            const fw = g + m * (dx + dy * SY + dz * FX), bw = g - m * (dx + dy * SY + dz * FX);
            const a = fw >= 0 && fw < cells.length ? cells[fw] & 7 : OUT, b = bw >= 0 && bw < cells.length ? cells[bw] & 7 : OUT;
            if (inner(a) || outer(b)) side = 1; else if (inner(b) || outer(a)) side = -1;
          }
        }
        const f = side ? 0.5 + side * d / w : 0.5;
        frac[g] = f <= 0 ? 0 : f >= 1 ? 8 : Math.round(f * 8);
      }
    }

    // 4. the surface, per unit cell, and which way it faces (towards the outside cells around it)
    // (All shapes only: they start the other parts' candidates - Blocks only has its base alone)
    const units = [];   // [ux, uy, uz, nx, ny, nz, thin]
    const seenU = new Uint8Array(planes ? NX * NY * NZ : 0);
    for (let g = 0; planes && g < cells.length; g++) {
      const c = cells[g] & 7;
      if (c !== SURF && c !== THIN) continue;
      const i = g % FX, k = Math.floor(g / FX) % FZ, j = Math.floor(g / SY);
      const u = (Math.floor(j / Q) * NZ + Math.floor(k / Q)) * NX + Math.floor(i / Q);
      if (seenU[u]) continue;
      seenU[u] = 1;
      units.push(Math.floor(i / Q), Math.floor(j / Q), Math.floor(k / Q));
    }
    const step = Math.max(1, Math.floor(Q / 2)), nU = units.length / 3, unitN = new Float32Array(nU * 4);
    for (let u = 0; u < nU; u++) {
      const ux = units[u * 3], uy = units[u * 3 + 1], uz = units[u * 3 + 2];
      const cx = (ux + 0.5) * Q, cy = (uy + 0.5) * Q, cz = (uz + 0.5) * Q;
      let sx = 0, sy = 0, sz = 0, no = 0, thin = 0, inner = 0;
      // (samples at the middle of each step × step block, so they sit evenly round the centre; past the
      // grid's sides and top is outside, below it the ground. On the bottom layer the rows above count
      // across but not upwards: with no rows below to match them they would tilt every side face up.)
      const yLo = uy > 0 ? (uy - 1) * Q : 0, yHi = uy > 0 ? (uy + 2) * Q : Q;
      for (let j = Math.max(0, (uy - 1) * Q); j < (uy + 2) * Q; j += step)
        for (let k = (uz - 1) * Q; k < (uz + 2) * Q; k += step)
          for (let i = (ux - 1) * Q; i < (ux + 2) * Q; i += step) {
            const c = i < 0 || i >= FX || j >= FY || k < 0 || k >= FZ ? OUT : cells[at(i, j, k)] & 7;
            if (c === THIN) thin++;
            if (c === SHELL || c === DEEP || c === SEAL) inner++;
            if (c < OUT) continue;
            no++;
            sx += i + step / 2 - cx; sz += k + step / 2 - cz;
            if (j >= yLo && j < yHi) sy += j + step / 2 - cy;
          }
      const l = Math.hypot(sx, sy, sz);
      // no outside near (the face on the ground, or inside): nothing to match; outside all round (a
      // thin sheet or pole): no single direction
      const flat = no > 0 && l < 0.15 * no * Q;
      const ok = no > 0 && !flat;
      unitN[u * 4] = ok ? sx / l : 0; unitN[u * 4 + 1] = ok ? sy / l : 0; unitN[u * 4 + 2] = ok ? sz / l : 0;
      // (thin: a sheet or rod - no inside anywhere near; a thick surface cut at a slant leaves surface
      // cells far from the inside too, but it has the inside close by)
      unitN[u * 4 + 3] = no > 0 && ((thin > 0 && !inner) || flat) ? 1 : 0;
      if ((u & 255) === 0) tick(0.5 + 0.1 * u / nU);
    }

    // 5. gains: what covering a placement's cells is worth (cells off the grid count as outside)
    for (const o of orients) {
      o.off = new Int32Array(o.n);
      for (let c = 0; c < o.n; c++) o.off[c] = (o.d[c * 3 + 1] * FZ + o.d[c * 3 + 2]) * FX + o.d[c * 3];
      // a few cells spread over the part, for a quick first estimate of its gain
      const np = Math.min(o.n, 24);
      o.probe = new Int32Array(np);
      for (let c = 0; c < np; c++) o.probe[c] = Math.floor((c + 0.5) * o.n / np);
    }
    /** Rough gain from the probe cells (inside the grid only), scaled to the whole part. */
    function estimate(o, px, py, pz) {
      const base = at(px * Q, py * Q, pz * Q);
      let g = 0;
      for (let q = 0; q < o.probe.length; q++) { const c = o.probe[q]; g += cellValue(base + o.off[c], o.f[c]); }
      return g * norm * o.n / o.probe.length;
    }
    const norm = 1 / (16 * Q * Q * Q);
    // what covering f eighths more of a cell whose byte is b is worth: LUT[b << 4 | f]
    const LUT = new Float32Array(256 * 16);
    // (outside, a part's thin edge costs at least half a cell: what shows is the area sticking out, not
    // its volume - a fin a hair thick is as plain to see as a thick one)
    // (a thin surface cell counts as covered once half of it is: the sheet is thinner than the cell, and
    // the parts that cover it - beams - fill most of a cell, so two of them side by side would otherwise
    // seem to add up)
    for (let b = 0; b < 256; b++) for (let f = 1; f <= 8; f++) {
      const cls = b & 7, full = cls === THIN ? 4 : 8, k = 8 / full;
      const cv = b >> 3 > full ? full : b >> 3, nc = cv + f > full ? full : cv + f;
      LUT[b << 4 | f] = (cls === OUT || cls === NEAR ? VAL[cls] * Math.max(f, 4) : VAL[cls] * (nc - cv) * k) - (cv >= full && cls < OUT ? OVERLAP * f : 0);
    }
    // All shapes, the parts after the base: inside cells +2 per eighth covered, sticking out -10 (and at
    // least half a cell's worth), next to the surface -6; a surface cell: what the part covers of its
    // inside share +2, past it -6 (taken as covered from the inside out: the parts tried there have a face
    // turned the way the surface faces); covering what is covered already (the base, or its inside) -0.2
    const DETAIL = new Float32Array(256 * 16), VAL_DETAIL = [2, 2, 0, 0, 2, -10, -6, -3], K_OUT = 6;
    for (let b = 0; b < 256; b++) for (let f = 1; f <= 8; f++) {
      const cls = b & 7, cv = b >> 3 > 8 ? 8 : b >> 3, nc = cv + f > 8 ? 8 : cv + f;
      DETAIL[b << 4 | f] = (cls >= OUT ? VAL_DETAIL[cls] * Math.max(f, 4) : VAL_DETAIL[cls] * (nc - cv)) - OVERLAP * (cv + f - nc);
    }
    const SURF_LUT = new Float32Array(9 * 32 * 16);   // [inside eighths][covered][more]
    for (let fr = 0; fr <= 8; fr++) for (let cv0 = 0; cv0 < 32; cv0++) for (let f = 1; f <= 8; f++) {
      const cv = cv0 > 8 ? 8 : cv0, top = cv + f > 8 ? 8 : cv + f;
      const ins = Math.max(0, Math.min(top, fr) - Math.min(cv, fr)), outs = Math.max(0, top - Math.max(cv, fr));
      SURF_LUT[(fr * 32 + cv0) * 16 + f] = 2 * ins - K_OUT * outs - OVERLAP * (cv + f - top);
    }
    const cellValue = (g, f) => {
      const b = cells[g];
      return lut === DETAIL && (b & 7) === SURF ? SURF_LUT[(frac[g] * 32 + (b >> 3)) * 16 + f] : lut[b << 4 | f];
    };
    let lut = LUT;
    for (const o of orients) {
      // offset and fill of each cell in one number: offset × 16 + eighths filled
      o.of = new Int32Array(o.n);
      for (let c = 0; c < o.n; c++) o.of[c] = o.off[c] * 16 + o.f[c];
    }
    function gain(o, px, py, pz) {
      const base = at(px * Q, py * Q, pz * Q), f = o.f;
      const inside = px * Q + o.min[0] >= 0 && px * Q + o.max[0] < FX && py * Q + o.min[1] >= 0 && py * Q + o.max[1] < FY && pz * Q + o.min[2] >= 0 && pz * Q + o.max[2] < FZ;
      let g = 0;
      if (inside) {
        const of = o.of;
        if (lut === DETAIL) for (let c = 0; c < of.length; c++) { const x = of[c]; g += cellValue(base + (x >> 4), x & 15); }
        else for (let c = 0; c < of.length; c++) { const x = of[c]; g += lut[cells[base + (x >> 4)] << 4 | (x & 15)]; }
        return g * norm;
      }
      // (partly off the grid: cells past it are outside)
      for (let c = 0; c < o.n; c++) {
        const i = px * Q + o.d[c * 3], j = py * Q + o.d[c * 3 + 1], k = pz * Q + o.d[c * 3 + 2];
        g += i < 0 || i >= FX || j < 0 || j >= FY || k < 0 || k >= FZ ? lut[OUT << 4 | f[c]] : cellValue(at(i, j, k), f[c]);
      }
      return g * norm;
    }
    /** A cell that must end up covered (at least half): the layer just under the surface, thin surface. */
    const mustCover = (g, cls) => cls === THIN || cls === SEAL;
    /** What taking a placed part out would lose: its gain, were it placed again now (as the greedy values it). */
    function loss(o, px, py, pz) {
      place(o, px, py, pz, -1);
      const g = gain(o, px, py, pz);
      place(o, px, py, pz);
      return g;
    }
    function place(o, px, py, pz, sign = 1) {
      for (let c = 0; c < o.n; c++) {
        const i = px * Q + o.d[c * 3], j = py * Q + o.d[c * 3 + 1], k = pz * Q + o.d[c * 3 + 2];
        if (i < 0 || i >= FX || j < 0 || j >= FY || k < 0 || k >= FZ) continue;
        const g = at(i, j, k), b = cells[g], cv = (b >> 3) + sign * o.f[c];
        cells[g] = (b & 7) | (cv > 31 ? 31 : cv < 0 ? 0 : cv) << 3;
      }
    }

    // 6. candidates: a face of the part on the surface, facing the same way
    const times = { grid: Date.now() - t0, steps: tg };
    const NO = orients.length, NU = NX * NY * NZ;
    const PX = NX + 16, PZ = NZ + 16, seenP = new Uint8Array(PX * (NY + 8) * PZ), touched = [];
    let heapG = new Float32Array(1 << 16), heapO = new Int32Array(1 << 16), heapP = new Int32Array(1 << 16), hn = 0;
    const hpush = (g, o, p) => {
      if (hn === heapG.length) {
        const a = new Float32Array(hn * 2); a.set(heapG); heapG = a;
        const b = new Int32Array(hn * 2); b.set(heapO); heapO = b;
        const c = new Int32Array(hn * 2); c.set(heapP); heapP = c;
      }
      let i = hn++;
      while (i > 0) {
        const pa = (i - 1) >> 1;
        if (heapG[pa] >= g) break;
        heapG[i] = heapG[pa]; heapO[i] = heapO[pa]; heapP[i] = heapP[pa]; i = pa;
      }
      heapG[i] = g; heapO[i] = o; heapP[i] = p;
    };
    const hpop = () => {
      const g = heapG[--hn], o = heapO[hn], p = heapP[hn];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= hn) break;
        if (c + 1 < hn && heapG[c + 1] > heapG[c]) c++;
        if (heapG[c] <= g) break;
        heapG[i] = heapG[c]; heapO[i] = heapO[c]; heapP[i] = heapP[c]; i = c;
      }
      heapG[i] = g; heapO[i] = o; heapP[i] = p;
    };
    // each surface unit keeps its best few candidates (the heap would otherwise hold millions, each
    // re-checked at least once)
    const KEEP = 8, bestG = new Float32Array(nU * KEEP), bestO = new Int32Array(nU * KEEP), bestP = new Int32Array(nU * KEEP), bestN = new Uint8Array(nU);
    const bestMin = new Float32Array(nU);   // the weakest kept, once KEEP are kept
    let considered = 0, unit = 0;
    const consider = (oi, px, py, pz) => {
      const o = orients[oi];
      if (py + o.minTileY < 0) return;                       // the game refuses parts below the ground
      if (px < -8 || py < 0 || pz < -8 || px >= NX + 8 || py >= NY + 8 || pz >= NZ + 8) return;
      const p = (py * PZ + pz + 8) * PX + px + 8;
      if (seenP[p]) return;
      seenP[p] = 1; touched.push(p);
      considered++;
      // (a part that is mostly of no use where it stands is not kept as a candidate: it would rarely
      // win, and every candidate costs a re-check. Big parts are first estimated from a few cells.)
      // (a quick estimate first: far below what is needed - or below this unit's weakest kept
      // candidate - the full sum is skipped)
      const min = Math.max(LAMBDA, 0.15 * o.vol), full = bestN[unit] === KEEP;
      if (o.n > 24 && !o.thin && px * Q + o.min[0] >= 0 && px * Q + o.max[0] < FX && py * Q + o.max[1] < FY && py * Q + o.min[1] >= 0
        && pz * Q + o.min[2] >= 0 && pz * Q + o.max[2] < FZ) {
        const e = estimate(o, px, py, pz);
        if (e < 0.5 * min || (full && e < 0.6 * bestMin[unit])) return;
      }
      const g = Math.fround(gain(o, px, py, pz));
      if (g <= min || (full && g <= bestMin[unit])) return;
      const b = unit * KEEP;
      let slot = bestN[unit];
      if (!full) bestN[unit]++;
      else {
        slot = 0;
        for (let s = 1; s < KEEP; s++) if (bestG[b + s] < bestG[b + slot]) slot = s;
      }
      bestG[b + slot] = g; bestO[b + slot] = oi; bestP[b + slot] = p;
      if (bestN[unit] === KEEP) { let m = bestG[b]; for (let s = 1; s < KEEP; s++) if (bestG[b + s] < m) m = bestG[b + s]; bestMin[unit] = m; }
    };
    const placed = [], placedKeys = new Set();
    let total = 0, rechecks = 0;
    times.candidates = 0; times.greedy = 0;

    // 6. the base: Blocks, turned any of their three ways, at any whole unit, on the model's unit cells. A
    //    unit cell is solid when at least half of it is inside the model (surface cells count half), or it
    //    holds thin surface or the layer touching the surface: then the base alone seals the model (every
    //    path from outside into it crosses that layer). Every solid unit cell next
    //    to a non-solid one (the base's shell) gets covered: first by Blocks lying wholly in the solid, the
    //    one covering most still-bare shell cells first; then each cell left by the Block that sticks out
    //    least. (Blocks may overlap - "block mixing" - so they follow the model to the unit.)
    const tb0 = Date.now();
    const blockOr = [];
    orients.forEach((o, i) => { if (o.id === BLOCK_ID) blockOr.push(i); });
    const blocksOnly = blockOr.length === NO;
    const thr = job.baseShare ?? 0.5, Q3 = Q * Q * Q;
    const solid = new Uint8Array(NU);   // 1: solid; | 2: a shell cell not covered yet ("need")
    {
      // (one pass over the fine cells in order: inside counts 2, surface 1; seal and thin as flags 32 / 64)
      const wU = new Uint8Array(NU), uxOf = new Int32Array(FX);
      for (let i = 0; i < FX; i++) uxOf[i] = Math.floor(i / Q);
      let g = 0;
      for (let j = 0; j < FY; j++) for (let k = 0; k < FZ; k++) {
        const ub = (Math.floor(j / Q) * NZ + Math.floor(k / Q)) * NX;
        for (let i = 0; i < FX; i++, g++) {
          const c = cells[g] & 7;
          if (c >= OUT) continue;
          const u = ub + uxOf[i];
          if (c === DEEP || c === SHELL) wU[u] += 2; else if (c === SURF) wU[u]++; else if (c === SEAL) { wU[u] += 2; solid[u] |= 32; } else solid[u] |= 64;
        }
      }
      const full = thr * 2 * Q3;
      for (let u = 0; u < NU; u++) {
        const f = solid[u];
        solid[u] = f & 64 ? 2 : f & 32 || wU[u] >= full ? 1 : wU[u] ? 4 : 0;   // (4: some surface - maybe a bridge, below)
      }
    }
    // A thin sheet or rod growing out of a thick part: its unit cells close to the thick part are neither
    // thin nor half full - solid too when they touch both (else the sheet would come off)
    for (let u = 0; u < NU; u++) {
      if (solid[u] !== 4) continue;
      const ux = u % NX, uz = Math.floor(u / NX) % NZ, uy = Math.floor(u / (NX * NZ));
      let th = 0, fat = 0;
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const x = ux + dx, y = uy + dy, z = uz + dz;
        if (x < 0 || y < 0 || z < 0 || x >= NX || y >= NY || z >= NZ) continue;
        const sv = solid[(y * NZ + z) * NX + x];
        if (sv === 2) th = 1; else if (sv === 1) fat = 1;
      }
      solid[u] = th && fat ? 3 : 0;
    }
    for (let u = 0; u < NU; u++) solid[u] = solid[u] ? 1 : 0;
    const uAt = (x, y, z) => (y * NZ + z) * NX + x;
    // (below the ground counts as solid: a face on the ground is closed by it)
    const solidAt = (x, y, z) => y < 0 || (x >= 0 && x < NX && z >= 0 && z < NZ && y < NY && (solid[uAt(x, y, z)] & 1) === 1);
    const shellList = [], NXZ = NX * NZ;
    for (let uy = 0, u = 0; uy < NY; uy++) for (let uz = 0; uz < NZ; uz++) for (let ux = 0; ux < NX; ux++, u++) {
      if (!solid[u]) continue;
      // (solid is 0, 1, or 3 for a shell cell found already: all solid but 0)
      if (ux + 1 >= NX || !solid[u + 1] || ux < 1 || !solid[u - 1] || uz + 1 >= NZ || !solid[u + NX] || uz < 1 || !solid[u - NX]
        || uy + 1 >= NY || !solid[u + NXZ] || (uy > 0 && !solid[u - NXZ])) {
        solid[u] = 3; shellList.push(u);
        continue;
      }
      // the inside of the base is closed by its shell: nothing there needs covering (marked as covered)
      if (Q === 1) { const cv = (cells[u] >> 3) + 8; cells[u] = (cells[u] & 7) | (cv > 31 ? 31 : cv) << 3; continue; }   // (one cell per unit)
      for (let j = uy * Q; j < uy * Q + Q; j++) for (let k = uz * Q; k < uz * Q + Q; k++) for (let i = ux * Q; i < ux * Q + Q; i++) {
        const g = at(i, j, k), cv = (cells[g] >> 3) + 8;
        cells[g] = (cells[g] & 7) | (cv > 31 ? 31 : cv) << 3;
      }
    }
    // the Blocks' turns as unit boxes (from the part's grid point: lo, size)
    const bBox = blockOr.map(oi => { const o = orients[oi]; return { oi, lo: o.min.map(m => Math.floor(m / Q)), sz: o.min.map((m, a) => Math.round((o.max[a] + 1 - m) / Q)), minTileY: o.minTileY }; });
    /** A Block box with its low corner at (cx, cy, cz): [non-solid cells in it, bare shell cells in it], or null if it can't go there. */
    const boxStat = (b, cx, cy, cz) => {
      if (cx < 0 || cz < 0 || cy < 0 || cx + b.sz[0] > NX || cy + b.sz[1] > NY || cz + b.sz[2] > NZ) return null;
      if (cy - b.lo[1] + b.minTileY < 0) return null;   // (the game refuses parts below the ground)
      let spill = 0, bare = 0;
      for (let y = cy; y < cy + b.sz[1]; y++) for (let z = cz; z < cz + b.sz[2]; z++) for (let x = cx; x < cx + b.sz[0]; x++) {
        const sv = solid[uAt(x, y, z)];
        if (!sv) spill++; else if (sv & 2) bare++;
      }
      return [spill, bare];
    };
    const placeBox = (b, cx, cy, cz) => {
      const px = cx - b.lo[0], py = cy - b.lo[1], pz = cz - b.lo[2];
      place(orients[b.oi], px, py, pz);
      placed.push(b.oi, px, py, pz);
      placedKeys.add(b.oi * 1e9 + (py * PZ + pz + 8) * PX + px + 8);
      for (let y = cy; y < cy + b.sz[1]; y++) for (let z = cz; z < cz + b.sz[2]; z++) for (let x = cx; x < cx + b.sz[0]; x++) solid[uAt(x, y, z)] &= 1;
    };
    /** How snug a Block box sits: non-solid cells against its faces (0-48). Equal Blocks go snuggest first,
     *  so they start from the model's edges and tile a face instead of leaving strips between them. */
    const contact = (b, cx, cy, cz) => {
      let n = 0;
      const [sx, sy, sz] = b.sz;
      for (let y = cy; y < cy + sy; y++) for (let z = cz; z < cz + sz; z++) n += !solidAt(cx - 1, y, z) + !solidAt(cx + sx, y, z);
      for (let x = cx; x < cx + sx; x++) for (let z = cz; z < cz + sz; z++) n += !solidAt(x, cy - 1, z) + !solidAt(x, cy + sy, z);
      for (let x = cx; x < cx + sx; x++) for (let y = cy; y < cy + sy; y++) n += !solidAt(x, y, cz - 1) + !solidAt(x, y, cz + sz);
      return n;
    };
    // clean Blocks (nothing sticking out), by bare shell cells covered: buckets 1-64 (each entry: key × 64 +
    // snugness, sorted so the snuggest comes off the end first), re-checked lazily
    const buckets = [];
    const seenB = new Uint8Array(Math.ceil(bBox.length * NU / 8));   // (bit set: box positions tried)
    for (const u of shellList) {
      const ux = u % NX, uz = Math.floor(u / NX) % NZ, uy = Math.floor(u / (NX * NZ));
      for (let bi = 0; bi < bBox.length; bi++) {
        const b = bBox[bi];
        for (let dy = 0; dy < b.sz[1]; dy++) for (let dz = 0; dz < b.sz[2]; dz++) for (let dx = 0; dx < b.sz[0]; dx++) {
          const cx = ux - dx, cy = uy - dy, cz = uz - dz, key = bi * NU + uAt(cx, cy, cz);
          if (cx < 0 || cy < 0 || cz < 0 || seenB[key >> 3] & 1 << (key & 7)) continue;
          seenB[key >> 3] |= 1 << (key & 7);
          const st = boxStat(b, cx, cy, cz);
          if (!st || st[0] || !st[1]) continue;
          (buckets[st[1]] ??= []).push(key * 64 + contact(b, cx, cy, cz));
        }
      }
    }
    for (const list of buckets) if (list) list.sort((a, b) => a % 64 - b % 64);
    for (let sc = buckets.length - 1; sc > 0; sc--) {
      const list = buckets[sc];
      while (list && list.length) {
        const e = list.pop(), key = Math.floor(e / 64), bi = Math.floor(key / NU), c = key - bi * NU, b = bBox[bi];
        const cx = c % NX, cz = Math.floor(c / NX) % NZ, cy = Math.floor(c / (NX * NZ));
        const bare = boxStat(b, cx, cy, cz)[1];
        if (bare < sc) { if (bare) (buckets[bare] ??= []).push(e); continue; }
        placeBox(b, cx, cy, cz);
      }
    }
    // what is left: per bare shell cell, the Block sticking out least (then covering most)
    for (const u of shellList) {
      if (!(solid[u] & 2)) continue;
      const ux = u % NX, uz = Math.floor(u / NX) % NZ, uy = Math.floor(u / (NX * NZ));
      let best = null, bs = Infinity, bb = -1;
      for (const b of bBox) for (let dy = 0; dy < b.sz[1]; dy++) for (let dz = 0; dz < b.sz[2]; dz++) for (let dx = 0; dx < b.sz[0]; dx++) {
        const st = boxStat(b, ux - dx, uy - dy, uz - dz);
        if (st && (st[0] < bs || (st[0] === bs && st[1] > bb))) { bs = st[0]; bb = st[1]; best = [b, ux - dx, uy - dy, uz - dz]; }
      }
      if (best) placeBox(...best);
    }
    const baseCount = placed.length / 4;
    let baseOpen = 0;
    for (const u of shellList) if (solid[u] & 2) baseOpen++;
    times.base = Date.now() - tb0;
    tick(0.65);
    // 7. All shapes: the other parts where they fill the notches between the base's steps and the model's
    //    surface without sticking out (they may overlap the base). Outside the base, a surface cell counts
    //    as half inside; anything sticking out costs several times what it fills.
    lut = DETAIL;
    //    Rounds: candidates for the surface units, then the greedy; then again, only for the units where
    //    something is still uncovered (the first round's candidates were the best for a bare model - once
    //    the big parts are in, the gaps they leave need small parts nobody asked for before)
    const active = new Uint8Array(nU).fill(1);
    for (let round = 1; !blocksOnly && round <= 3; round++) {
    const tr = Date.now();
    // one orientation at a time (positions already tried for it are skipped)
    for (let oi = 0; oi < NO; oi++) {
      const o = orients[oi];
      if (o.id === BLOCK_ID) continue;
      for (const F of o.faces) {
        const ax = Math.abs(F.n[0]) > 0.99 ? 0 : Math.abs(F.n[1]) > 0.99 ? 1 : Math.abs(F.n[2]) > 0.99 ? 2 : -1;
        const sg = ax >= 0 ? Math.sign(F.n[ax]) : 0;
        for (let u = 0; u < nU; u++) {
          if (!active[u]) continue;
          const nx_ = unitN[u * 4], ny_ = unitN[u * 4 + 1], nz_ = unitN[u * 4 + 2], thin = unitN[u * 4 + 3] > 0;
          const dot = F.n[0] * nx_ + F.n[1] * ny_ + F.n[2] * nz_;
          // (within about 23°)
          if (!(dot > 0.92 || (thin && o.thin && ((!nx_ && !ny_ && !nz_) || dot > 0.5)))) continue;
          const px = units[u * 3] - F.cell[0], py = units[u * 3 + 1] - F.cell[1], pz = units[u * 3 + 2] - F.cell[2];
          unit = u;
          consider(oi, px, py, pz);
          // along an axis-aligned face also one unit out and two in (the surface lies somewhere in its
          // cell; and the layers under a top need covering where the sides show them)
          if (ax >= 0) for (const m of [1, -1, -2]) consider(oi, px + (ax === 0 ? m * sg : 0), py + (ax === 1 ? m * sg : 0), pz + (ax === 2 ? m * sg : 0));
        }
      }
      for (const p of touched) seenP[p] = 0;
      touched.length = 0;
      if (round === 1) tick(0.6 + 0.2 * (oi + 1) / NO);
    }

    for (let u = 0; u < nU; u++) if (active[u]) for (let s = 0; s < bestN[u]; s++) hpush(bestG[u * KEEP + s], bestO[u * KEEP + s], bestP[u * KEEP + s]);
    bestN.fill(0);
    // 7. greedy, with lazily re-checked gains
    times.candidates += Date.now() - tr;
    const tgr = Date.now();
    total += hn;
    while (hn) {
      rechecks++;
      const oi = heapO[0], p = heapP[0];
      hpop();
      const px = p % PX - 8, pz = Math.floor(p / PX) % PZ - 8, py = Math.floor(p / (PX * PZ));
      // (compared as stored, in single precision: else two equal candidates could swap places forever)
      const g = Math.fround(gain(orients[oi], px, py, pz));
      if (g <= LAMBDA) continue;
      if (hn && g < heapG[0]) { hpush(g, oi, p); continue; }   // worth less now than the next: back in line
      // (never the same part twice in one place: its partly filled cells would seem to fill up)
      const key = oi * 1e9 + p;
      if (placedKeys.has(key)) continue;
      placedKeys.add(key);
      place(orients[oi], px, py, pz);
      placed.push(oi, px, py, pz);
      if ((placed.length & 255) === 0) tick(0.8 + 0.15 * (1 - hn / total));
    }
    times.greedy += Date.now() - tgr;
    // still uncovered: the units with a wanted cell less than half covered
    let left = 0;
    for (let u = 0; u < nU; u++) {
      const ux = units[u * 3] * Q, uy = units[u * 3 + 1] * Q, uz = units[u * 3 + 2] * Q;
      let gap = 0;
      for (let j = uy; j < uy + Q && !gap; j++) for (let k = uz; k < uz + Q && !gap; k++) for (let i = ux; i < ux + Q; i++) {
        const b = cells[at(i, j, k)];
        if (VAL[b & 7] > 0 && b >> 3 < ((b & 7) === THIN ? 4 : 7)) { gap = 1; break; }
      }
      active[u] = gap; left += gap;
    }
    if (!left) break;
    }
    // 8. take out parts that later ones made (nearly) redundant - oldest first (a part placed early, when
    //    every position looked alike, is the likeliest to be off the grid the rest settled on)
    let removed = 0;
    // (not the base: it seals the model)
    for (let pi = baseCount * 4; pi < placed.length; pi += 4) {
      const o = orients[placed[pi]], px = placed[pi + 1], py = placed[pi + 2], pz = placed[pi + 3];
      if (loss(o, px, py, pz) > LAMBDA) continue;
      place(o, px, py, pz, -1);
      placed[pi] = -1;
      removed++;
    }
    if (removed) {
      let w = 0;
      for (let pi = 0; pi < placed.length; pi += 4) if (placed[pi] >= 0) { for (let a = 0; a < 4; a++) placed[w + a] = placed[pi + a]; w += 4; }
      placed.length = w;
    }

    // 8b. seal: every cell that must be covered (the layer under the surface, thin surface) and still
    //     isn't gets the part that covers it with the least sticking out - whatever it costs, so that the
    //     model has no holes. Candidates: every orientation, at every whole-unit place where one of its
    //     cells (filled enough) lands on the open cell; a quick estimate first, the full sum for the best.
    const tSeal = Date.now();
    const par = (i, j, k) => ((j % Q) * Q + (k % Q)) * Q + (i % Q);
    for (const o of orients) {
      // the part's cells by where they fall within a unit (i, j, k mod Q): those can land on a given cell
      const cnt = new Int32Array(Q3 + 1);
      for (let c = 0; c < o.n; c++) cnt[par(((o.d[c * 3] % Q) + Q) % Q, ((o.d[c * 3 + 1] % Q) + Q) % Q, ((o.d[c * 3 + 2] % Q) + Q) % Q) + 1]++;
      for (let p = 0; p < Q3; p++) cnt[p + 1] += cnt[p];
      const fill = cnt.slice(), byPar = new Int32Array(o.n);
      for (let c = 0; c < o.n; c++) byPar[fill[par(((o.d[c * 3] % Q) + Q) % Q, ((o.d[c * 3 + 1] % Q) + Q) % Q, ((o.d[c * 3 + 2] % Q) + Q) % Q)]++] = c;
      o.parStart = cnt; o.byPar = byPar;
    }
    // (the base has sealed it already: this only catches a base that couldn't cover its shell)
    const open = [];
    for (let g = 0; g < cells.length && baseOpen; g++) { const b = cells[g]; if (b >> 3 < 4 && mustCover(g, b & 7)) open.push(g); }
    const TOP = 12, topG = new Float64Array(TOP), topO = new Int32Array(TOP), topP = new Int32Array(TOP * 3);
    let sealed = 0;
    for (const g of open) {
      const b0 = cells[g];
      if (b0 >> 3 >= 4) continue;   // covered by a part placed for an earlier cell
      const need = 4 - (b0 >> 3);
      const ti = g % FX, tk = Math.floor(g / FX) % FZ, tj = Math.floor(g / SY), tp = par(ti % Q, tj % Q, tk % Q);
      let nTop = 0;
      for (let oi = 0; oi < NO; oi++) {
        const o = orients[oi];
        for (let s = o.parStart[tp]; s < o.parStart[tp + 1]; s++) {
          const c = o.byPar[s];
          if (o.f[c] < need) continue;
          const px = (ti - o.d[c * 3]) / Q, py = (tj - o.d[c * 3 + 1]) / Q, pz = (tk - o.d[c * 3 + 2]) / Q;
          if (py + o.minTileY < 0) continue;   // (the game refuses parts below the ground)
          const inGrid = px * Q + o.min[0] >= 0 && px * Q + o.max[0] < FX && py * Q + o.min[1] >= 0 && py * Q + o.max[1] < FY && pz * Q + o.min[2] >= 0 && pz * Q + o.max[2] < FZ;
          const e = inGrid ? estimate(o, px, py, pz) : gain(o, px, py, pz);
          if (nTop === TOP && e <= topG[TOP - 1]) continue;
          let w = nTop < TOP ? nTop++ : TOP - 1;
          while (w > 0 && topG[w - 1] < e) { topG[w] = topG[w - 1]; topO[w] = topO[w - 1]; topP[w * 3] = topP[w * 3 - 3]; topP[w * 3 + 1] = topP[w * 3 - 2]; topP[w * 3 + 2] = topP[w * 3 - 1]; w--; }
          topG[w] = e; topO[w] = oi; topP[w * 3] = px; topP[w * 3 + 1] = py; topP[w * 3 + 2] = pz;
        }
      }
      let best = -1, bestG = -Infinity;
      for (let t = 0; t < nTop; t++) {
        const gg = gain(orients[topO[t]], topP[t * 3], topP[t * 3 + 1], topP[t * 3 + 2]);
        if (gg > bestG) { bestG = gg; best = t; }
      }
      if (best < 0) continue;
      const oi = topO[best], px = topP[best * 3], py = topP[best * 3 + 1], pz = topP[best * 3 + 2];
      place(orients[oi], px, py, pz);
      placed.push(oi, px, py, pz);
      sealed++;
      if ((sealed & 63) === 0) tick(0.95);
    }
    times.seal = Date.now() - tSeal;
    let stillOpen = baseOpen;
    for (const g of open) if (cells[g] >> 3 < 4) stillOpen++;

    // 9. colours: the shell voxels (1 unit) under the surface each part covers
    const shellAt = new Int32Array(NU);
    if (shell) for (let i = 0; i < shell.n; i++) shellAt[(shell.ijk[i * 3 + 1] * NZ + shell.ijk[i * 3 + 2] + P) * NX + shell.ijk[i * 3] + P] = i + 1;
    const n = placed.length / 4, parts = new Int32Array(n * 4), rgb = new Uint8Array(n * 3), share = new Uint8Array(n);
    let covered = 0;
    let outside = 0;
    for (let g = 0; g < cells.length; g++) {
      if (VAL[cells[g] & 7] > 0 && cells[g] >> 3 >= 4) covered++;
      if ((cells[g] & 7) >= OUT && cells[g] >> 3 >= 4) outside++;
    }
    const K = 3, grp = new Float64Array(K * 4);
    for (let pi = 0; pi < n; pi++) {
      const o = orients[placed[pi * 4]], px = placed[pi * 4 + 1], py = placed[pi * 4 + 2], pz = placed[pi * 4 + 3];
      parts[pi * 4] = placed[pi * 4]; parts[pi * 4 + 1] = px - P; parts[pi * 4 + 2] = py; parts[pi * 4 + 3] = pz - P;
      grp.fill(0);
      let wc = 0, wp = 0;
      const add = (si, w) => {
        const a = shell.share[si] / 255;
        wc += w * a; wp += w * (1 - a);
        const r = shell.rgb[si * 3], gg = shell.rgb[si * 3 + 1], b = shell.rgb[si * 3 + 2];
        let best = -1, bd = Infinity;
        for (let k = 0; k < K; k++) {
          const gw = grp[k * 4 + 3];
          if (!gw) { if (best < 0 || bd > 40 * 40 * 3) best = k; break; }
          const d = (grp[k * 4] / gw - r) ** 2 + (grp[k * 4 + 1] / gw - gg) ** 2 + (grp[k * 4 + 2] / gw - b) ** 2;
          if (d < bd) { bd = d; best = k; }
        }
        grp[best * 4] += r * w; grp[best * 4 + 1] += gg * w; grp[best * 4 + 2] += b * w; grp[best * 4 + 3] += w;
      };
      if (shell) {
        for (let c = 0; c < o.n; c++) {
          const i = px * Q + o.d[c * 3], j = py * Q + o.d[c * 3 + 1], k = pz * Q + o.d[c * 3 + 2];
          if (i < 0 || i >= FX || j < 0 || j >= FY || k < 0 || k >= FZ) continue;
          const cls = cells[at(i, j, k)] & 7;
          if (cls !== SURF && cls !== THIN) continue;
          const si = shellAt[(Math.floor(j / Q) * NZ + Math.floor(k / Q)) * NX + Math.floor(i / Q)];
          if (si) add(si - 1, o.f[c]);
        }
        // nothing of the surface under it (inside the shell layer): the nearest shell voxel around it
        if (!grp[3]) {
          let found = 0;
          for (let r = 1; r <= 3 && !found; r++) for (let dj = -r; dj <= r && !found; dj++) for (let dk = -r; dk <= r && !found; dk++) for (let di = -r; di <= r && !found; di++) {
            const uj = py + dj, uk = pz + dk, ui = px + di;
            if (ui < 0 || ui >= NX || uj < 0 || uj >= NY || uk < 0 || uk >= NZ) continue;
            const si = shellAt[(uj * NZ + uk) * NX + ui];
            if (si) { add(si - 1, 1); found = 1; }
          }
        }
      }
      let top = 0;
      for (let k = 1; k < K; k++) if (grp[k * 4 + 3] > grp[top * 4 + 3]) top = k;
      const tw = grp[top * 4 + 3];
      if (tw > 0) for (let c = 0; c < 3; c++) rgb[pi * 3 + c] = Math.round(grp[top * 4 + c] / tw);
      share[pi] = Math.round(255 * wc / (wc + wp || 1));
    }
    progress(1);
    return { n, parts, rgb, share, Q, covered, wanted, outside, removed, sealed, stillOpen, base: baseCount, candidates: total, considered, rechecks, times, debug: job.debug ? { units, unitN, cells, FX, FY, FZ } : null };
  }

  return { quatMat, rotTile, rasterize, faces, prepareShapes, chooseQ, fit, LAMBDA };
}
