// Test-driving bot: plans with the game's own physics (sim.mjs), then drives the real game the same way.
//
// 1. Road surface: every track part's collision mesh (the meshes the physics uses), placed like the game
//    places parts, sampled on a 1 m grid - only faces a car can drive on, several levels per spot for
//    bridges. Neighbouring samples connect when the step between them is small (so barriers, arches and
//    the ground are not road).
// 2. Pathfinding: for the next checkpoint (then the finish), Dijkstra over the road samples gives every
//    spot its distance to go; steps near the road's edge cost more, so the best line keeps some room.
// 3. Controller: follows the falling distance (pure pursuit, a look-ahead point along the best line),
//    servoes the car's real steering angle with the left / right keys, and keeps to a speed limit from
//    the curvature ahead and how hard the car can brake.
// 4. Planner: runs the controller in the simulation, with the input delays of a real game. Where the car
//    fails (leaves the road, gets stuck, turns back) it rewinds and slows down around that spot, until a
//    run finishes. The slow zones it learned are what the real game run uses.
import { createSim, revive } from './sim.mjs';

const H = 1;               // surface grid (m)
const UP = 0.5;            // faces with a normal at most 60 degrees from vertical are drivable
const STEP = 0.45;         // largest climb (m) per metre between neighbouring samples (barriers: ~0.7)
const MERGE = 0.35;        // samples closer than this vertically are one surface
const CLEAR = 4;           // edge clearance (m) the best line tries to keep
const BODY = [0.35, 1.8];  // geometry this high above the road (m) is in the car's way: posts, walls
const EDGE_COST = 3;       // how much more a step right at the edge costs
const CHORD_CLEAR = 1.5;   // m: the car's straight line to its aim point keeps this far from edges
const WRONG_WAY = 10;      // extra cost per metre driven against the designed route's direction (when one is given)
const WHEELBASE = 2.9;     // m: the car turns like this wheelbase without slipping (measured, 5-50 m/s)
// Full steering angle by speed (m/s): the game limits it, so turning is limited by speed, not grip
// (measured on a flat plane: 7 m radius up to 10 m/s, 20 m at 25 m/s, 57 m at 50 m/s).
const STEER_BY_SPEED = [[0, 0.41], [10, 0.41], [15, 0.32], [20, 0.2], [25, 0.14], [30, 0.11], [40, 0.07], [50, 0.05], [70, 0.026], [120, 0.009]];
export function steerMax(v) {
  const T = STEER_BY_SPEED;
  if (v >= T[T.length - 1][0]) return T[T.length - 1][1];
  let i = 0; while (T[i + 1][0] < v) i++;
  const [v0, a0] = T[i], [v1, a1] = T[i + 1];
  return a0 + (a1 - a0) * (v - v0) / (v1 - v0);
}
const GRAVITY = 13.5;      // m/s² in the game (measured from a jump: stronger than Earth's)
/** Smallest turning radius at speed v. */
export const minRadius = v => WHEELBASE / Math.tan(steerMax(v));
/**
 * Highest speed (m/s) that still turns a radius r (up to 120 m/s). Never below a crawl (4 m/s): a bend
 * tighter than the car's smallest circle (6.6 m) is still taken slowly - a limit of 0 would stop the car
 * for good (a kink in the grid path did, on a twisty random track).
 */
const CRAWL = 4;
export function speedForRadius(r) {
  let lo = CRAWL, hi = 120;
  if (minRadius(lo) > r) return CRAWL;
  if (minRadius(hi) <= r) return hi;
  for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (minRadius(m) <= r) lo = m; else hi = m; }
  return lo;
}

const key = (ix, iz) => (ix + 4194304) * 8388608 + (iz + 4194304);
const rotate = (q, [x, y, z]) => {
  // v + 2w(q×v) + 2 q×(q×v)
  const tx = 2 * (q.y * z - q.z * y), ty = 2 * (q.z * x - q.x * z), tz = 2 * (q.x * y - q.y * x);
  return [x + q.w * tx + (q.y * tz - q.z * ty), y + q.w * ty + (q.z * tx - q.x * tz), z + q.w * tz + (q.x * ty - q.y * tx)];
};
const conj = q => ({ x: -q.x, y: -q.y, z: -q.z, w: q.w });
/** The car's forward direction from its quaternion (the car's own +z). */
export const forward = q => [2 * (q.x * q.z + q.w * q.y), 2 * (q.y * q.z - q.w * q.x), 1 - 2 * (q.x * q.x + q.y * q.y)];

class Heap {
  constructor(n) { this.k = new Float64Array(n); this.v = new Int32Array(n); this.n = 0; }
  push(k, v) {
    if (this.n === this.k.length) { const k2 = new Float64Array(this.n * 2), v2 = new Int32Array(this.n * 2); k2.set(this.k); v2.set(this.v); this.k = k2; this.v = v2; }
    let i = this.n++;
    while (i > 0) { const p = (i - 1) >> 1; if (this.k[p] <= k) break; this.k[i] = this.k[p]; this.v[i] = this.v[p]; i = p; }
    this.k[i] = k; this.v[i] = v;
  }
  pop() {
    const top = this.v[0], k = this.k[--this.n], v = this.v[this.n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1; if (c >= this.n) break;
      if (c + 1 < this.n && this.k[c + 1] < this.k[c]) c++;
      if (this.k[c] >= k) break;
      this.k[i] = this.k[c]; this.v[i] = this.v[c]; i = c;
    }
    this.k[i] = k; this.v[i] = v;
    return top;
  }
  get topKey() { return this.k[0]; }
}

/**
 * The drivable surface of a track. sim: createSim() result; init / create: captured messages.
 * → { n, x, y, z (Float32Array per sample), adjStart, adj, adjLen, clear, cells, detectors, cpOrders, minY }
 */
export function buildSurface(sim, init, create) {
  const S = sim.S, P = S.partSize;
  init = revive(init); create = revive(create);
  const types = new Map(init.trackParts.map(p => [p.id, p]));
  const track = S.Track.fromSaveString(create.trackData);
  const cells = new Map();
  const add = (ix, iz, y) => {
    const k = key(ix, iz);
    let L = cells.get(k);
    if (!L) cells.set(k, L = []);
    for (let i = 0; i < L.length; i++) if (Math.abs(L[i] - y) < MERGE) { if (y > L[i]) L[i] = y; return; }
    L.push(y);
  };
  const detectors = [];
  const walls = [];   // faces that are not floors: obstacles where they stand in the car's way
  let parts = 0;
  track.forEachPart((gx, gy, gz, id, rot, axis, color, cpOrder) => {
    const t = types.get(id);
    if (!t) return;
    parts++;
    const q = S.partRotation(rot, axis), qq = { x: q.x, y: q.y, z: q.z, w: q.w }, o = [gx * P, gy * P, gz * P];
    if (t.detector) detectors.push({ type: t.detector.type, order: cpOrder, q: qq, o, c: [...t.detector.center], s: [...t.detector.size] });
    const v = t.vertices;
    for (let i = 0; i + 8 < v.length; i += 9) {
      const a = rotate(qq, [v[i], v[i + 1], v[i + 2]]), b = rotate(qq, [v[i + 3], v[i + 4], v[i + 5]]), c = rotate(qq, [v[i + 6], v[i + 7], v[i + 8]]);
      for (const p of [a, b, c]) { p[0] += o[0]; p[1] += o[1]; p[2] += o[2]; }
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, nl = Math.hypot(nx, ny, nz);
      if (!nl) continue;
      if (Math.abs(ny) / nl < 0.9) walls.push(a, b, c);
      if (Math.abs(ny) / nl < UP) continue;
      // cells whose centre lies in the triangle seen from above (0.3 m tolerance: thin triangles of curves)
      const det = ux * wz - uz * wx;
      const x0 = Math.floor(Math.min(a[0], b[0], c[0]) / H - 0.5), x1 = Math.ceil(Math.max(a[0], b[0], c[0]) / H - 0.5);
      const z0 = Math.floor(Math.min(a[2], b[2], c[2]) / H - 0.5), z1 = Math.ceil(Math.max(a[2], b[2], c[2]) / H - 0.5);
      const tol = 0.3 / Math.max(Math.hypot(ux, uz), Math.hypot(wx, wz), 1e-6);
      for (let ix = x0; ix <= x1; ix++) for (let iz = z0; iz <= z1; iz++) {
        const px = (ix + 0.5) * H - a[0], pz = (iz + 0.5) * H - a[2];
        const s = (px * wz - pz * wx) / det, t2 = (ux * pz - uz * px) / det;
        if (s < -tol || t2 < -tol || s + t2 > 1 + tol) continue;
        add(ix, iz, a[1] + s * uy + t2 * wy);
      }
    }
  });
  // samples
  let n = 0;
  for (const L of cells.values()) n += L.length;
  const x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n), cellNodes = new Map();
  let i = 0, minY = Infinity;
  for (const [k, L] of cells) {
    const ix = Math.floor(k / 8388608) - 4194304, iz = k % 8388608 - 4194304, ids = [];
    for (const yy of L) { x[i] = (ix + 0.5) * H; z[i] = (iz + 0.5) * H; y[i] = yy; if (yy < minY) minY = yy; ids.push(i++); }
    cellNodes.set(k, ids);
  }
  // obstacles: points every 0.4 m over every wall / post / slope face; a road sample with one of them at
  // car-body height above it is not road (e.g. the post between two side-by-side plane checkpoints)
  const blocked = new Uint8Array(n);
  for (let t = 0; t < walls.length; t += 3) {
    const a = walls[t], b = walls[t + 1], c = walls[t + 2];
    const nu = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.4));
    const nw = Math.max(1, Math.ceil(Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]) / 0.4));
    for (let i = 0; i <= nu; i++) for (let j = 0; i / nu + j / nw <= 1 + 1e-9; j++) {
      const s = i / nu, r = j / nw;
      const px = a[0] + s * (b[0] - a[0]) + r * (c[0] - a[0]), py = a[1] + s * (b[1] - a[1]) + r * (c[1] - a[1]), pz = a[2] + s * (b[2] - a[2]) + r * (c[2] - a[2]);
      const ids = cellNodes.get(key(Math.floor(px / H), Math.floor(pz / H)));
      if (ids) for (const id of ids) { const h = py - y[id]; if (h > BODY[0] && h < BODY[1]) blocked[id] = 1; }
    }
  }
  // neighbours (8 directions, small steps only)
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  const adjStart = new Int32Array(n + 1), tmp = [], tmpLen = [];
  const deg = new Uint8Array(n);
  for (let a = 0; a < n; a++) {
    adjStart[a] = tmp.length;
    if (blocked[a]) continue;
    const ix = Math.floor(x[a] / H), iz = Math.floor(z[a] / H);
    for (const [dx, dz] of DIRS) {
      const ids = cellNodes.get(key(ix + dx, iz + dz));
      if (!ids) continue;
      const d = Math.hypot(dx, dz) * H;
      let best = -1, bd = Infinity;
      for (const b of ids) { if (blocked[b]) continue; const dy = Math.abs(y[b] - y[a]); if (dy <= STEP * d + 0.05 && dy < bd) { bd = dy; best = b; } }
      if (best >= 0) { tmp.push(best); tmpLen.push(Math.hypot(d, bd)); deg[a]++; }
    }
  }
  adjStart[n] = tmp.length;
  const adj = Int32Array.from(tmp), adjLen = Float32Array.from(tmpLen);
  // clearance: distance over the surface to the nearest edge sample (one with a missing neighbour)
  const clear = new Float64Array(n).fill(Infinity), heap = new Heap(1024);   // 64-bit: float32 rounding would re-queue samples forever
  for (let a = 0; a < n; a++) if (deg[a] < 8) { clear[a] = 0; heap.push(0, a); }
  while (heap.n) {
    const kk = heap.topKey, a = heap.pop();
    if (kk > clear[a]) continue;
    for (let e = adjStart[a]; e < adjStart[a + 1]; e++) {
      const b = adj[e], d = kk + adjLen[e];
      if (d < clear[b]) { clear[b] = d; heap.push(d, b); }
    }
  }
  const cpOrders = [...new Set(detectors.filter(d => d.type === 0).map(d => d.order ?? 0))].sort((a, b) => a - b);
  // penalty: extra cost of driving over a sample, learned by the planner where the car keeps getting caught
  const surf = { n, x, y, z, adjStart, adj, adjLen, clear, cellNodes, detectors, cpOrders, minY, parts, fields: new Map(), alive: null, penalty: new Float32Array(n) };
  // Road = the surface connected to the start. Other pieces (barrier tops, arches, roofs) are islands: a
  // car scraping a barrier must be matched to the road below it, not to the barrier's top.
  const st = track.getStartTransform();
  surf.alive = Uint8Array.from(blocked, b => 1 - b);   // (for finding the start: a linked sample)
  const s0 = st ? locate(surf, st.position.x, st.position.y, st.position.z) : -1;
  surf.alive = null;
  if (s0 >= 0) {
    const alive = new Uint8Array(n), stack = [s0];
    alive[s0] = 1;
    while (stack.length) { const a = stack.pop(); for (let e = adjStart[a]; e < adjStart[a + 1]; e++) if (!alive[adj[e]]) { alive[adj[e]] = 1; stack.push(adj[e]); } }
    surf.alive = alive;
    surf.minY = Infinity;
    for (let a = 0; a < n; a++) if (alive[a] && y[a] < surf.minY) surf.minY = y[a];
  }
  return surf;
}

/**
 * Is a world point inside a detector box (stretched down to the road it stands on)? wider: extra metres
 * to the sides (a closed gate must also cover the gaps between side-by-side checkpoints and the edges:
 * plane checkpoints detect 18.25 m of their 20 m).
 */
function inDetector(d, px, py, pz, wider = 0) {
  const l = rotate(conj(d.q), [px - d.o[0], py - d.o[1], pz - d.o[2]]);
  return Math.abs(l[0] - d.c[0]) <= d.s[0] / 2 + wider && Math.abs(l[2] - d.c[2]) <= d.s[2] / 2 + 0.5
    && l[1] >= d.c[1] - d.s[1] / 2 - 1.5 && l[1] <= d.c[1] + d.s[1] / 2;
}

/** Distance to go (m, edge-weighted) to target `k`: checkpoint k in order, or the finish once k = number of checkpoint orders. */
export function distanceField(surf, k) {
  if (surf.fields.has(k)) return surf.fields.get(k);
  const { n, x, y, z, adjStart, adj, adjLen, clear } = surf, rd = surf.routeDir || null;
  const goal = k < surf.cpOrders.length ? surf.detectors.filter(d => d.type === 0 && (d.order ?? 0) === surf.cpOrders[k]) : surf.detectors.filter(d => d.type === 1);
  const dist = new Float64Array(n).fill(Infinity), heap = new Heap(1024);   // 64-bit: float32 rounding would re-queue samples forever
  // the checkpoint just crossed is a closed gate: the line goes on along the track instead of turning
  // back to a later checkpoint that happens to be nearer behind (open planes allow that, legally).
  // One-way: a car still inside the gate (it has just crossed) gets a line out of it, but no line from
  // outside leads into it.
  const gate = k > 0 ? surf.detectors.filter(d => d.type === 0 && (d.order ?? 0) === surf.cpOrders[k - 1]) : [];
  const closed = new Uint8Array(n);
  if (gate.length) for (let a = 0; a < n; a++) if (gate.some(d => inDetector(d, x[a], y[a], z[a], 1.5))) closed[a] = 1;
  let goals = 0;
  for (let a = 0; a < n; a++) if (!closed[a] && goal.some(d => inDetector(d, x[a], y[a], z[a]))) { dist[a] = 0; heap.push(0, a); goals++; }
  while (heap.n) {
    const kk = heap.topKey, a = heap.pop();
    if (kk > dist[a]) continue;
    for (let e = adjStart[a]; e < adjStart[a + 1]; e++) {
      const b = adj[e];
      if (closed[a] && !closed[b]) continue;   // (searching backwards from the goal: b -> a would enter the gate)
      const c = Math.min(clear[a], clear[b]);
      let back = 0;   // (searching backwards from the goal: the car drives b -> a)
      if (rd) { const ux = x[a] - x[b], uz = z[a] - z[b], ul = Math.hypot(ux, uz) || 1; back = Math.max(0, -(ux * rd[b * 2] + uz * rd[b * 2 + 1]) / ul); }
      const d = kk + adjLen[e] * (1 + EDGE_COST * Math.max(0, CLEAR - c) / CLEAR + surf.penalty[b] + WRONG_WAY * back);
      if (d < dist[b]) { dist[b] = d; heap.push(d, b); }
    }
  }
  const f = { dist, goals, k, closed };
  surf.fields.set(k, f);
  return f;
}

/** The road sample under (or just below) a world point, or -1 (not over the road). */
export function locate(surf, px, py, pz, below = 2.5, above = 0.6) {
  const ix = Math.floor(px / H), iz = Math.floor(pz / H);
  let best = -1, bd = Infinity;
  for (let r = 0; r <= 1 && best < 0; r++)
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      if (r && Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const ids = surf.cellNodes.get(key(ix + dx, iz + dz));
      if (!ids) continue;
      for (const a of ids) {
        if (surf.alive && !surf.alive[a]) continue;
        const dy = py - surf.y[a];
        if (dy > below || dy < -above) continue;
        const d = Math.hypot(surf.x[a] - px, surf.z[a] - pz) + Math.abs(dy) * 0.3;
        if (d < bd) { bd = d; best = a; }
      }
    }
  return best;
}

/** Walk down the distance field from sample a for `len` metres: points [x, y, z, s] every step. */
function descend(surf, field, a, len, s0 = 0) {
  const { adjStart, adj, adjLen, x, y, z } = surf, dist = field.dist, pts = [[x[a], y[a], z[a], s0]];
  let s = s0; len += s0;
  while (s < len) {
    let best = -1, bd = dist[a];
    for (let e = adjStart[a]; e < adjStart[a + 1]; e++) if (dist[adj[e]] < bd) { bd = dist[adj[e]]; best = e; }
    if (best < 0) break;   // at the goal
    s += adjLen[best]; a = adj[best];
    pts.push([x[a], y[a], z[a], s]);
  }
  return pts;
}

/** The sample nearest to the goal of `field` within r metres of a point (skipping closed / unreachable ones). */
function bestNear(surf, field, px, py, pz, r = 3) {
  let best = -1, bd = Infinity;
  const ix = Math.floor(px / H), iz = Math.floor(pz / H), R = Math.ceil(r / H);
  for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
    const ids = surf.cellNodes.get(key(ix + dx, iz + dz));
    if (ids) for (const a of ids) if (Math.abs(surf.y[a] - py) < 1.5 && field.dist[a] < bd) { bd = field.dist[a]; best = a; }
  }
  return best;
}

/**
 * The best line ahead for `len` metres from sample a towards target k - past the target into the line to
 * the next one, so a bend just after a checkpoint is seen (and braked for) before the checkpoint.
 */
function lineAhead(surf, k, a, len) {
  let path = descend(surf, distanceField(surf, k), a, len);
  for (let kk = k + 1; kk <= surf.cpOrders.length; kk++) {
    const last = path[path.length - 1];
    if (last[3] >= len - 1e-6) break;
    const next = distanceField(surf, kk), b = bestNear(surf, next, last[0], last[1], last[2]);
    if (b < 0 || !isFinite(next.dist[b])) break;
    path = path.concat(descend(surf, next, b, len - last[3], last[3] + Math.hypot(surf.x[b] - last[0], surf.z[b] - last[2])).slice(1));
  }
  return path;
}

/**
 * The driving logic, the same in the simulation and in the real game.
 * decide(state) → { up, down, left, right } from a car state (sim.mjs decodeCarState format).
 */
export function makeController(surf, { zones = [], aBrake = 35, vMax = 75, margin = 0.8 } = {}) {
  const zoneFactor = (px, pz) => {
    let f = 1;
    for (const zn of zones) if ((px - zn.x) ** 2 + (pz - zn.z) ** 2 <= zn.r * zn.r) f = Math.min(f, zn.f);
    return f;
  };
  const ctl = {
    zones, last: null,
    decide(s) {
      const p = s.position, v = Math.abs(s.speedKmh) / 3.6;
      const k = s.nextCheckpointIndex, field = distanceField(surf, k);
      const a = locate(surf, p.x, p.y, p.z);
      const info = { node: a, dist: a >= 0 ? field.dist[a] : NaN, k, inGate: a >= 0 && !!field.closed[a] };
      // in the air (over a crest or a jump): keep the keys as they are
      if (a < 0 || !isFinite(field.dist[a])) { const c = { ...(ctl.lastKeys || {}), info }; ctl.last = info; return c; }
      ctl.last = info;
      let look = Math.min(30, Math.max(6, 3 + 0.4 * v));
      const path = lineAhead(surf, k, a, Math.max(look + 10, 30 + v * v / (2 * aBrake) * 1.3));
      // the grid path smoothed over a few metres, resampled every metre
      const sm = [];
      for (let i = 0; i < path.length; i++) {
        let sx = 0, sy = 0, sz = 0, m = 0;
        for (let j = Math.max(0, i - 3); j <= Math.min(path.length - 1, i + 3); j++) { sx += path[j][0]; sy += path[j][1]; sz += path[j][2]; m++; }
        sm.push([sx / m, sz / m, path[i][3], sy / m]);
      }
      const at = sAt => { let i = 0; while (i < sm.length - 1 && sm[i][2] < sAt) i++; return sm[i]; };
      // steering: pure pursuit towards the look-ahead point, servoing the car's real steering angle.
      // Pure pursuit cuts across the inside of a bend: if the straight line to the point passes close to
      // an edge or an obstacle (a post on the inside), aim at a nearer point.
      const chordOk = (q) => {
        const dx = q[0] - p.x, dz = q[1] - p.z, len = Math.hypot(dx, dz);
        for (let t = 1; t < len; t += 1) {
          const b = locate(surf, p.x + dx * t / len, p.y + (q[3] - p.y) * t / len + 0.3, p.z + dz * t / len, 2.5, 1);
          if (b < 0 || surf.clear[b] < CHORD_CLEAR) return false;
        }
        return true;
      };
      let aim = at(look);
      for (let tries = 0; tries < 4 && look > 3 && !chordOk(aim); tries++) { look *= 0.6; aim = at(look); }
      const [tx, tz] = aim;
      const f = forward(s.quaternion), fl = Math.hypot(f[0], f[2]) || 1;
      const toX = tx - p.x, toZ = tz - p.z, tl = Math.hypot(toX, toZ) || 1;
      const cross = (f[0] * toZ - f[2] * toX) / (fl * tl), dot = (f[0] * toX + f[2] * toZ) / (fl * tl);
      const alpha = Math.atan2(-cross, dot);   // > 0: the target is to the left (left = positive steering)
      const full = steerMax(v), dead = Math.max(0.003, 0.08 * full);
      let want = Math.max(-full, Math.min(full, Math.atan(2 * WHEELBASE * Math.sin(alpha) / Math.max(tl, 1))));
      // turning round (the aim is behind): pick the side whose turning circle stays clear of edges and
      // obstacles, not just the side the aim happens to be on
      let uturn = false;
      if (Math.abs(alpha) < 1.0) ctl.uturnSide = 0;
      if (Math.abs(alpha) > 1.5 && v < 15) {
        const R = minRadius(Math.max(v, 4)) * 1.15, blocked = side => {
          let x = p.x, z = p.z, hx = f[0] / fl, hz = f[2] / fl, bad = 0;
          for (let d = 1; d <= Math.PI * R; d += 1) {
            const th = side / R;   // left: towards (hz, -hx)
            const nx = hx * Math.cos(th) + hz * Math.sin(th), nz = hz * Math.cos(th) - hx * Math.sin(th);
            hx = nx; hz = nz; x += hx; z += hz;
            const b = locate(surf, x, p.y + 0.3, z, 2.5, 1);
            if (b < 0 || surf.clear[b] < CHORD_CLEAR) bad++;
          }
          return bad;
        };
        // (decided once per turn: re-deciding every step makes the car wobble between both)
        if (!ctl.uturnSide) { const bl = blocked(1), br = blocked(-1); ctl.uturnSide = bl === br ? Math.sign(alpha) || 1 : bl < br ? 1 : -1; }
        const side = ctl.uturnSide;
        want = side * full; uturn = true;
        info.uturn = side > 0 ? 'left' : 'right';
      }
      const left = s.steering < want - dead, right = s.steering > want + dead;
      // speed: every bend ahead must be within the turning circle at the speed we will have there,
      // and reachable with the brakes from here
      let lim = vMax * zoneFactor(p.x, p.z);
      const end = sm[sm.length - 1][2];
      for (let sAt = 0; sAt + 10 <= end; sAt += 2) {
        const A = at(sAt), B = at(sAt + 5), C = at(sAt + 10);
        const ab = Math.hypot(B[0] - A[0], B[1] - A[1]), bc = Math.hypot(C[0] - B[0], C[1] - B[1]), ca = Math.hypot(A[0] - C[0], A[1] - C[1]);
        const area2 = Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]));
        const r = area2 > 1e-6 ? ab * bc * ca / (2 * area2) : 1e9;   // circumradius
        let vc = Math.min(vMax, speedForRadius(r * margin));
        // over a crest the car leaves the road above sqrt(g R) (R: vertical radius)
        const s1 = (B[3] - A[3]) / Math.max(ab, 0.5), s2 = (C[3] - B[3]) / Math.max(bc, 0.5), kv = (s2 - s1) / Math.max((ab + bc) / 2, 0.5);
        if (kv < -1e-3) vc = Math.min(vc, Math.sqrt(GRAVITY * margin / -kv));
        vc *= zoneFactor(B[0], B[1]);
        lim = Math.min(lim, Math.sqrt(vc * vc + 2 * aBrake * sAt));
      }
      // pointing away from the line: slow down until it is fixed
      if (Math.abs(alpha) > 0.6) lim = Math.min(lim, uturn ? 6 : 10);
      info.lim = lim; info.alpha = alpha; info.want = want;
      const keys = { up: v < lim - 0.5, down: v > lim + 2.5, left, right };
      ctl.lastKeys = keys;
      return { ...keys, info };
    },
  };
  return ctl;
}

/** Small seeded random numbers (planner input delays). */
function rng(seed) { let t = seed >>> 0; return () => { t += 0x6D2B79F5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; }; }
const pack = c => (c.up ? 1 : 0) | (c.right ? 2 : 0) | (c.down ? 4 : 0) | (c.left ? 8 : 0) | (c.reset ? 16 : 0);
const unpack = b => ({ up: !!(b & 1), right: !!(b & 2), down: !!(b & 4), left: !!(b & 8), reset: !!(b & 16) });

/**
 * One run of the controller in the simulation, from frame `from` of `history` (the keys applied on each
 * frame of an earlier run) - the simulation is deterministic, so replaying those keys rebuilds that state.
 * Returns { finished, finishFrames, fail: { reason, frame, pos } | null, history (Uint8Array, keys per frame) }.
 */
export function simulateRun(sim, create, surf, ctl, { history = null, from = 0, maxFrames = 600000, period = 30, delay = [15, 90], seed = 1, trace = null } = {}) {
  const car = sim.createCar(create);
  const hist = new Uint8Array(maxFrames + 1);
  let s = null;
  try {
    for (let f = 0; f < from; f++) { hist[f] = history[f]; s = car.step(unpack(history[f])); }
    const rand = rng(seed + from * 7919);
    let applied = from > 0 ? history[from - 1] : 0;
    const queue = [];   // [frame, keys]: decisions on their way to the game
    let best = Infinity, bestAt = from, bestK = -1, offRoad = 0, lastQueued = from;
    ctl.uturnSide = 0; ctl.lastKeys = null;
    const trail = [];   // [frame, x, z] at each decision: where the car was, for slow zones after a failure
    const fail = (reason, frame) => ({ fail: { reason, frame, pos: s.position, detectedAt: f0 }, trail, history: hist.subarray(0, f0) });
    let f0 = from, lastGood = from, kAt = from;   // lastGood: last frame with wheels on the road
    // scraping along a barrier (the body touching something for most of half a second): a car can end up
    // riding on top of one, still creeping forward, unable to steer off
    const touch = new Uint8Array(500); let touching = 0, touchStart = -1;
    for (let f = from; f < maxFrames; f++) {
      f0 = f;
      if (s && (f - from) % period === 0) {
        trail.push([f, s.position.x, s.position.z]);
        const c = ctl.decide(s), b = pack(c);
        const at = Math.max(lastQueued, f + Math.round(delay[0] + rand() * (delay[1] - delay[0])));
        queue.push([at, b]); lastQueued = at;
        // progress checks
        const info = c.info;
        if (info.k !== bestK) { bestK = info.k; best = Infinity; bestAt = f; kAt = f; }
        if (trace && (f - from) % (trace.every || 500) === 0) trace(f, s, c);
        // (inside the gate just crossed the distance is the way out of it, which may be back through it:
        // not a measure of progress)
        // (the game counts a checkpoint while the car's middle is still short of it, where the next target
        // may look close the wrong way: for 2 s after a checkpoint, progress follows the distance as it is)
        if (!info.inGate && isFinite(info.dist) && (info.dist < best - 2 || f - kAt < 2000)) { best = info.dist; bestAt = f; }
        // (the failure counts from the last progress: that is where something has to change)
        if (f - bestAt > 5000) return fail('stuck', bestAt);
        // (the next target may lie behind a checkpoint: give the car room to brake and turn round)
        const vNow = Math.abs(s.speedKmh) / 3.6;
        if (f - kAt > 3000 && isFinite(best) && isFinite(info.dist) && info.dist > best + 30 + vNow * vNow / 40) return fail('went the wrong way', bestAt);
      }
      while (queue.length && queue[0][0] <= f) applied = queue.shift()[1];
      hist[f] = applied;
      s = car.step(unpack(applied));
      if (s.finished) return { finished: true, finishFrames: s.finishFrames, frames: f + 1, history: hist.subarray(0, f + 1) };
      const t = s.collisions > 0 ? 1 : 0, slot = f % 500;
      touching += t - touch[slot]; touch[slot] = t;
      if (!touching) touchStart = -1; else if (t && touchStart < 0) touchStart = f;
      if (touching > 250) return fail('scraped along a barrier', Math.max(from, touchStart));
      // off the road: wheels on something that is not track (the ground, terrain)
      if (s.wheelsOnGround > 0) {
        if (locate(surf, s.position.x, s.position.y, s.position.z) < 0) offRoad++; else { offRoad = 0; lastGood = f; }
      }
      // (counted from the take-off: the approach is what has to change)
      if (offRoad > 150) return fail('left the road', lastGood);
      if (s.position.y < surf.minY - 8) return fail('fell', lastGood);
    }
    return fail('out of time', maxFrames);
  } finally {
    car.delete();
  }
}

/**
 * Plan a finishing run: drive in the simulation; after a failure rewind ~2.5 s and slow down around the
 * spot (repeatedly, each time more), until a run finishes. → { finished, finishFrames, zones, attempts, failures, history }
 */
// Timing of the confirming re-drives: like the real game (decisions every ~15 ms, keys reach the physics
// after ~10 ms, 90 % within ~20 ms - measured), a bit worse, and the planner's own slow timing.
const CONFIRM_TIMING = [{ period: 15, delay: [5, 30] }, { period: 15, delay: [8, 45] }, { period: 30, delay: [15, 90] }];

export function plan(sim, create, surf, { maxAttempts = 60, seed = 1, confirm = 3, log = () => {}, ...opts } = {}) {
  const zones = [], failures = [];
  const ctl = makeController(surf, { zones, ...opts });
  let history = null, from = 0, confirmsLeft = confirm, done = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const timing = done ? CONFIRM_TIMING[(confirm - confirmsLeft - 1) % CONFIRM_TIMING.length] : {};
    const r = simulateRun(sim, create, surf, ctl, { history, from, seed: seed + attempt, ...timing, ...opts });
    if (r.finished) {
      done ??= r;
      // a finish counts once whole runs with other input delays finish too (the real game's timing varies)
      if (confirmsLeft-- > 0) { history = null; from = 0; continue; }
      log(`  plan: finished in ${(done.finishFrames / 1000).toFixed(2)} s after ${attempt} run(s) (${confirm} of them re-drives with other timing), ${zones.length} slow zone(s)`);
      return { finished: true, finishFrames: done.finishFrames, zones, attempts: attempt, failures, history: done.history };
    }
    done = null; confirmsLeft = confirm;
    const { reason, frame, pos } = r.fail;
    failures.push({ reason, frame, pos: [pos.x, pos.y, pos.z].map(v => +v.toFixed(1)) });
    // slow down on the approach: where the car was in the 2 s before it went wrong
    const near = r.trail.filter(([tf]) => tf >= frame - 2000 && tf <= frame);
    const marks = near.filter((_, i) => i % 15 === 0 || i === near.length - 1);
    const hit = new Set();
    for (const [, x, z] of marks) {
      const zn = zones.find(zz => (zz.x - x) ** 2 + (zz.z - z) ** 2 < 12 * 12);
      if (zn) { if (!hit.has(zn)) { zn.f *= 0.8; hit.add(zn); } }
      else { const nz = { x, z, r: 25, f: 0.8 }; zones.push(nz); hit.add(nz); }
    }
    // caught on something: make the line keep away from that spot too (slowing down alone does not
    // help when the line itself runs into a post)
    if (/barrier|stuck/.test(reason)) {
      avoid(surf, pos.x, pos.y, pos.z);
      log(`  plan: the line now avoids ${[pos.x, pos.z].map(v => v.toFixed(0))} more`);
    }
    log(`  plan: attempt ${attempt} ${reason} at ${failures.at(-1).pos} (${(frame / 1000).toFixed(1)} s); slower there (factor ${Math.min(...zones.map(zz => zz.f)).toFixed(2)})`);
    if (zones.some(zz => zz.f < 0.12)) return { finished: false, reason: `${reason} at ${failures.at(-1).pos} even at a crawl`, zones, attempts: attempt, failures };
    history = r.history; from = Math.max(0, frame - 3000);
  }
  return { finished: false, reason: `no finishing run in ${maxAttempts} attempts (last: ${failures.at(-1)?.reason} at ${failures.at(-1)?.pos})`, zones, attempts: maxAttempts, failures };
}

/**
 * The designed route as a hint (e.g. the editor's centre line, [[x, z, y?], ...] in metres, in driving
 * order): driving more than `free` metres away from it costs more, and so does driving against its
 * direction (on open planes the shortest legal line may run the track backwards, through a checkpoint
 * the wrong way and round again: legal, but fragile). The line and the speed are still the bot's own.
 * y (when given) keeps a bridge over the track from being mistaken for the road below it.
 */
export function followRoute(surf, route, free = 15) {
  if (!route || route.length < 2) return;
  const dir = surf.routeDir = new Float32Array(surf.n * 2);
  for (let a = 0; a < surf.n; a++) {
    const px = surf.x[a], pz = surf.z[a], py = surf.y[a];
    let best = Infinity, bi = -1;
    for (let i = 0; i + 1 < route.length; i++) {
      const [ax, az, ay] = route[i], [bx, bz, by] = route[i + 1];
      if (Math.min(ax, bx) - px > best || px - Math.max(ax, bx) > best || Math.min(az, bz) - pz > best || pz - Math.max(az, bz) > best) continue;
      const L2 = (bx - ax) ** 2 + (bz - az) ** 2 || 1, t = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (pz - az) * (bz - az)) / L2));
      const dy = ay == null || by == null ? 0 : Math.max(0, Math.abs(py - (ay + (by - ay) * t)) - 4);
      const d = Math.hypot(px - ax - (bx - ax) * t, pz - az - (bz - az) * t, 3 * dy);
      if (d < best) { best = d; bi = i; }
    }
    if (best > free) surf.penalty[a] += Math.min(10, 2 * (best - free) / free);
    if (bi >= 0 && best < 2.5 * free) {
      const [ax, az] = route[bi], [bx, bz] = route[bi + 1], l = Math.hypot(bx - ax, bz - az) || 1;
      dir[a * 2] = (bx - ax) / l; dir[a * 2 + 1] = (bz - az) / l;
    }
  }
  surf.fields.clear();
}

const zoneAt = (zones, px, pz) => zones.reduce((f, zn) => (px - zn.x) ** 2 + (pz - zn.z) ** 2 <= zn.r * zn.r ? Math.min(f, zn.f) : f, 1);
/** Make the best line keep away from a spot (raises the cost of the road within 7 m; fields recomputed). */
export function avoid(surf, px, py, pz, r = 7, add = 2) {
  const ix = Math.floor(px / H), iz = Math.floor(pz / H), R = Math.ceil(r / H);
  for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
    const ids = surf.cellNodes.get(key(ix + dx, iz + dz));
    if (ids) for (const a of ids) {
      const d = Math.hypot(surf.x[a] - px, surf.z[a] - pz);
      if (d < r && Math.abs(surf.y[a] - py) < 3) surf.penalty[a] += add * (1 - d / r);
    }
  }
  surf.fields.clear();
}

/** Car positions at the given frames of a key history (replayed from the start). */
export function replayPositions(sim, create, history, frames) {
  const car = sim.createCar(create), out = [], want = [...frames].sort((a, b) => a - b);
  try {
    let s = null, w = 0;
    for (let f = 0; f <= want[want.length - 1] && f < history.length; f++) {
      s = car.step(unpack(history[f]));
      while (w < want.length && want[w] === f) { out.push({ ...s.position, frame: f }); w++; }
    }
    while (w++ < want.length && s) out.push({ ...s.position });
  } finally { car.delete(); }
  return out;
}

/** Replay a key history from scratch: does it finish, and when? (Checks a plan without any shortcuts.) */
export function replay(sim, create, history) {
  const car = sim.createCar(create);
  try {
    let s = null;
    for (let f = 0; f < history.length; f++) { s = car.step(unpack(history[f])); if (s.finished) return { finished: true, finishFrames: s.finishFrames, state: s }; }
    return { finished: false, state: s };
  } finally { car.delete(); }
}

/** A key history as the game's recording: per key, the frames where it changes. */
export function historyToToggles(history) {
  const t = { up: [], right: [], down: [], left: [], reset: [] }, names = ['up', 'right', 'down', 'left', 'reset'];
  let prev = 0;
  for (let f = 0; f < history.length; f++) {
    const b = history[f];
    if (b !== prev) for (let i = 0; i < 5; i++) if (((b ^ prev) >> i) & 1) t[names[i]].push(f);
    prev = b;
  }
  return t;
}

export { pack, unpack, createSim };
