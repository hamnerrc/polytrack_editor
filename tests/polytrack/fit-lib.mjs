// Shared by the 3D-model fitter checks (fit-unit.mjs, topo.mjs): the editor's voxeliser and fitter loaded
// without a browser, the parts' hitboxes, test meshes, and an independent check of a fit's shape: are the
// placed parts' hitboxes the same solid as the model - same pieces, same tunnels, no holes into it?
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, '../..');
// Loaded as plain functions, not in a vm context: there every Math call goes through the context's
// global proxy and runs ~100 × slower, which would make the timings meaningless.
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const voxelSrc = read('js/model.js').match(/function makeModelVoxelLib\(\) \{[\s\S]*?\n\}\n/)[0];
const hasShapes = fs.existsSync(path.join(ROOT, 'js/part-shapes.js'));
const G = new Function(`${read('js/part-catalog.js')}\n${voxelSrc}\n${read('js/model-fit.js')}\n${hasShapes ? read('js/part-shapes.js') : ''}
  return { V: makeModelVoxelLib(), F: makeModelFitLib(makeModelVoxelLib().triBox), CATALOG: PART_CATALOG,
    QUATS: typeof PART_QUATS !== 'undefined' ? PART_QUATS : null,
    shapesFile: typeof PART_SHAPES !== 'undefined' ? { list: PART_SHAPES, step: PART_SHAPE_STEP } : null };`)();
export const { V, F, CATALOG } = G;
export const tilesOf = new Map(CATALOG.map(c => [c.id, c.t]));
export const nameOf = new Map(CATALOG.map(c => [c.id, c.name]));

const S = Math.SQRT1_2;
export const QUATS = G.QUATS || [
  [[0, 0, 0, 1], [0, S, 0, S], [0, 1, 0, 0], [0, S, 0, -S]], [[0, 0, 1, 0], [S, 0, S, 0], [1, 0, 0, 0], [S, 0, -S, 0]],
  [[0, 0, -S, S], [.5, .5, -.5, .5], [S, S, 0, 0], [.5, .5, .5, -.5]], [[0, 0, S, S], [.5, -.5, .5, .5], [S, -S, 0, 0], [.5, -.5, -.5, -.5]],
  [[S, 0, 0, S], [.5, .5, .5, .5], [0, S, S, 0], [-.5, .5, .5, -.5]], [[-S, 0, 0, S], [-.5, -.5, .5, .5], [0, -S, S, 0], [.5, -.5, .5, -.5]]];

export let SHAPES;
export const shapesFromFile = !!G.shapesFile;
if (G.shapesFile) {
  SHAPES = G.shapesFile.list.map(p => { const b = Buffer.from(p.tris, 'base64'), q = new Int16Array(b.buffer, b.byteOffset, b.length / 2); return { ...p, tris: Float32Array.from(q, x => x / G.shapesFile.step) }; });
} else {
  const cache = fs.readdirSync(path.join(HERE, 'out/sim-cache')).find(f => f.endsWith('.json'));
  const init = JSON.parse(fs.readFileSync(path.join(HERE, 'out/sim-cache', cache))).init;
  const groupOf = new Map(CATALOG.map(c => [c.id, c.group]));
  SHAPES = init.trackParts.filter(p => ['Blocks', 'Planes', 'Pillar', 'WallTrack'].includes(groupOf.get(p.id)) && !p.detector && !p.startOffset).map(p => {
    const b = Buffer.from(p.vertices.$f32, 'base64');
    return { id: p.id, name: nameOf.get(p.id), group: groupOf.get(p.id), tris: new Float32Array(b.buffer, b.byteOffset, b.length / 4) };
  });
}
for (const s of SHAPES) s.tiles = tilesOf.get(s.id);

const ORIENTS = {};
export const orients = (Q, filter = () => true) => {
  const key = Q + ':' + filter;
  return ORIENTS[key] ??= F.prepareShapes(SHAPES.filter(filter), QUATS, Q);
};
export const BLOCKS_ONLY = s => s.id === 29;

/** Fit a mesh given in game units (x, z across, y up; resting on y = 0). Returns the result with stats. */
export function fitMesh(tris, { Q, only, mode } = {}) {
  const T = Float32Array.from(tris);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < T.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], T[i + a]); hi[a] = Math.max(hi[a], T[i + a]); }
  const s = 0.25;   // file unit = game unit
  const cells = [(hi[0] - lo[0]) * s, (hi[1] - lo[1]), (hi[2] - lo[2]) * s];
  const [nx, ny, nz] = cells.map(c => Math.max(1, Math.ceil(c - 1e-6)));
  const off = [(nx - cells[0]) / 2 - lo[0] * s, -lo[1], (nz - cells[2]) / 2 - lo[2] * s];
  const R = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  Q ??= F.chooseQ(4 * nx + 2, ny + 1, 4 * nz + 2);
  const shell = V.voxelize({ tris: T, cols: null, has: null, R, s: 4 * s, ky: 1, off: [off[0] * 4, off[1], off[2] * 4], nx: 4 * nx, ny, nz: 4 * nz });
  const or = orients(Q, only || (mode === 'blocks' ? BLOCKS_ONLY : undefined));
  const t = Date.now();
  const job = { tris: T, R, s, off, nx, ny, nz, Q };
  const r = F.fit(job, or, shell);
  r.ms = Date.now() - t;
  r.job = job;
  r.byId = {};
  for (let i = 0; i < r.n; i++) { const id = or[r.parts[i * 4]].id; r.byId[id] = (r.byId[id] || 0) + 1; }
  r.cover = r.covered / r.wanted;
  r.or = or;
  r.spill = r.outside / r.wanted;
  r.desc = `${r.n} parts (${Object.entries(r.byId).map(([id, n]) => `${n} ${nameOf.get(+id)}`).join(', ')}), ${(r.cover * 100).toFixed(1)} % covered, ${(r.spill * 100).toFixed(1)} % spilled out, Q ${r.Q}, ${r.ms} ms`;
  return r;
}

/** The tiles of every placed part stay at or above the ground (the game refuses others). */
export function aboveGround(r) {
  for (let i = 0; i < r.n; i++) {
    const o = r.or[r.parts[i * 4]], tiles = tilesOf.get(o.id);
    for (let t = 0; t < tiles.length; t += 3) if (r.parts[i * 4 + 2] + F.rotTile(tiles[t], tiles[t + 1], tiles[t + 2], o.rot, o.axis)[1] < 0) return false;
  }
  return true;
}

// ── test meshes (game units; y up, resting on y = 0 where it matters) ──
export const quad = (a, b, c, d) => [...a, ...b, ...c, ...a, ...c, ...d];
export function box(x0, y0, z0, x1, y1, z1) {
  const P = (x, y, z) => [x ? x1 : x0, y ? y1 : y0, z ? z1 : z0];
  return [
    ...quad(P(0, 0, 0), P(0, 0, 1), P(0, 1, 1), P(0, 1, 0)), ...quad(P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)),
    ...quad(P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)), ...quad(P(0, 1, 0), P(0, 1, 1), P(1, 1, 1), P(1, 1, 0)),
    ...quad(P(0, 0, 0), P(0, 1, 0), P(1, 1, 0), P(1, 0, 0)), ...quad(P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)),
  ];
}
/** A closed parametric surface: f(u, v) for u, v in 0..1 (u wraps, v from pole to pole or wraps too). */
export function surface(f, nu, nv) {
  const t = [];
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) t.push(...quad(f(i / nu, j / nv), f((i + 1) / nu, j / nv), f((i + 1) / nu, (j + 1) / nv), f(i / nu, (j + 1) / nv)));
  return t;
}
export const sphere = (r, c = [r, r, r], n = 48) => surface((u, v) => {
  const th = Math.PI * v, ph = 2 * Math.PI * u;
  return [c[0] + r * Math.sin(th) * Math.cos(ph), c[1] + r * Math.cos(th), c[2] + r * Math.sin(th) * Math.sin(ph)];
}, n, n / 2);
export const torus = (R, r, c = [R + r, r, R + r], n = 64) => surface((u, v) => {
  const a = 2 * Math.PI * u, b = 2 * Math.PI * v, w = R + r * Math.cos(b);
  return [c[0] + w * Math.cos(a), c[1] + r * Math.sin(b), c[2] + w * Math.sin(a)];
}, n, n / 2);
/** Turn triangles about a point: yaw (about y), pitch (about x), in degrees. */
export function turn(tris, yaw, pitch, c) {
  const y = yaw * Math.PI / 180, p = pitch * Math.PI / 180, out = [];
  for (let i = 0; i < tris.length; i += 3) {
    let x = tris[i] - c[0], yy = tris[i + 1] - c[1], z = tris[i + 2] - c[2];
    [yy, z] = [yy * Math.cos(p) - z * Math.sin(p), yy * Math.sin(p) + z * Math.cos(p)];
    [x, z] = [x * Math.cos(y) + z * Math.sin(y), -x * Math.sin(y) + z * Math.cos(y)];
    out.push(x + c[0], yy + c[1], z + c[2]);
  }
  return out;
}
/** Lift triangles so the lowest point rests on y = 0. */
export function ground(tris) {
  let m = Infinity;
  for (let i = 1; i < tris.length; i += 3) m = Math.min(m, tris[i]);
  return tris.map((v, i) => i % 3 === 1 ? v - m : v);
}
export function cylinder(r, h, n = 48) {
  const t = [];
  for (let i = 0; i < n; i++) {
    const a0 = 2 * Math.PI * i / n, a1 = 2 * Math.PI * (i + 1) / n;
    const p = (a, y) => [r * Math.cos(a), y, r * Math.sin(a)];
    t.push(...quad(p(a0, 0), p(a1, 0), p(a1, h), p(a0, h)));
    t.push(0, 0, 0, ...p(a1, 0), ...p(a0, 0), 0, h, 0, ...p(a0, h), ...p(a1, h));
  }
  return t;
}
/** A cup: open at the top, walls `w` thick. */
export function cup(r, h, w, n = 48) {
  const t = [], ri = r - w;
  for (let i = 0; i < n; i++) {
    const a0 = 2 * Math.PI * i / n, a1 = 2 * Math.PI * (i + 1) / n;
    const p = (rr, a, y) => [rr * Math.cos(a), y, rr * Math.sin(a)];
    t.push(...quad(p(r, a0, 0), p(r, a1, 0), p(r, a1, h), p(r, a0, h)));        // outside
    t.push(...quad(p(ri, a0, w), p(ri, a0, h), p(ri, a1, h), p(ri, a1, w)));      // inside
    t.push(...quad(p(ri, a0, h), p(r, a0, h), p(r, a1, h), p(ri, a1, h)));        // rim
    t.push(0, 0, 0, ...p(r, a1, 0), ...p(r, a0, 0), 0, w, 0, ...p(ri, a0, w), ...p(ri, a1, w));
  }
  return t;
}
export function cone(r, h, n = 48) {
  const t = [];
  for (let i = 0; i < n; i++) {
    const a0 = 2 * Math.PI * i / n, a1 = 2 * Math.PI * (i + 1) / n, p = a => [r * Math.cos(a), 0, r * Math.sin(a)];
    t.push(0, h, 0, ...p(a1), ...p(a0), 0, 0, 0, ...p(a0), ...p(a1));
  }
  return t;
}
/** A square frame (a box with a square hole through it, upright). */
export function frame(o, i, d) {
  return [...box(0, 0, 0, o, (o - i) / 2, d), ...box(0, o - (o - i) / 2, 0, o, o, d),
    ...box(0, (o - i) / 2, 0, (o - i) / 2, o - (o - i) / 2, d), ...box(o - (o - i) / 2, (o - i) / 2, 0, o, o - (o - i) / 2, d)];
}
/** A lumpy blob (a sphere pushed in and out), like a scanned rock or a sculpture. */
export const blob = (r, n = 64) => surface((u, v) => {
  const th = Math.PI * v, ph = 2 * Math.PI * u;
  const k = 1 + 0.18 * Math.sin(3 * ph) * Math.sin(2 * th) + 0.12 * Math.cos(5 * th + ph) + 0.08 * Math.sin(7 * ph + 2 * th);
  return [r * 1.4 + r * k * Math.sin(th) * Math.cos(ph), r * 1.3 + r * 1.2 * k * Math.cos(th), r * 1.4 + r * 0.8 * k * Math.sin(th) * Math.sin(ph)];
}, n, n / 2);

/** The test models for the shape checks: name → triangles (game units, on the ground). */
export function testModels(scale = 1) {
  const k = scale;
  return {
    'box turned 30° and tipped 20°': ground(turn(box(0, 0, 0, 24 * k, 12 * k, 16 * k), 30, 20, [12 * k, 6 * k, 8 * k])),
    'sphere r 20': sphere(20 * k),
    'torus lying flat': torus(18 * k, 6 * k),
    'torus standing up': ground(turn(torus(18 * k, 6 * k), 20, 90, [24 * k, 6 * k, 24 * k])),
    'cylinder tipped 30°': ground(turn(cylinder(7 * k, 40 * k), 15, 30, [0, 20 * k, 0])),
    'cone': cone(16 * k, 30 * k),
    'cup (open top, 1.5-unit walls)': cup(14 * k, 20 * k, 1.5 * k),
    'frame turned 25°': ground(turn(frame(30 * k, 14 * k, 6 * k), 25, 0, [15 * k, 15 * k, 3 * k])),
    'two linked rings': ground([...torus(14 * k, 3 * k, [20 * k, 20 * k, 20 * k]), ...turn(torus(14 * k, 3 * k, [34 * k, 20 * k, 20 * k]), 0, 90, [34 * k, 20 * k, 20 * k])]),
    'lumpy blob': blob(18 * k),
    // thin parts (thinner than the fitter's cells) growing out of a body: they must stay on
    'box with a thin fin (thin)': [...box(0, 0, 0, 16 * k, 8 * k, 16 * k), ...box(16 * k, 2 * k, 7 * k, 30 * k, 6 * k, 7 * k + 0.4)],
    'box with an antenna (thin)': [...box(0, 0, 0, 12 * k, 6 * k, 12 * k), ...box(5.75 * k, 6 * k, 5.75 * k, 5.75 * k + 0.5, 20 * k, 5.75 * k + 0.5)],
  };
}

// ── shape check ──
/**
 * Solid of a model at Qc cells per unit, on the fitter's grid (P free units round the sides and above):
 * the cells it fills at least half (measured as the parts are: rays through the closed mesh).
 */
export function modelSolid(job, Qc, P = 4) {
  const { tris, R, s, off, nx, ny, nz } = job;
  const FX = (4 * nx + 2 * P) * Qc, FY = (ny + P) * Qc, FZ = (4 * nz + 2 * P) * Qc;
  const g = new Uint8Array(FX * FY * FZ), at = (i, j, k) => (j * FZ + k) * FX + i;
  const v = new Float64Array(tris.length);
  for (let t = 0; t < tris.length; t += 3) {
    const x = tris[t], y = tris[t + 1], z = tris[t + 2];
    v[t] = ((R[0] * x + R[1] * y + R[2] * z) * s + off[0]) * 4 + P;
    v[t + 1] = (R[3] * x + R[4] * y + R[5] * z) * s * 4 + off[1];
    v[t + 2] = ((R[6] * x + R[7] * y + R[8] * z) * s + off[2]) * 4 + P;
  }
  const r = F.rasterize(v, Qc);
  for (let q = 0; q < r.f.length; q++) {
    const i = r.d[q * 3], j = r.d[q * 3 + 1], k = r.d[q * 3 + 2];
    if (r.f[q] >= 4 && i >= 0 && j >= 0 && k >= 0 && i < FX && j < FY && k < FZ) g[at(i, j, k)] = 1;
  }
  return { g, FX, FY, FZ, Qc, P };
}

const ORIENT_CELLS = new Map();
/** The cells (at Qc per unit) a part fills at a given turn, how full (eighths): rasterised once per turn. */
function orientCells(id, rot, axis, Qc) {
  const key = `${id}:${rot}:${axis}:${Qc}`;
  let r = ORIENT_CELLS.get(key);
  if (!r) {
    const sh = SHAPES.find(s => s.id === id), M = F.quatMat(QUATS[axis][rot]), v = new Float64Array(sh.tris.length);
    for (let i = 0; i < v.length; i += 3) for (let a = 0; a < 3; a++) v[i + a] = (M[a * 3] * sh.tris[i] + M[a * 3 + 1] * sh.tris[i + 1] + M[a * 3 + 2] * sh.tris[i + 2]) / 5;
    r = F.rasterize(v, Qc);
    ORIENT_CELLS.set(key, r);
  }
  return r;
}

/** Solid of the placed parts' hitboxes at Qc per unit (a cell counts once parts fill half of it). */
export function partsSolid(r, Qc, dims) {
  const { FX, FY, FZ, P } = dims, acc = new Uint8Array(FX * FY * FZ), at = (i, j, k) => (j * FZ + k) * FX + i;
  for (let p = 0; p < r.n; p++) {
    const o = r.or[r.parts[p * 4]], c = orientCells(o.id, o.rot, o.axis, Qc);
    const px = (r.parts[p * 4 + 1] + P) * Qc, py = r.parts[p * 4 + 2] * Qc, pz = (r.parts[p * 4 + 3] + P) * Qc;
    for (let q = 0; q < c.f.length; q++) {
      const i = px + c.d[q * 3], j = py + c.d[q * 3 + 1], k = pz + c.d[q * 3 + 2];
      if (i < 0 || j < 0 || k < 0 || i >= FX || j >= FY || k >= FZ) continue;
      const g = at(i, j, k);
      acc[g] = Math.min(255, acc[g] + c.f[q]);
    }
  }
  const g = new Uint8Array(acc.length);
  for (let i = 0; i < g.length; i++) g[i] = acc[i] >= 4 ? 1 : 0;
  return { g, FX, FY, FZ, Qc, P };
}

/** Everything not reachable from outside through empty cells (6 neighbours; the ground is solid). */
function filled({ g, FX, FY, FZ }) {
  const out = new Uint8Array(g.length), SY = FX * FZ, q = new Int32Array(g.length);
  let qn = 0, qh = 0;
  const at = (i, j, k) => (j * FZ + k) * FX + i;
  for (let j = 0; j < FY; j++) for (let k = 0; k < FZ; k++) for (let i = 0; i < FX; i++) {
    if (i > 0 && i < FX - 1 && k > 0 && k < FZ - 1 && j < FY - 1) continue;
    const c = at(i, j, k);
    if (!g[c] && !out[c]) { out[c] = 1; q[qn++] = c; }
  }
  while (qh < qn) {
    const c = q[qh++], i = c % FX, k = Math.floor(c / FX) % FZ, j = Math.floor(c / SY);
    const nb = [i > 0 ? c - 1 : -1, i < FX - 1 ? c + 1 : -1, k > 0 ? c - FX : -1, k < FZ - 1 ? c + FX : -1, j > 0 ? c - SY : -1, j < FY - 1 ? c + SY : -1];
    for (const n of nb) if (n >= 0 && !g[n] && !out[n]) { out[n] = 1; q[qn++] = n; }
  }
  const f = new Uint8Array(g.length);
  for (let i = 0; i < f.length; i++) f[i] = out[i] ? 0 : 1;
  return f;
}

/** Pieces (26 neighbours), tunnels (from the Euler number of the cubes' union) and volume of a filled solid. */
function topology(f, FX, FY, FZ) {
  const SY = FX * FZ, at = (i, j, k) => (j * FZ + k) * FX + i;
  const has = (i, j, k) => i >= 0 && j >= 0 && k >= 0 && i < FX && j < FY && k < FZ && f[at(i, j, k)] === 1;
  // pieces
  const seen = new Uint8Array(f.length), q = new Int32Array(f.length);
  let pieces = 0, vol = 0;
  const big = [];
  for (let c0 = 0; c0 < f.length; c0++) {
    if (!f[c0] || seen[c0]) continue;
    pieces++;
    let qn = 0, qh = 0, n = 0;
    seen[c0] = 1; q[qn++] = c0;
    while (qh < qn) {
      const c = q[qh++], i = c % FX, k = Math.floor(c / FX) % FZ, j = Math.floor(c / SY);
      n++;
      for (let dj = -1; dj <= 1; dj++) for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
        if (!(di || dj || dk) || !has(i + di, j + dj, k + dk)) continue;
        const m = at(i + di, j + dj, k + dk);
        if (!seen[m]) { seen[m] = 1; q[qn++] = m; }
      }
    }
    big.push(n);
    vol += n;
  }
  // Euler number of the union of closed cubes: vertices - edges + faces - cubes (each counted once if
  // any cube around it is solid)
  let V_ = 0, E = 0, Fc = 0;
  for (let j = 0; j <= FY; j++) for (let k = 0; k <= FZ; k++) for (let i = 0; i <= FX; i++) {
    const s = (a, b, c) => has(a, b, c) ? 1 : 0;
    // vertex (i, j, k): the 8 cubes around it
    if (s(i, j, k) | s(i - 1, j, k) | s(i, j - 1, k) | s(i - 1, j - 1, k) | s(i, j, k - 1) | s(i - 1, j, k - 1) | s(i, j - 1, k - 1) | s(i - 1, j - 1, k - 1)) V_++;
    // edges from the vertex along +x, +y, +z: the 4 cubes around each
    if (i < FX && (s(i, j, k) | s(i, j - 1, k) | s(i, j, k - 1) | s(i, j - 1, k - 1))) E++;
    if (j < FY && (s(i, j, k) | s(i - 1, j, k) | s(i, j, k - 1) | s(i - 1, j, k - 1))) E++;
    if (k < FZ && (s(i, j, k) | s(i - 1, j, k) | s(i, j - 1, k) | s(i - 1, j - 1, k))) E++;
    // faces with the vertex as their lowest corner, normal x, y, z: the 2 cubes each side
    if (j < FY && k < FZ && (s(i, j, k) | s(i - 1, j, k))) Fc++;
    if (i < FX && k < FZ && (s(i, j, k) | s(i, j - 1, k))) Fc++;
    if (i < FX && j < FY && (s(i, j, k) | s(i, j, k - 1))) Fc++;
  }
  const chi = V_ - E + Fc - vol;
  // filled: no cavities, so χ = pieces - tunnels
  return { pieces, tunnels: pieces - chi, vol, sizes: big.sort((a, b) => b - a) };
}

/**
 * Compare a fit with its model (at Qc cells per unit, the fit's own Q by default): pieces and tunnels of
 * both solids, the share of the model's solid the parts miss and add, and holes: model cells deeper
 * than one unit inside that the parts leave open to the outside (a hole into the model).
 */
export function shapeCheck(r, Qc = r.Q) {
  const m = modelSolid(r.job, Qc), p = partsSolid(r, Qc, m);
  const fm = filled(m), fp = filled(p);
  const { FX, FY, FZ } = m, SY = FX * FZ;
  const tm = topology(fm, FX, FY, FZ), tp = topology(fp, FX, FY, FZ);
  // deep inside: more than one unit (Qc cells) from any cell outside the model (6-steps, breadth first)
  const dist = new Uint16Array(fm.length).fill(65535), q = new Int32Array(fm.length);
  let qn = 0, qh = 0;
  for (let c = 0; c < fm.length; c++) if (!fm[c]) { dist[c] = 0; q[qn++] = c; }
  while (qh < qn) {
    const c = q[qh++], d = dist[c];
    if (d > Qc) break;
    const i = c % FX, k = Math.floor(c / FX) % FZ, j = Math.floor(c / SY);
    // (the ground is not outside: no step below it)
    for (const n of [i > 0 ? c - 1 : -1, i < FX - 1 ? c + 1 : -1, k > 0 ? c - FX : -1, k < FZ - 1 ? c + FX : -1, j > 0 ? c - SY : -1, j < FY - 1 ? c + SY : -1])
      if (n >= 0 && dist[n] > d + 1) { dist[n] = d + 1; q[qn++] = n; }
  }
  let deep = 0, open = 0, missing = 0, extra = 0;
  for (let c = 0; c < fm.length; c++) {
    if (fm[c] && !fp[c]) missing++;
    if (!fm[c] && fp[c]) extra++;
    if (fm[c] && dist[c] > Qc) { deep++; if (!fp[c]) open++; }
  }
  return {
    model: tm, parts: tp, missing: missing / tm.vol, extra: extra / tm.vol, deep, open, holeShare: deep ? open / deep : 0,
    same: tm.pieces === tp.pieces && tm.tunnels === tp.tunnels && (!deep || open / deep < 0.01),
    desc: `model ${tm.pieces} piece(s) ${tm.tunnels} tunnel(s), parts ${tp.pieces} piece(s) ${tp.tunnels} tunnel(s); missing ${(100 * missing / tm.vol).toFixed(1)} %, extra ${(100 * extra / tm.vol).toFixed(1)} %, inside open to the outside ${deep ? (100 * open / deep).toFixed(1) : 0} %`,
  };
}

/** The classic "Blocks only" layout (flat Blocks on the 4 × 1 × 4 voxel grid) as a fit result, to compare. */
export function voxelBlocks(tris) {
  const r = fitMesh(tris, { mode: 'blocks' });   // (for the job and orientations)
  const { R, s, off, nx, ny, nz, tris: T } = r.job;
  const vox = V.voxelize({ tris: T, cols: null, has: null, R, s, ky: 4, off, nx, ny, nz });
  const oi = r.or.findIndex(o => o.id === 29 && o.rot === 0 && o.axis === 0);
  const parts = new Int32Array(vox.n * 4);
  for (let i = 0; i < vox.n; i++) parts.set([oi, 4 * vox.ijk[i * 3] + 2, vox.ijk[i * 3 + 1], 4 * vox.ijk[i * 3 + 2] + 2], i * 4);
  return { ...r, n: vox.n, parts, desc: `${vox.n} flat Blocks on the voxel grid` };
}

/** Where the parts' solid has tunnels the model hasn't: each piece of what the parts add, if taking it away changes the Euler number. */
export function extraTunnels(r, Qc = r.Q) {
  const m = modelSolid(r.job, Qc), p = partsSolid(r, Qc, m);
  const fm = filled(m), fp = filled(p), { FX, FY, FZ } = m, SY = FX * FZ, at = (i, j, k) => (j * FZ + k) * FX + i;
  const has = (f, i, j, k) => i >= 0 && j >= 0 && k >= 0 && i < FX && j < FY && k < FZ && f[at(i, j, k)] === 1;
  // local Euler number of f over the box [a, b) (vertices, edges, faces, cubes with their low corner inside)
  const chiBox = (f, a, b) => {
    let x = 0;
    for (let j = a[1]; j <= b[1]; j++) for (let k = a[2]; k <= b[2]; k++) for (let i = a[0]; i <= b[0]; i++) {
      const s = (u, v, w) => has(f, u, v, w) ? 1 : 0;
      if (s(i, j, k) | s(i - 1, j, k) | s(i, j - 1, k) | s(i - 1, j - 1, k) | s(i, j, k - 1) | s(i - 1, j, k - 1) | s(i, j - 1, k - 1) | s(i - 1, j - 1, k - 1)) x++;
      if (s(i, j, k) | s(i, j - 1, k) | s(i, j, k - 1) | s(i, j - 1, k - 1)) x--;
      if (s(i, j, k) | s(i - 1, j, k) | s(i, j, k - 1) | s(i - 1, j, k - 1)) x--;
      if (s(i, j, k) | s(i - 1, j, k) | s(i, j - 1, k) | s(i - 1, j - 1, k)) x--;
      if (s(i, j, k) | s(i - 1, j, k)) x++;
      if (s(i, j, k) | s(i, j - 1, k)) x++;
      if (s(i, j, k) | s(i, j, k - 1)) x++;
      if (s(i, j, k)) x--;
    }
    return x;
  };
  const extra = new Uint8Array(fp.length);
  for (let c = 0; c < fp.length; c++) extra[c] = fp[c] && !fm[c] ? 1 : 0;
  const seen = new Uint8Array(fp.length), out = [];
  for (let c0 = 0; c0 < fp.length; c0++) {
    if (!extra[c0] || seen[c0]) continue;
    const list = [c0]; seen[c0] = 1;
    for (let q = 0; q < list.length; q++) {
      const c = list[q], i = c % FX, k = Math.floor(c / FX) % FZ, j = Math.floor(c / SY);
      for (let dj = -1; dj <= 1; dj++) for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
        if (!has(extra, i + di, j + dj, k + dk)) continue;
        const n = at(i + di, j + dj, k + dk);
        if (!seen[n]) { seen[n] = 1; list.push(n); }
      }
    }
    const a = [Infinity, Infinity, Infinity], b = [-Infinity, -Infinity, -Infinity];
    for (const c of list) { const x = [c % FX, Math.floor(c / SY), Math.floor(c / FX) % FZ]; for (let t = 0; t < 3; t++) { a[t] = Math.min(a[t], x[t] - 1); b[t] = Math.max(b[t], x[t] + 2); } }
    const before = chiBox(fp, a, b);
    for (const c of list) fp[c] = 0;
    const after = chiBox(fp, a, b);
    for (const c of list) fp[c] = 1;
    if (before !== after) out.push({ cells: list.length, from: a.map(x => (x + 1) / Qc - m.P), to: b.map(x => (x - 1) / Qc - m.P), dchi: before - after });
  }
  return out;
}
