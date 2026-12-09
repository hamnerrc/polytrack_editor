'use strict';
// ══════════════════════════════════════════════════
// 3D MODEL → BLOCKS
// ══════════════════════════════════════════════════
// A model (js/model-files.js) is turned and scaled so its longest side is N blocks, then cut into
// voxels one block across (4 × 4 units) and one unit high - the thickness of a flat "Block" part, so
// heights get 4× the detail. Only the outer shell is built: the voxels the triangles touch (a
// conservative triangle / box test, so thin parts never fall through) that can be seen from outside
// (flood fill from the edges of the box; the ground counts as solid). Each voxel takes the colour of
// the triangles in it (for a textured triangle: the texture where the voxel lies on it, averaged over
// about one voxel) and is matched to the block colours the game really shows.
// "All shapes" (the default) builds from every part that takes the block colours - wedges, slopes,
// curves, half and quarter blocks, beams - placed and turned to follow the model on the game's 5 m
// grid (js/model-fit.js); "Blocks only" builds the voxels above from Blocks.

const MODEL_BLOCK_ID = 29;          // "Block": 4 × 1 × 4 units, 12 colours
const MODEL_BIG_VOXELS = 48e6;      // the voxel box (1 byte each): past this, building gets slow (warned, not refused)
const MODEL_FIT_MAX_CELLS = 150e6;  // the shape fitter's grid (1 byte per unit at the least): past this, Blocks only
const MODEL_VIEW_FAR = 1950;        // the game draws up to 2000 units (10 km) from the camera
// The sun: from in front of the model and a little to the right as the car sees it, so the front and one
// side are lit (track byte = compass degrees / 2; the model's front faces +Z = 90°)
const MODEL_SUN = Math.round((90 + 35) / 2);

// ── Voxeliser (runs in a Web Worker; built from this source, so it must not use page globals) ──
function makeModelVoxelLib() {
  /** Does a triangle (corners relative to the box centre) overlap the box [-h, h]³? (separating axes) */
  function triBox(v, h) {
    const x0 = v[0], y0 = v[1], z0 = v[2], x1 = v[3], y1 = v[4], z1 = v[5], x2 = v[6], y2 = v[7], z2 = v[8];
    if (Math.min(x0, x1, x2) > h || Math.max(x0, x1, x2) < -h) return false;
    if (Math.min(y0, y1, y2) > h || Math.max(y0, y1, y2) < -h) return false;
    if (Math.min(z0, z1, z2) > h || Math.max(z0, z1, z2) < -h) return false;
    const E = [x1 - x0, y1 - y0, z1 - z0, x2 - x1, y2 - y1, z2 - z1, x0 - x2, y0 - y2, z0 - z2];
    // the plane of the triangle
    const nx = E[1] * E[5] - E[2] * E[4], ny = E[2] * E[3] - E[0] * E[5], nz = E[0] * E[4] - E[1] * E[3];
    const d = nx * x0 + ny * y0 + nz * z0;
    if (Math.abs(d) > h * (Math.abs(nx) + Math.abs(ny) + Math.abs(nz))) return false;
    // the 9 axes edge × box axis
    for (let e = 0; e < 9; e += 3) {
      const ex = E[e], ey = E[e + 1], ez = E[e + 2];
      for (let a = 0; a < 3; a++) {
        const lx = a === 0 ? 0 : a === 1 ? ez : -ey, ly = a === 0 ? -ez : a === 1 ? 0 : ex, lz = a === 0 ? ey : a === 1 ? -ex : 0;
        const p0 = lx * x0 + ly * y0 + lz * z0, p1 = lx * x1 + ly * y1 + lz * z1, p2 = lx * x2 + ly * y2 + lz * z2;
        const r = h * (Math.abs(lx) + Math.abs(ly) + Math.abs(lz));
        if (Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r) return false;
      }
    }
    return true;
  }

  // ── Textures: colours are averaged in linear light (as light mixes), stored as sRGB bytes ──
  const TO_LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; TO_LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
  const TO_SRGB = new Uint8Array(4097);
  for (let i = 0; i <= 4096; i++) { const l = i / 4096; TO_SRGB[i] = Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)); }
  const srgb = l => TO_SRGB[Math.round((l < 0 ? 0 : l > 1 ? 1 : l) * 4096)];

  /** The texture at half size, quarter size, … down to 1 × 1 (averaged; transparent texels don't count). */
  function buildMips(t) {
    const mips = [{ w: t.w, h: t.h, data: t.data }];
    for (let src = mips[0]; src.w > 1 || src.h > 1;) {
      const w = Math.max(1, src.w >> 1), h = Math.max(1, src.h >> 1), d = new Uint8Array(w * h * 4), s = src.data;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let q = 0; q < 4; q++) {
          const sx = Math.min(src.w - 1, x * 2 + (q & 1)), sy = Math.min(src.h - 1, y * 2 + (q >> 1)), o = (sy * src.w + sx) * 4;
          const wt = t.alpha ? s[o + 3] / 255 : 1;
          r += TO_LIN[s[o]] * wt; g += TO_LIN[s[o + 1]] * wt; b += TO_LIN[s[o + 2]] * wt; a += wt;
        }
        const o = (y * w + x) * 4;
        if (a > 0) { d[o] = srgb(r / a); d[o + 1] = srgb(g / a); d[o + 2] = srgb(b / a); }
        d[o + 3] = t.alpha ? Math.round(255 * a / 4) : 255;
      }
      src = { w, h, data: d };
      mips.push(src);
    }
    return mips;
  }

  function wrapIndex(i, n, mode) {
    if (mode === 'clamp') return i < 0 ? 0 : i >= n ? n - 1 : i;
    if (mode === 'mirror') { const m = ((i % (2 * n)) + 2 * n) % (2 * n); return m < n ? m : 2 * n - 1 - m; }
    return ((i % n) + n) % n;
  }

  /**
   * Sample of mip level `lod` at u, v → out: linear r g b, and how opaque (0-1). Smoothed (bilinear) - or
   * the nearest texel, when texels are bigger than voxels (crisp edges, as in pixel-art textures).
   */
  function sampleTex(T, u, v, lod, out, nearest = false) {
    if (!(Math.abs(u) < 1e7) || !(Math.abs(v) < 1e7)) u = v = 0;
    const L = T.mips[lod < 0 ? 0 : lod >= T.mips.length ? T.mips.length - 1 : lod], W = L.w, H = L.h, d = L.data;
    if (nearest) {
      const o = (wrapIndex(Math.floor(u * W), W, T.wrapS) + wrapIndex(Math.floor(v * H), H, T.wrapT) * W) * 4;
      out[0] = TO_LIN[d[o]]; out[1] = TO_LIN[d[o + 1]]; out[2] = TO_LIN[d[o + 2]];
      out[3] = T.alpha ? d[o + 3] / 255 : 1;
      return;
    }
    const x = u * W - 0.5, y = v * H - 0.5, x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    let r = 0, g = 0, b = 0, a = 0;
    for (let q = 0; q < 4; q++) {
      const xi = wrapIndex(x0 + (q & 1), W, T.wrapS), yi = wrapIndex(y0 + (q >> 1), H, T.wrapT);
      const o = (yi * W + xi) * 4, wt = ((q & 1) ? fx : 1 - fx) * ((q >> 1) ? fy : 1 - fy) * (T.alpha ? d[o + 3] / 255 : 1);
      r += TO_LIN[d[o]] * wt; g += TO_LIN[d[o + 1]] * wt; b += TO_LIN[d[o + 2]] * wt; a += wt;
    }
    if (a > 0) { out[0] = r / a; out[1] = g / a; out[2] = b / a; } else out[0] = out[1] = out[2] = 0;
    out[3] = a;
  }

  /**
   * Barycentric weights (of corners 0, 1, 2) of the point of a triangle nearest p; the triangle's corner 0
   * at the origin, corners 1 and 2 at a and b (Ericson, Real-Time Collision Detection 5.1.5).
   */
  function closestOnTriangle(px, py, pz, ax, ay, az, bx, by, bz, out) {
    const d1 = ax * px + ay * py + az * pz, d2 = bx * px + by * py + bz * pz;
    if (d1 <= 0 && d2 <= 0) { out[0] = 1; out[1] = 0; out[2] = 0; return; }
    const qx = px - ax, qy = py - ay, qz = pz - az, d3 = ax * qx + ay * qy + az * qz, d4 = bx * qx + by * qy + bz * qz;
    if (d3 >= 0 && d4 <= d3) { out[0] = 0; out[1] = 1; out[2] = 0; return; }
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3 || 1); out[0] = 1 - v; out[1] = v; out[2] = 0; return; }
    const rx = px - bx, ry = py - by, rz = pz - bz, d5 = ax * rx + ay * ry + az * rz, d6 = bx * rx + by * ry + bz * rz;
    if (d6 >= 0 && d5 <= d6) { out[0] = 0; out[1] = 0; out[2] = 1; return; }
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6 || 1); out[0] = 1 - w; out[1] = 0; out[2] = w; return; }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1); out[0] = 0; out[1] = 1 - w; out[2] = w; return; }
    const den = 1 / (va + vb + vc || 1), v = vb * den, w = vc * den;
    out[0] = 1 - v - w; out[1] = v; out[2] = w;
  }

  /**
   * job: { tris, cols, has, uvs, tex, textures (with mips), R (3 × 3, row-major: file → world), s (blocks
   * per file unit), off [x, y, z] (voxel units), nx, ny, nz, ky (voxels per block upwards: 4, or 1 for
   * voxels 1 unit wide) }. Returns the outer shell: voxel positions, colours and visible faces.
   */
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

  function voxelize(job, progress = () => {}) {
    const { tris, cols, has, uvs, tex, textures, R, s, off, nx, ny, nz } = job, ky = job.ky ?? 4;
    const smp = new Float64Array(4), bary = new Float64Array(3);
    const gx = nx + 2, gy = ny + 1, gz = nz + 2;     // a free border all round (none below: the ground)
    const G = new Uint8Array(gx * gy * gz);          // 0 empty, 1 surface, 2 outside
    const at = (i, j, k) => (j * gz + k) * gx + i;
    const slot = new Map();                          // surface voxel → colour accumulator
    // Colours per voxel: up to K groups of similar colours (r g b weighted, weight), plus the weight of
    // uncoloured triangles. The voxel takes its heaviest group - not the average of all: where two faces
    // of different colours meet, a block shows one of them, not a third colour in between.
    const K = 3, STRIDE = K * 4 + 1;
    let acc = new Float32Array(STRIDE * 65536), nAcc = 0;
    const T = tris.length / 9, v = new Float64Array(9), rel = new Float64Array(9);
    let last = Date.now();
    for (let t = 0; t < T; t++) {
      for (let c = 0; c < 3; c++) {
        const x = tris[t * 9 + c * 3], y = tris[t * 9 + c * 3 + 1], z = tris[t * 9 + c * 3 + 2];
        v[c * 3] = (R[0] * x + R[1] * y + R[2] * z) * s + off[0] + 1;
        v[c * 3 + 1] = (R[3] * x + R[4] * y + R[5] * z) * s * ky + off[1];
        v[c * 3 + 2] = (R[6] * x + R[7] * y + R[8] * z) * s + off[2] + 1;
      }
      // voxels under the triangle's bounding box (a face exactly on the far side of the box still
      // touches the last row of voxels)
      const cl = (x, a, b) => x < a ? a : x > b ? b : x;
      const i0 = cl(Math.floor(Math.min(v[0], v[3], v[6])), 1, gx - 2), i1 = cl(Math.floor(Math.max(v[0], v[3], v[6])), 1, gx - 2);
      const j0 = cl(Math.floor(Math.min(v[1], v[4], v[7])), 0, gy - 2), j1 = cl(Math.floor(Math.max(v[1], v[4], v[7])), 0, gy - 2);
      const k0 = cl(Math.floor(Math.min(v[2], v[5], v[8])), 1, gz - 2), k1 = cl(Math.floor(Math.max(v[2], v[5], v[8])), 1, gz - 2);
      // area in voxel units (a tiny triangle counts for less than a big one crossing the voxel)
      const ax = v[3] - v[0], ay = v[4] - v[1], az = v[5] - v[2], bx = v[6] - v[0], by = v[7] - v[1], bz = v[8] - v[2];
      const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx, area2 = cx * cx + cy * cy + cz * cz;
      // (a face lying on the ground can't be seen: it hardly counts towards the colour of the voxels it
      // shares with the sides - else a model's bottom colour would run along the foot of every side)
      const onGround = Math.max(v[1], v[4], v[7]) < 0.05;
      const w = Math.max(1e-6, Math.min(1, Math.sqrt(area2) / 2)) * (onGround ? 1e-3 : 1);
      const coloured = has && has[t];
      // textured: the mip level whose texels are about one voxel across (a voxel face is 1 × 1 in voxel units)
      const TX = coloured && tex && tex[t] >= 0 ? textures[tex[t]] : null;
      let lod = 0, nearest = false;
      if (TX) {
        const o = t * 6, texels = Math.abs((uvs[o + 2] - uvs[o]) * (uvs[o + 5] - uvs[o + 1]) - (uvs[o + 4] - uvs[o]) * (uvs[o + 3] - uvs[o + 1])) / 2 * TX.w * TX.h;
        const across = Math.sqrt(texels / Math.max(1e-9, Math.sqrt(area2) / 2));   // texels per voxel
        if (across > 1) lod = Math.round(Math.log2(across)); else nearest = true;
      }
      const same = !TX && coloured && cols[t * 9] === cols[t * 9 + 3] && cols[t * 9] === cols[t * 9 + 6] && cols[t * 9 + 1] === cols[t * 9 + 4]
        && cols[t * 9 + 1] === cols[t * 9 + 7] && cols[t * 9 + 2] === cols[t * 9 + 5] && cols[t * 9 + 2] === cols[t * 9 + 8];
      for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
        for (let c = 0; c < 3; c++) { rel[c * 3] = v[c * 3] - i - 0.5; rel[c * 3 + 1] = v[c * 3 + 1] - j - 0.5; rel[c * 3 + 2] = v[c * 3 + 2] - k - 0.5; }
        if (!triBox(rel, 0.5 + 1e-5)) continue;   // (a hair bigger: rounding never loses a face lying on the box's edge)
        const g = at(i, j, k);
        G[g] = 1;
        let sl = slot.get(g);
        if (sl === undefined) {
          sl = nAcc++;
          if ((sl + 1) * STRIDE > acc.length) { const a2 = new Float32Array(acc.length * 2); a2.set(acc); acc = a2; }
          slot.set(g, sl);
        }
        const o = sl * STRIDE;
        if (!coloured) { acc[o + K * 4] += w; continue; }
        let r, gg, b, wt = w;
        if (same) { r = cols[t * 9]; gg = cols[t * 9 + 1]; b = cols[t * 9 + 2]; }
        else {
          // colour at the point of the triangle nearest the voxel centre (where two triangles meet, both
          // then give the colour of the same spot on their shared edge)
          closestOnTriangle(-rel[0], -rel[1], -rel[2], ax, ay, az, bx, by, bz, bary);   // (centre relative to corner 0)
          const l0 = bary[0], l1 = bary[1], l2 = bary[2];
          r = l0 * cols[t * 9] + l1 * cols[t * 9 + 3] + l2 * cols[t * 9 + 6];
          gg = l0 * cols[t * 9 + 1] + l1 * cols[t * 9 + 4] + l2 * cols[t * 9 + 7];
          b = l0 * cols[t * 9 + 2] + l1 * cols[t * 9 + 5] + l2 * cols[t * 9 + 8];
          if (TX) {
            const q = t * 6;
            sampleTex(TX, l0 * uvs[q] + l1 * uvs[q + 2] + l2 * uvs[q + 4], l0 * uvs[q + 1] + l1 * uvs[q + 3] + l2 * uvs[q + 5], lod, smp, nearest);
            if (smp[3] <= 0.01) continue;   // transparent here: no colour from this triangle
            wt = w * smp[3];
            if (TX.useTint === false) { r = srgb(smp[0]); gg = srgb(smp[1]); b = srgb(smp[2]); }
            else { r = srgb(smp[0] * TO_LIN[Math.round(r)]); gg = srgb(smp[1] * TO_LIN[Math.round(gg)]); b = srgb(smp[2] * TO_LIN[Math.round(b)]); }
          }
        }
        // into the group whose colour is within 40 (per channel, roughly), else a new group, else the nearest
        let best = -1, bd = Infinity;
        for (let q = 0; q < K; q++) {
          const gw = acc[o + q * 4 + 3];
          if (!gw) { if (best < 0 || bd > 40 * 40 * 3) { best = q; bd = 40 * 40 * 3; } break; }
          const d = (acc[o + q * 4] / gw - r) ** 2 + (acc[o + q * 4 + 1] / gw - gg) ** 2 + (acc[o + q * 4 + 2] / gw - b) ** 2;
          if (d < bd) { bd = d; best = q; }
        }
        const go = o + best * 4;
        acc[go] += r * wt; acc[go + 1] += gg * wt; acc[go + 2] += b * wt; acc[go + 3] += wt;
      }
      if ((t & 1023) === 0 && Date.now() - last > 150) { last = Date.now(); progress(0.85 * t / T); }
    }
    // outside: flood fill from the border (6 neighbours; never through the ground)
    const seeds = [];
    for (let j = 0; j < gy; j++) for (let k = 0; k < gz; k++) for (let i = 0; i < gx; i++) {
      if (i > 0 && i < gx - 1 && k > 0 && k < gz - 1 && j < gy - 1) continue;
      const g = at(i, j, k);
      if (!G[g]) seeds.push(g);
    }
    spanFill(G, gx, gy, gz, 0, 2, seeds, seeds.length);
    const sx = 1, sz = gx, sy = gx * gz;
    progress(0.95);
    // the shell: surface voxels next to the outside; faces: +x 1, -x 2, +y 4, -y 8, +z 16, -z 32
    let cap = 65536, ijk = new Uint16Array(cap * 3), rgb = new Uint8Array(cap * 3), share = new Uint8Array(cap), faces = new Uint8Array(cap), n = 0;
    let surface = 0;
    for (let j = 0; j < gy - 1; j++) for (let k = 1; k < gz - 1; k++) for (let i = 1; i < gx - 1; i++) {
      const g = at(i, j, k);
      if (G[g] !== 1) continue;
      surface++;
      const f = (G[g + sx] === 2 ? 1 : 0) | (G[g - sx] === 2 ? 2 : 0) | (G[g + sy] === 2 ? 4 : 0) | (j > 0 && G[g - sy] === 2 ? 8 : 0)
        | (G[g + sz] === 2 ? 16 : 0) | (G[g - sz] === 2 ? 32 : 0);
      if (!f) continue;
      if (n === cap) {
        cap *= 2;
        const a = new Uint16Array(cap * 3); a.set(ijk); ijk = a;
        const b = new Uint8Array(cap * 3); b.set(rgb); rgb = b;
        const c = new Uint8Array(cap); c.set(share); share = c;
        const d = new Uint8Array(cap); d.set(faces); faces = d;
      }
      const o = slot.get(g) * STRIDE, wp = acc[o + K * 4];
      let top = 0, wc = 0;
      for (let q = 0; q < K; q++) { wc += acc[o + q * 4 + 3]; if (acc[o + q * 4 + 3] > acc[o + top * 4 + 3]) top = q; }
      const tw = acc[o + top * 4 + 3];
      ijk[n * 3] = i - 1; ijk[n * 3 + 1] = j; ijk[n * 3 + 2] = k - 1;
      if (tw > 0) for (let c = 0; c < 3; c++) rgb[n * 3 + c] = Math.round(acc[o + top * 4 + c] / tw);
      share[n] = Math.round(255 * wc / (wc + wp || 1));   // how much of it the file coloured (the rest: the chosen colour)
      faces[n] = f;
      n++;
    }
    return { nx, ny, nz, n, surface, ijk: ijk.slice(0, n * 3), rgb: rgb.slice(0, n * 3), share: share.slice(0, n), faces: faces.slice(0, n) };
  }
  return { voxelize, triBox, buildMips, sampleTex };
}

/** Get a newly loaded mesh's textures ready for the voxeliser (their smaller copies, made once). */
let modelVoxelLib = null;
function prepareModelTextures(mesh) {
  modelVoxelLib ??= makeModelVoxelLib();
  for (const t of mesh.textures || []) if (t && !t.mips) t.mips = modelVoxelLib.buildMips(t);
}

// (runs in the worker: MODEL_BLOCK_ID_W is set at the top of its source)
function modelWorkerMain() {
  const lib = makeModelVoxelLib(), fitLib = makeModelFitLib(lib.triBox);
  let mesh = null, shapes = null, quats = null;
  const orientsByQ = {};
  onmessage = e => {
    const m = e.data;
    if (m.mesh) { mesh = m.mesh; return; }
    if (m.shapes) { shapes = m.shapes; quats = m.quats; return; }
    const progress = p => postMessage({ id: m.id, progress: p });
    try {
      const job = { ...mesh, ...m.job };
      if (!job.fit) {
        const out = lib.voxelize(job, progress);
        postMessage({ id: m.id, vox: out }, [out.ijk.buffer, out.rgb.buffer, out.share.buffer, out.faces.buffer]);
        return;
      }
      // best fit: the colours from voxels one unit across, then the parts
      const shell = lib.voxelize({ ...job, s: job.s * 4, ky: 1, off: [job.off[0] * 4, job.off[1], job.off[2] * 4], nx: job.nx * 4, nz: job.nz * 4 }, p => progress(0.2 * p));
      const Q = fitLib.chooseQ(4 * job.nx + 8, job.ny + 4, 4 * job.nz + 8);
      // (Blocks only: the Block in its three turns - flat, and on its side two ways)
      const orients = orientsByQ[Q + job.fit] ??= fitLib.prepareShapes(job.fit === 'blocks' ? shapes.filter(s => s.id === MODEL_BLOCK_ID_W) : shapes, quats, Q);
      const r = fitLib.fit({ ...job, Q }, orients, shell, p => progress(0.2 + 0.8 * p));
      const kinds = new Int32Array(orients.length * 3);
      orients.forEach((o, i) => { kinds[i * 3] = o.id; kinds[i * 3 + 1] = o.rot; kinds[i * 3 + 2] = o.axis; });
      postMessage({ id: m.id, vox: { fit: true, blocks: job.fit === 'blocks', n: r.n, parts: r.parts, rgb: r.rgb, share: r.share, kinds, Q, covered: r.covered, wanted: r.wanted, open: r.stillOpen } },
        [r.parts.buffer, r.rgb.buffer, r.share.buffer, kinds.buffer]);
    } catch (err) {
      postMessage({ id: m.id, error: String(err && err.message || err) });
    }
  };
}

/** The colourable parts' hitboxes (js/part-shapes.js) as triangles in metres, with their footprints. */
let modelShapeList = null;
function modelShapes() {
  if (!modelShapeList) {
    const tiles = new Map(PART_CATALOG.map(c => [c.id, c.t]));
    modelShapeList = PART_SHAPES.map(p => {
      const b = atob(p.tris), u = new Uint8Array(b.length);
      for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
      const q = new Int16Array(u.buffer), tris = new Float32Array(q.length);
      for (let i = 0; i < q.length; i++) tris[i] = q[i] / PART_SHAPE_STEP;
      return { id: p.id, name: p.name, tris, tiles: tiles.get(p.id) };
    });
  }
  return modelShapeList;
}
/** The shape fitter's grid, in unit cells (js/model-fit.js: 4 units of margin around the sides and above). */
const modelFitCells = L => (4 * L.nx + 8) * (L.ny + 4) * (4 * L.nz + 8);
/**
 * How to build: 'fit' (all shapes, the default), 'blocks' (Blocks only, turned any way, on the 5 m grid) -
 * or false past what the browser can hold: flat Blocks on the block grid (one per 4 × 1 × 4 voxel).
 */
const modelFitting = L => !!L && modelFitCells(L) <= MODEL_FIT_MAX_CELLS && ($('modelShapes').value === 'blocks' ? 'blocks' : 'fit');
/** What the current blocks were built for: turn, size and shapes. */
const modelKey = L => JSON.stringify([L?.R, L?.side, $('modelShapes').value, modelFitting(L)]);

// ── State ──────────────────────────────────────────
const modelState = {
  mesh: null, worker: null, workerUrl: null, workerBusy: false,
  job: 0, jobKey: '', jobLayout: null, vox: null, voxKey: '', voxLayout: null, voxTimer: 0, pending: false,
  layout: null, colours: null, blockColour: 2,
};

/** Block colours (seen from above, as the pixel art uses them) for one environment: [{ id, color, rgb, lab }]. */
function modelPalette(env) {
  return PIXEL_PALETTE[env].filter(p => p.id === MODEL_BLOCK_ID).map(p => ({ ...p, lab: rgbToOklab(p.rgb) }));
}

// ── Orientation and size ───────────────────────────
const deg = a => a * Math.PI / 180;
function mat3Mul(a, b) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return r;
}
/**
 * File coordinates → world (Y up): first the file's up axis is turned to Y, then roll (about the
 * world's Z), pitch (about X) and spin (about the vertical).
 */
function modelRotation() {
  const up = $('modelUp').value;
  const base = up === 'z' ? [1, 0, 0, 0, 0, 1, 0, -1, 0] : up === 'x' ? [0, 1, 0, 1, 0, 0, 0, 0, -1] : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const y = deg(num('modelSpin', 0)), p = deg(num('modelPitch', 0)), r = deg(num('modelRoll', 0));
  const Ry = [Math.cos(y), 0, Math.sin(y), 0, 1, 0, -Math.sin(y), 0, Math.cos(y)];
  const Rx = [1, 0, 0, 0, Math.cos(p), -Math.sin(p), 0, Math.sin(p), Math.cos(p)];
  const Rz = [Math.cos(r), -Math.sin(r), 0, Math.sin(r), Math.cos(r), 0, 0, 0, 1];
  return mat3Mul(Ry, mat3Mul(Rx, mat3Mul(Rz, base)));
}

/** Where everything goes for the current orientation and size (in voxels and game units). */
function modelLayout() {
  const { tris } = modelState.mesh, R = modelRotation();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    for (let a = 0; a < 3; a++) {
      const w = R[a * 3] * x + R[a * 3 + 1] * y + R[a * 3 + 2] * z;
      if (w < lo[a]) lo[a] = w;
      if (w > hi[a]) hi[a] = w;
    }
  }
  const ext = hi.map((h, a) => h - lo[a]), longest = Math.max(...ext) || 1;
  const side = int('modelSizeValue', 30, 1);
  const s = side / longest;   // blocks per file unit
  const cells = [ext[0] * s, ext[1] * s * 4, ext[2] * s];
  const [nx, ny, nz] = cells.map(c => Math.max(1, Math.ceil(c - 1e-6)));
  // centred in its voxel box; resting on the ground
  const off = [(nx - cells[0]) / 2 - lo[0] * s, -lo[1] * s * 4, (nz - cells[2]) / 2 - lo[2] * s];
  // The car starts on the ground in front of the model, facing it (-Z): far enough back that the model
  // fills the upper half of the screen (70° view, 16:10) - the horizon is at the middle.
  const tan = Math.tan(deg(35));
  const D = Math.max(12, Math.ceil(Math.max(ny / (0.88 * tan), 2 * nx / (0.9 * tan * 1.6))) + 2);
  const ox = -2 * nx, oz = -D - 4 * nz;
  return { R, s, off, nx, ny, nz, side, ox, oz, D, far: D + 4 * nz, voxels: (nx + 2) * (ny + 1) * (nz + 2), lo, ext };
}

// ── Building the blocks ────────────────────────────
function modelWorker() {
  if (!modelState.workerUrl) {
    const src = `'use strict';\nconst MODEL_BLOCK_ID_W = ${MODEL_BLOCK_ID};\n${makeModelVoxelLib}\n${makeModelFitLib}\n(${modelWorkerMain})();\n`;
    modelState.workerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  }
  if (!modelState.worker) {
    const w = new Worker(modelState.workerUrl);
    w.onmessage = onModelWorkerMessage;
    const m = modelState.mesh;
    w.postMessage({ mesh: { tris: m.tris, cols: m.cols, has: m.has, uvs: m.uvs || null, tex: m.tex || null,
      textures: m.textures ? m.textures.map(t => t && { w: t.w, h: t.h, mips: t.mips, wrapS: t.wrapS, wrapT: t.wrapT, alpha: t.alpha, useTint: t.useTint }) : null } });
    w.postMessage({ shapes: modelShapes(), quats: PART_QUATS });
    modelState.worker = w;
  }
  return modelState.worker;
}

function stopModelWorker() {
  modelState.worker?.terminate();
  modelState.worker = null;
  modelState.workerBusy = false;
}

/** Re-voxelise for the current settings (a running job is dropped: the worker is replaced). */
function rebuildModel() {
  if (!modelState.mesh) return;
  modelState.pending = false;
  const L = modelLayout();
  modelState.layout = L;
  modelView.setMeshTransform(L);
  updateModelHints();
  const key = modelKey(L);
  if (key === modelState.voxKey && modelState.vox) { finishModel(); return; }
  if (modelState.workerBusy) stopModelWorker();
  const id = ++modelState.job;
  modelState.jobKey = key;
  modelState.jobLayout = L;
  modelState.workerBusy = true;
  setModelBusy('Building the blocks…');
  modelWorker().postMessage({ id, job: { R: L.R, s: L.s, off: L.off, nx: L.nx, ny: L.ny, nz: L.nz, fit: modelFitting(L) } });
}

function onModelWorkerMessage(e) {
  const m = e.data;
  if (m.id !== modelState.job) return;
  if (m.progress !== undefined) { setModelBusy(`Building the blocks… ${Math.round(m.progress * 100)} %`); return; }
  modelState.workerBusy = false;
  if (m.error) { showModelError(/array length|allocat|memory/i.test(m.error) ? 'Too big for the browser\'s memory - try a smaller size.' : 'Could not build the blocks: ' + m.error); return; }
  modelState.vox = m.vox;
  modelState.voxKey = modelState.jobKey;
  modelState.voxLayout = modelState.jobLayout;
  finishModel();
}

/** Colours for the voxels (from the file, or the one chosen colour), stats, preview and code. */
function finishModel() {
  const vox = modelState.vox, L = modelState.voxLayout;
  if (!vox || !L) return;
  const env = $('modelEnv').value, palette = modelPalette(env);
  const fromFile = $('modelColours').value === 'file' && modelState.mesh.cols;
  const pick = palette.findIndex(p => p.color === modelState.blockColour);
  const chosen = palette[pick >= 0 ? pick : 0];
  const idx = new Uint8Array(vox.n), cache = new Map();
  const mixed = fromFile ? new Uint8Array(vox.n * 3) : null;
  for (let i = 0; i < vox.n; i++) {
    if (!fromFile) { idx[i] = pick >= 0 ? pick : 0; continue; }
    const a = vox.share[i] / 255;
    const rgb = [0, 1, 2].map(c => Math.round(vox.rgb[i * 3 + c] * a + chosen.rgb[c] * (1 - a)));
    mixed.set(rgb, i * 3);
    const key = rgb[0] << 16 | rgb[1] << 8 | rgb[2];
    let m = cache.get(key);
    if (m === undefined) { m = nearest(palette, rgb).index; cache.set(key, m); }
    idx[i] = m;
  }
  const counts = new Uint32Array(palette.length);
  for (let i = 0; i < vox.n; i++) counts[idx[i]]++;
  modelState.colours = { palette, idx, counts, env, fit: !!vox.fit };
  modelState.hard = fromFile ? hardColourStats(fn => { const step = Math.max(1, Math.floor(vox.n / 200000)); for (let i = 0; i < vox.n; i += step) fn(mixed[i * 3], mixed[i * 3 + 1], mixed[i * 3 + 2]); }, palette) : null;
  if (vox.fit) modelView.setParts(vox, modelShapes(), PART_QUATS, palette, idx, L);
  else modelView.setBlocks(vox, palette, idx, L);
  modelView.setScene({ ground: PIXEL_PALETTE[env].find(p => p.id === null).rgb, L });
  setModelBusy('');
  refreshModelStats();
  renderModelLegend();
  updateModelHints();
  scheduleCode('model', 0);
}

function showModelError(msg) {
  setModelBusy('');
  $('modelBadge').textContent = msg;
  modelView.setBlocks(null);
  refreshModelStats();
  scheduleCode('model', 0);
}

function setModelBusy(msg) {
  $('modelBadge').textContent = msg;
  if (msg) scheduleCode('model', 0);   // the old code no longer fits: say so straight away
}

// ── Stats, legend, hints ───────────────────────────
function refreshModelStats() {
  if (state.mode !== 'model') return;
  const m = modelState.mesh, v = modelState.vox, L = modelState.layout;
  setStat('A', m ? (m.tris.length / 9).toLocaleString() : '-');
  setStat('B', v ? v.n.toLocaleString() : '-', v?.fit && !v.blocks ? 'Parts' : 'Blocks');
  setStat('C', v && modelState.colours ? String(modelState.colours.counts.filter(Boolean).length) : '-');
  setStat('D', L ? `${L.nx} × ${(L.ny / 4).toFixed(L.ny % 4 ? 2 : 0).replace(/\.?0+$/, '')} × ${L.nz}` : '-');
  $('modelCount').textContent = v ? v.n.toLocaleString() : '0';
  $('modelCountLabel').textContent = v?.fit && !v.blocks ? 'Parts' : 'Blocks';
  $('modelDims').textContent = L ? `${L.nx} × ${L.nz}, ${L.ny} layers` : '-';
}

function renderModelLegend() {
  const c = modelState.colours;
  if (!c) { $('modelLegend').replaceChildren(); return; }
  const rows = [];
  c.palette.forEach((p, i) => {
    if (!c.counts[i]) return;
    const row = document.createElement('div');
    row.className = 'map-row';
    const sw = document.createElement('div');
    sw.className = 'swatch';
    sw.style.background = cssRgb(p.rgb);
    const label = document.createElement('span');
    label.textContent = c.fit ? `Colour ${p.color}` : `Block · ID ${p.id}, colour ${p.color}`;
    const count = document.createElement('span');
    count.className = 'legend-count';
    count.textContent = c.counts[i].toLocaleString();
    row.append(sw, label, count);
    rows.push([c.counts[i], row]);
  });
  $('modelLegend').replaceChildren(...rows.sort((a, b) => b[0] - a[0]).map(r => r[1]));
}

function updateModelHints() {
  const m = modelState.mesh, L = modelState.layout, v = modelState.vox;
  // colour source
  const info = [];
  if (m) {
    info.push(`${m.name}: ${(m.tris.length / 9).toLocaleString()} triangles.`);
    info.push(m.cols ? `Colours from the file (${m.colourInfo}).` : 'No colours in the file: built in the colour below.');
    if (m.note) info.push(m.note);
  }
  $('modelInfo').textContent = info.join(' ') || 'STL, 3MF, GLB / glTF, OBJ or PLY. With textures: pick the images too, or a .zip, or drop the folder.';
  const fileOpt = $('modelColours').querySelector('option[value="file"]');
  fileOpt.disabled = !(m && m.cols);
  const fileBtn = $('modelColours').nextElementSibling?.querySelector('button');
  if (fileBtn) { fileBtn.disabled = fileOpt.disabled; fileBtn.title = fileOpt.disabled ? 'This file has no colours' : ''; }
  if (!(m && m.cols) && $('modelColours').value === 'file') { $('modelColours').value = 'one'; $('modelColours')._syncSeg?.(); }
  $('modelColourPick').hidden = !!(m && m.cols && $('modelColours').value === 'file' && m.has.every(Boolean));
  $('modelColourPickLabel').textContent = m && m.cols && $('modelColours').value === 'file' ? 'Colour for uncoloured parts' : 'Colour';
  // size / view distance / part count
  const warn = [];
  if (L) {
    $('modelSizeHint').textContent = `${L.nx} × ${L.nz} blocks, ${L.ny} layers high (4 per block). The car starts ${L.D} units away, facing it.`;
    if (L.voxels > MODEL_BIG_VOXELS || (v && v.n > BIG_TRACK_PARTS)) warn.push(BIG_WARNING);
    if (L.far > MODEL_VIEW_FAR) warn.push('The back is past the view distance: fly closer with / to see it.');
    if (!modelFitting(L)) warn.push('Too big to fit parts to the unit: built from flat Blocks on the block grid.');
  }
  $('modelWarn').textContent = warn.join(' ');
  $('modelWarn').hidden = !warn.length;
  // colours the blocks can't show well
  renderColourWarning($('modelColorWarn'), modelState.hard, 'of the model');
}

// ── Track code ─────────────────────────────────────
function buildModelLines() {
  const v = modelState.vox, L = modelState.voxLayout, c = modelState.colours;
  if (!v || !L || !c || !v.n) return [];
  if (v.fit) {
    // one line per part, turn and colour; positions in units from the model box's corner
    const groups = new Map();
    for (let i = 0; i < v.n; i++) {
      const k = v.parts[i * 4], color = c.palette[c.idx[i]].color, key = k * 64 + color;
      let l = groups.get(key);
      if (!l) groups.set(key, l = { id: v.kinds[k * 3], rot: v.kinds[k * 3 + 1], axis: v.kinds[k * 3 + 2], color, packed: [], unique: true });
      l.packed.push(L.ox + v.parts[i * 4 + 1], v.parts[i * 4 + 2], L.oz + v.parts[i * 4 + 3]);
    }
    const out = [...groups.values()];
    out.push({ id: BLOCK.START, rot: 0, points: [{ x: 0, y: 0, z: 0 }] });
    return out;
  }
  const lines = c.palette.map(p => ({ id: MODEL_BLOCK_ID, color: p.color, rot: 0, packed: null, n: 0, unique: true }));
  lines.forEach((l, i) => { l.packed = new Int32Array(c.counts[i] * 3); });
  for (let i = 0; i < v.n; i++) {
    const l = lines[c.idx[i]], o = l.n++ * 3;
    l.packed[o] = L.ox + 4 * v.ijk[i * 3] + 2;      // a Block covers x - 2 .. x + 1
    l.packed[o + 1] = v.ijk[i * 3 + 1];
    l.packed[o + 2] = L.oz + 4 * v.ijk[i * 3 + 2] + 2;
  }
  const out = lines.filter(l => l.n);
  out.push({ id: BLOCK.START, rot: 0, points: [{ x: 0, y: 0, z: 0 }] });   // faces -Z, towards the model
  return out;
}

async function generateModel() {
  if (!modelState.mesh) { showNoCode('Choose a 3D model to start'); return; }
  if (modelState.pending || modelState.workerBusy || !modelState.vox || modelState.voxKey !== modelKey(modelState.layout)) {
    showNoCode($('modelBadge').textContent || 'Building the blocks…');
    return;
  }
  const lines = buildModelLines();
  if (!lines.length) { showNoCode('Nothing to build'); return; }
  const env = ENVIRONMENTS.indexOf(modelState.colours.env);
  emitCode(await encodeTrack(lines, text('modelTrackName', '3D Model'), text('modelAuthor', 'Builder'), env, MODEL_SUN), lines);
}
CODE_MAKERS.model = generateModel;

// ── Loading a file ─────────────────────────────────
async function loadModelFiles(files) {
  try {
    setModelBusy('Reading the file…');
    const mesh = await readModelFiles(files);
    prepareModelTextures(mesh);
    stopModelWorker();
    modelState.mesh = mesh;
    modelState.vox = null; modelState.voxKey = '';
    // 3D printing files (STL, 3MF, PLY) usually have Z up; OBJ files Y up; glTF always Y up
    $('modelUp').value = mesh.up || (/\.obj$/i.test(mesh.name) ? 'y' : 'z');
    $('modelUp')._syncSeg?.();
    for (const id of ['modelSpin', 'modelPitch', 'modelRoll']) { $(id).value = 0; $(id).dispatchEvent(new Event('input')); }
    $('modelColours').value = mesh.cols ? 'file' : 'one';
    $('modelColours')._syncSeg?.();
    showModelView();
    modelView.setMesh(mesh);
    modelView.resetCamera = true;
    $('modelFileError').hidden = true;
    const nTex = mesh.textures ? mesh.textures.filter(Boolean).length : 0;
    log(`Loaded ${mesh.name}: ${(mesh.tris.length / 9).toLocaleString()} triangles${nTex ? `, with ${nTex} texture${nTex > 1 ? 's' : ''}` : mesh.cols ? ', with colours' : ''}`, 'ok');
    rebuildModel();
  } catch (e) {
    // a file that can't be read is the file's problem, not the page's: say so, keep the last model
    setModelBusy('');
    const name = modelFilesLabel(files);
    let msg = e instanceof RangeError || e instanceof TypeError || !e.message
      ? `Could not read ${name}: the file seems damaged, or it is not a 3D model.` : e.message;
    if (!msg.includes(name)) msg = `${name}: ${msg}`;
    log(msg, 'err');
    dbg('Model file: ' + (e.stack || e.message), 'err');
    toast(msg);
    // (stays in the panel: the status line goes back to the code of the last model)
    $('modelFileError').textContent = msg + (modelState.mesh ? ` Still using ${modelState.mesh.name}.` : '');
    $('modelFileError').hidden = false;
    if (modelState.mesh) { scheduleCode('model', 0); updateModelHints(); }
  }
}

/** Files of dropped folders (and files), each with .relPath = its path inside what was dropped. */
async function readDroppedEntries(entries, out = [], depth = 0) {
  for (const en of entries) {
    if (out.length >= 5000) break;
    if (en.isFile) {
      const f = await new Promise((res, rej) => en.file(res, rej));
      f.relPath = en.fullPath.replace(/^\/+/, '');
      out.push(f);
    } else if (en.isDirectory && depth < 12) {
      const reader = en.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        await readDroppedEntries(batch, out, depth + 1);
      }
    }
  }
  return out;
}

function showModelView() {
  const on = state.mode === 'model';
  $('modelWrap').hidden = !(on && modelState.mesh);
  $('modelEmpty').hidden = !(on && !modelState.mesh);
  if (on && modelState.mesh) modelView.draw();
}

function renderModelColourPick() {
  const box = $('modelColourSwatches');
  box.replaceChildren(...modelPalette($('modelEnv').value).map(p => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch-pick' + (p.color === modelState.blockColour ? ' on' : '');
    b.style.background = cssRgb(p.rgb);
    b.title = `Block colour ${p.color}`;
    b.setAttribute('aria-label', `Block colour ${p.color}`);
    b.setAttribute('aria-pressed', p.color === modelState.blockColour);
    b.addEventListener('click', () => { modelState.blockColour = p.color; renderModelColourPick(); finishModel(); });
    return b;
  }));
}

function initModel() {
  const drop = $('modelDrop');
  const chosen = files => {
    drop.classList.toggle('has-file', !!files.length);
    $('modelName').innerHTML = files.length ? '<b></b>' : '<b>Drop a 3D model</b> or click to choose';
    if (files.length) { $('modelName').firstChild.textContent = modelFilesLabel(files); loadModelFiles(files); }
  };
  $('modelUpload').addEventListener('change', () => chosen($('modelUpload').files));
  drop.addEventListener('dragover', () => drop.classList.add('over'));
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'));
  // a dropped folder (a model with its textures): read it here (the file input would only see the files)
  drop.addEventListener('drop', e => {
    const entries = [...(e.dataTransfer?.items || [])].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.some(en => en.isDirectory)) return;
    e.preventDefault();
    readDroppedEntries(entries).then(chosen, err => toast('Could not read the folder: ' + err.message));
  });
  // size: slider and number box in step; rebuild shortly after the last change
  const later = (wait = 150) => {
    clearTimeout(modelState.voxTimer);
    if (!modelState.mesh) return;
    modelState.pending = true;   // the code is out of date from now on, not only once the rebuild starts
    setModelBusy('Building the blocks…');
    modelState.voxTimer = setTimeout(rebuildModel, wait);
  };
  // (while typing: rebuilt once the typing stops; Enter / leaving the box: shortly)
  $('modelSizeValue').addEventListener('input', () => { if (modelState.mesh) { modelState.layout = modelLayout(); updateModelHints(); } later(600); });
  $('modelSizeValue').addEventListener('change', () => { $('modelSizeValue').value = int('modelSizeValue', 30, 1); later(); });
  // turning: the preview follows at once (the model itself), the blocks shortly after
  for (const id of ['modelSpin', 'modelPitch', 'modelRoll']) {
    $(id).addEventListener('input', () => { if (modelState.mesh) { modelState.layout = modelLayout(); modelView.setMeshTransform(modelState.layout); modelView.showMeshWhileBusy(); } later(); });
  }
  $('modelUp').addEventListener('change', later);
  $('modelShapes').addEventListener('change', () => later(0));
  $('modelTurnReset').addEventListener('click', () => {
    for (const id of ['modelSpin', 'modelPitch', 'modelRoll']) { $(id).value = 0; $(id).dispatchEvent(new Event('input')); }
  });
  for (const [id, by] of [['modelSpinL', -90], ['modelSpinR', 90], ['modelTipF', 90], ['modelTipS', 90]]) {
    $(id).addEventListener('click', () => {
      const target = id.startsWith('modelSpin') ? 'modelSpin' : id === 'modelTipF' ? 'modelPitch' : 'modelRoll';
      let a = +$(target).value + by;
      a = ((a + 180) % 360 + 360) % 360 - 180;
      $(target).value = a; $(target).dispatchEvent(new Event('input'));
    });
  }
  $('modelColours').addEventListener('change', () => { updateModelHints(); finishModel(); });
  $('modelEnv').addEventListener('change', () => { renderModelColourPick(); finishModel(); });
  $('modelShow').addEventListener('change', () => modelView.show($('modelShow').value));
  for (const id of ['modelTrackName', 'modelAuthor'])
    for (const ev of ['input', 'change']) $(id).addEventListener(ev, () => scheduleCode('model', 400));
  renderModelColourPick();
  updateModelHints();
  modelView.init($('modelCanvas'), {
    // Shift + drag turns the model itself (spin left / right, tip forward / back)
    onTurn: (dx, dy) => {
      const turn = (id, d) => { let a = Math.round(+$(id).value + d); a = ((a + 180) % 360 + 360) % 360 - 180; $(id).value = a; $(id).dispatchEvent(new Event('input')); };
      if (dx) turn('modelSpin', dx);
      if (dy) turn('modelPitch', dy);
    },
  });
}
