// Unit checks for the 3D-model part fitter (js/model-fit.js), no browser: the game's part turns, the
// hitboxes' volumes, and fits of simple shapes (a box, a ramp, a thin plate, a pole, a sphere).
//   node fit-unit.mjs            (shapes from js/part-shapes.js, or else from the captured Init message)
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
const { V, F, CATALOG } = G;
const tilesOf = new Map(CATALOG.map(c => [c.id, c.t]));
const nameOf = new Map(CATALOG.map(c => [c.id, c.name]));

let fails = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails++; };

// ── shapes ──
const S = Math.SQRT1_2;
const QUATS = G.QUATS || [
  [[0, 0, 0, 1], [0, S, 0, S], [0, 1, 0, 0], [0, S, 0, -S]], [[0, 0, 1, 0], [S, 0, S, 0], [1, 0, 0, 0], [S, 0, -S, 0]],
  [[0, 0, -S, S], [.5, .5, -.5, .5], [S, S, 0, 0], [.5, .5, .5, -.5]], [[0, 0, S, S], [.5, -.5, .5, .5], [S, -S, 0, 0], [.5, -.5, -.5, -.5]],
  [[S, 0, 0, S], [.5, .5, .5, .5], [0, S, S, 0], [-.5, .5, .5, -.5]], [[-S, 0, 0, S], [-.5, -.5, .5, .5], [0, -S, S, 0], [.5, -.5, .5, -.5]]];
let SHAPES;
const shapesFile = G.shapesFile;
if (shapesFile) {
  SHAPES = shapesFile.list.map(p => { const b = Buffer.from(p.tris, 'base64'), q = new Int16Array(b.buffer, b.byteOffset, b.length / 2); return { ...p, tris: Float32Array.from(q, x => x / shapesFile.step) }; });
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
console.log(`${SHAPES.length} part shapes${shapesFile ? ' (js/part-shapes.js)' : ' (captured Init message)'}`);

// ── the part turns: the quaternion matrices move every footprint tile where the game's tile turn does ──
{
  let bad = 0, n = 0;
  for (const s of SHAPES) for (let axis = 0; axis < 6; axis++) for (let rot = 0; rot < 4; rot++) {
    const M = F.quatMat(QUATS[axis][rot]);
    for (let t = 0; t < s.tiles.length; t += 3) {
      const c = [s.tiles[t] + 0.5, s.tiles[t + 1] + 0.5, s.tiles[t + 2] + 0.5];
      const m = [0, 1, 2].map(a => M[a * 3] * c[0] + M[a * 3 + 1] * c[1] + M[a * 3 + 2] * c[2] - 0.5);
      const g = F.rotTile(s.tiles[t], s.tiles[t + 1], s.tiles[t + 2], rot, axis);
      n++;
      if (m.some((x, a) => Math.abs(x - g[a]) > 1e-9)) bad++;
    }
  }
  check(bad === 0, `part turns match the game's tile turns (${n.toLocaleString()} tiles × turns, ${bad} off)`);
}

// ── hitbox volumes (unit³; 1 unit = 5 m) ──
const vol = (id, Q = 4) => {
  const s = SHAPES.find(s => s.id === id);
  const v = Float64Array.from(s.tris, x => x / 5), r = F.rasterize(v, Q);
  let t = 0; for (const f of r.f) t += f; return t / 8 / Q ** 3;
};
for (const [id, want, tol] of [[29, 16, 0.01], [53, 8, 0.15], [54, 4, 0.15], [68, 16, 0.25], [70, 32 / 3, 0.25], [130, 1.57, 0.1]]) {
  const got = vol(id);
  check(Math.abs(got - want) <= tol, `${nameOf.get(id)} (${id}) fills ${got.toFixed(3)} unit³ (expected ${want})`);
}

// ── fits ──
const t0 = Date.now();
const ORIENTS = {};
const orients = (Q, filter = () => true) => {
  const key = Q + ':' + filter;
  return ORIENTS[key] ??= F.prepareShapes(SHAPES.filter(filter), QUATS, Q);
};
{
  const o = orients(4);
  check(o.length > 100 && Date.now() - t0 < 4000, `prepared ${o.length} distinct part orientations at Q 4 in ${Date.now() - t0} ms`);
  check(o.filter(x => x.id === 29).length === 3, `Block: 3 distinct orientations (flat, on its side two ways): ${o.filter(x => x.id === 29).length}`);
}

/** A mesh from boxes / triangles in game units; fit it. Returns the result plus per-id counts. */
function fitMesh(tris, { Q, only } = {}) {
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
  const or = orients(Q, only);
  const t = Date.now();
  const r = F.fit({ tris: T, R, s, off, nx, ny, nz, Q }, or, shell);
  r.ms = Date.now() - t;
  r.byId = {};
  for (let i = 0; i < r.n; i++) { const id = or[r.parts[i * 4]].id; r.byId[id] = (r.byId[id] || 0) + 1; }
  r.cover = r.covered / r.wanted;
  r.or = or;
  r.spill = r.outside / r.wanted;
  r.desc = `${r.n} parts (${Object.entries(r.byId).map(([id, n]) => `${n} ${nameOf.get(+id)}`).join(', ')}), ${(r.cover * 100).toFixed(1)} % covered, ${(r.spill * 100).toFixed(1)} % spilled out, Q ${r.Q}, ${r.candidates.toLocaleString()} of ${r.considered.toLocaleString()} candidates, ${r.ms} ms`;
  return r;
}
const quad = (a, b, c, d) => [...a, ...b, ...c, ...a, ...c, ...d];
function box(x0, y0, z0, x1, y1, z1) {
  const P = (x, y, z) => [x ? x1 : x0, y ? y1 : y0, z ? z1 : z0];
  return [
    ...quad(P(0, 0, 0), P(0, 0, 1), P(0, 1, 1), P(0, 1, 0)), ...quad(P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)),
    ...quad(P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)), ...quad(P(0, 1, 0), P(0, 1, 1), P(1, 1, 1), P(1, 1, 0)),
    ...quad(P(0, 0, 0), P(0, 1, 0), P(1, 1, 0), P(1, 0, 0)), ...quad(P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)),
  ];
}
/** The tiles of every placed part stay at or above the ground (the game refuses others). */
function aboveGround(r) {
  for (let i = 0; i < r.n; i++) {
    const o = r.or[r.parts[i * 4]], tiles = tilesOf.get(o.id);
    for (let t = 0; t < tiles.length; t += 3) if (r.parts[i * 4 + 2] + F.rotTile(tiles[t], tiles[t + 1], tiles[t + 2], o.rot, o.axis)[1] < 0) return false;
  }
  return true;
}

{
  const r = fitMesh(box(0, 0, 0, 8, 2, 8));
  console.log('     box 8 × 2 × 8:', r.desc);
  // (slopes and their counterparts may share the box: cells cut along a slope count as partly filled)
  check(r.cover > 0.97 && r.spill < 0.02 && r.n <= 8, 'a box on the grid: at most 8 parts, filled, nothing much outside');
  check(aboveGround(r), 'box: no part below the ground');
}
{
  // a ramp 8 long (z), rising 4, 8 wide: the slope is 1 in 2, like the 4 × 2 wedges
  const W = 8, L = 8, H = 4;
  const ramp = [...quad([0, 0, 0], [W, 0, 0], [W, 0, L], [0, 0, L]),           // bottom
    ...quad([0, 0, L], [W, 0, L], [W, H, L], [0, H, L]),                        // high end
    ...quad([0, 0, 0], [0, H, L], [W, H, L], [W, 0, 0]),                         // slope
    0, 0, 0, 0, 0, L, 0, H, L, W, 0, 0, W, H, L, W, 0, L];                      // sides
  const r = fitMesh(ramp);
  console.log('     ramp 1 in 2:', r.desc);
  const wedges = Object.entries(r.byId).filter(([id]) => [68, 71, 85, 86, 151, 152].includes(+id)).reduce((a, [, n]) => a + n, 0);
  check(wedges > 0 && r.cover > 0.85, 'a ramp: built with slope parts, well covered');
  check(aboveGround(r), 'ramp: no part below the ground');
  const blocks = fitMesh(ramp, { only: s => s.id === 29 });
  console.log('     ramp, Blocks only:', blocks.desc);
}
{
  // a 2 m slab: no colourable part is that thin and wide; beams (2 m thick) sit at fixed heights in their
  // unit, so they lie on or under the sheet rather than in its cells - counted as close, not as covered
  // (in the air: a speck on the ground keeps it from being moved down)
  const r = fitMesh([...box(0, 2, 0, 12, 2.4, 12), 6, 0, 6, 6, 0, 6, 6, 0, 6]);
  console.log('     2 m slab:', r.desc);
  check(r.n >= 9 && r.n <= 60 && r.spill < 0.3, 'a 2 m slab: built (beams), a sensible number of parts, little spilled');
}
{
  const r = fitMesh(box(0, 0, 0, 1, 6, 1));        // a 5 m post, 30 m tall
  console.log('     post:', r.desc);
  check(r.cover > 0.45 && r.spill < 0.5, 'a 5 m post: planks along it, little spilled');
}
{
  // a sphere, radius 10 units
  const tris = [], N = 24, Rr = 10;
  const P = (i, j) => { const th = Math.PI * i / N, ph = 2 * Math.PI * j / N; return [Rr + Rr * Math.sin(th) * Math.cos(ph), Rr + Rr * Math.cos(th), Rr + Rr * Math.sin(th) * Math.sin(ph)]; };
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) tris.push(...quad(P(i, j), P(i + 1, j), P(i + 1, j + 1), P(i, j + 1)));
  const r = fitMesh(tris);
  console.log('     sphere r 10:', r.desc);
  const b = fitMesh(tris, { only: s => s.id === 29 });
  console.log('     sphere, Blocks only:', b.desc);
  check(r.cover - r.spill > b.cover - b.spill, 'sphere: the best fit follows it better than Blocks alone (covered less spilled)');
  check(aboveGround(r), 'sphere: no part below the ground');
}

console.log(fails ? `\n${fails} check(s) failed` : '\nall fit checks passed');
process.exit(fails ? 1 : 0);
