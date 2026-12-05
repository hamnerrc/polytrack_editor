// The game's own car physics, run in Node: the same deterministic simulation the game uses (and uses to
// verify records), without rendering, many times faster than real time.
//
// How: the game runs its physics in simulation_worker.bundle.js (a web worker). We load a copy of that
// script into a Node `vm` context that looks enough like a worker, patched in memory (never saved or
// shipped) to expose its car functions, and feed it the same messages the game sends it:
//   Init       - collision meshes, checkpoint detectors and start offsets of every part type, the car's shape
//   CreateCar  - a track (the game's save string) and the terrain ("mountain") around it
// Both are captured from the real game (lib.mjs: captureSim). Physics steps are 1 ms.
//
// A car's state can be saved and restored (for search): the simulation keeps everything in one memory
// buffer; `learnDirtyRanges` finds which parts of it change while a car drives, and snapshots copy only
// those (checked against an unbroken run: identical results, bit for bit).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SIM_CACHE = path.join(HERE, 'out', 'sim-cache');
const GAME_URL = process.env.POLYTRACK_URL || 'https://app-polytrack.kodub.com/0.6.3/';
export const FRAME_MS = 1;   // one physics step

/**
 * A file of the game (downloaded once per game version, kept in out/sim-cache): the simulation worker,
 * and the physics engine it loads (lib/polytrack_physics.js, polytrack_physics.wasm).
 */
async function gameFile(rel, binary = false) {
  fs.mkdirSync(SIM_CACHE, { recursive: true });
  const file = path.join(SIM_CACHE, encodeURIComponent(GAME_URL + rel));
  if (!fs.existsSync(file)) {
    const r = await fetch(GAME_URL + rel);
    if (!r.ok) throw new Error(`could not download the game's ${rel}: HTTP ${r.status}`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  return binary ? new Uint8Array(fs.readFileSync(file)) : fs.readFileSync(file, 'utf8');
}
export const simSource = () => gameFile('simulation_worker.bundle.js');

// Where the worker installs its message handler; the car functions are in scope there.
// (Minified names: t = the physics module, s = create a car model, n = step a car, Ko = track class,
// Qa = recording class, R = vector class, io = a part's rotation (quaternion), No.partSize = grid size. Game 0.6.3.)
const PATCH_AT = '$o.length=0,onmessage=r;';
const PATCH = 'self.__sim={M:t,createCar:s,stepCar:n,Track:Ko,Recording:Qa,Vec:R,handle:r,partRotation:io,partSize:No.partSize};';

/** Typed arrays travel as { $f32: base64 } in captured messages; F32 = the Float32Array to rebuild them with. */
export function revive(v, F32 = Float32Array) {
  if (Array.isArray(v)) return v.map(x => revive(x, F32));
  if (v && typeof v === 'object') {
    if (typeof v.$f32 === 'string') { const b = Buffer.from(v.$f32, 'base64'); return F32.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)); }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x, F32)]));
  }
  return v;
}

/**
 * Start a simulation. init: the game's Init message as captured (lib.mjs captureSim).
 * Returns { createCar(create) → car, M } where car = { step(controls) → state, snapshot(), restore(s), frames }.
 */
export async function createSim(init) {
  const [src, physicsJs, wasm] = await Promise.all([simSource(), gameFile('lib/polytrack_physics.js'), gameFile('polytrack_physics.wasm', true)]);
  if (!src.includes(PATCH_AT)) throw new Error('unsupported game version: the simulation worker changed (sim.mjs PATCH_AT)');
  const ctx = {
    console, performance, setTimeout, clearTimeout, queueMicrotask, atob, btoa, TextEncoder, TextDecoder, WebAssembly, URL,
    setInterval: () => 0, clearInterval() {},   // we step cars ourselves
    postMessage() {}, onmessage: null, navigator: { userAgent: 'node' },
    location: { href: GAME_URL + 'simulation_worker.bundle.js' },
    addEventListener() {},
  };
  ctx.self = ctx; ctx.globalThis = ctx;
  // the worker loads the engine with importScripts; hand it the engine with its .wasm already loaded
  ctx.importScripts = url => {
    if (!/polytrack_physics\.js$/.test(url)) throw new Error('unexpected importScripts ' + url);
    vm.runInContext(physicsJs, ctx, { filename: 'polytrack_physics.js' });
    const make = ctx.PolyTrackPhysics;
    ctx.PolyTrackPhysics = (opts = {}) => make({ ...opts, wasmBinary: wasm });
  };
  vm.createContext(ctx);
  vm.runInContext(src.replace(PATCH_AT, PATCH_AT + PATCH), ctx, { filename: 'simulation_worker.bundle.js' });
  const F32 = vm.runInContext('Float32Array', ctx);   // typed arrays from the simulation's own realm
  for (let i = 0; i < 400 && !ctx.__sim; i++) await new Promise(r => setTimeout(r, 25));   // the worker sets itself up asynchronously
  const S = ctx.__sim;
  if (!S) throw new Error('the simulation worker did not start');
  S.handle({ data: { ...revive(init, F32), isRealtime: false } });
  let nextId = 1;

  return {
    S,
    /** create: the game's CreateCar message as captured: { trackData, mountainVertices, mountainOffset }. */
    createCar(create) {
      create = revive(create, F32);
      const track = S.Track.fromSaveString(create.trackData);
      if (!track) throw new Error('the simulation could not read the track');
      const start = track.getStartTransform();
      if (!start) throw new Error('the track has no start');
      const id = nextId++, o = create.mountainOffset;
      S.createCar(id, create.mountainVertices, new S.Vec(o.x, o.y, o.z), track, start);
      const car = { id, frames: 0, dirty: null };
      car.step = (c = {}) => {
        const buf = S.stepCar({ id }, { up: !!c.up, right: !!c.right, down: !!c.down, left: !!c.left, reset: !!c.reset });
        car.frames++;
        return decodeCarState(new Uint8Array(buf, 4));   // the physics writes the car id (4 bytes) first
      };
      car.snapshot = () => {
        const heap = S.M.HEAPU8;
        if (!car.dirty) return { full: heap.slice(), frames: car.frames };
        return { parts: car.dirty.map(([a, b]) => heap.slice(a, b)), frames: car.frames, size: heap.length };
      };
      car.restore = snap => {
        const heap = S.M.HEAPU8;
        if (snap.full) heap.set(snap.full);
        else { if (heap.length !== snap.size) throw new Error('simulation memory grew: snapshot no longer valid'); car.dirty.forEach(([a], i) => heap.set(snap.parts[i], a)); }
        car.frames = snap.frames;
      };
      car.delete = () => S.M.ccall('deleteCarModel', 'void', ['number'], [id]);
      return car;
    },
  };
}

/**
 * Find which bytes of the simulation's memory change while `car` drives (with varied inputs), so that
 * snapshots copy only those. Ranges are merged and padded; verify with checkSnapshots.
 */
export function learnDirtyRanges(sim, car, { frames = 6000, page = 256 } = {}) {
  const heap = () => sim.S.M.HEAPU8;
  const before = heap().slice();
  const changed = new Uint8Array(Math.ceil(before.length / page));
  const pattern = [{ up: true }, { up: true, left: true }, { up: true, right: true }, { down: true }, { down: true, left: true }, { reset: true }, {}];
  let prev = before;
  for (let f = 0; f < frames; f++) {
    car.step(pattern[Math.floor(f / 400) % pattern.length]);
    if (f % 250 === 249 || f === frames - 1) {
      const now = heap();
      for (let p = 0; p < changed.length; p++) {
        if (changed[p]) continue;
        const a = p * page, b = Math.min(a + page, now.length);
        for (let i = a; i < b; i++) if (now[i] !== prev[i]) { changed[p] = 1; break; }
      }
      prev = now.slice();
    }
  }
  const ranges = [];
  for (let p = 0; p < changed.length; p++) {
    if (!changed[p]) continue;
    const a = Math.max(0, (p - 1) * page), b = Math.min(before.length, (p + 2) * page);   // a page of padding either side
    if (ranges.length && ranges[ranges.length - 1][1] >= a) ranges[ranges.length - 1][1] = b; else ranges.push([a, b]);
  }
  car.dirty = ranges;
  return ranges;
}

/** The game's car state (its own decoder, game 0.6.3). Self-contained: lib.mjs runs it in the game page too. */
export function decodeCarState(e) {
  const n = new DataView(e.buffer, e.byteOffset, e.byteLength);
  let i = 0;
  const frames = e[i] | e[i + 1] << 8 | e[i + 2] << 16; i += 3;
  const speedKmh = n.getFloat32(i, true); i += 4;
  const fl = e[i]; i += 1;
  const hasStarted = !!(fl & 1), finished = !!(fl & 2), hasCheckpointToRespawnAt = !!(fl & 4);
  const contact = [!!(fl & 8), !!(fl & 16), !!(fl & 32), !!(fl & 64)];
  let finishFrames = null;
  if (finished) { finishFrames = e[i] | e[i + 1] << 8 | e[i + 2] << 16; i += 3; }
  const nextCheckpointIndex = n.getUint16(i, true); i += 2;
  const position = { x: n.getFloat32(i, true), y: n.getFloat32(i + 4, true), z: n.getFloat32(i + 8, true) }; i += 12;
  const quaternion = { x: n.getFloat32(i, true), y: n.getFloat32(i + 4, true), z: n.getFloat32(i + 8, true), w: n.getFloat32(i + 12, true) }; i += 16;
  const impulses = n.getUint8(i); i += 1 + 4 * impulses;
  const wheelsOnGround = contact.filter(Boolean).length;
  i += 24 * wheelsOnGround;
  i += 16 * 4;   // suspension length, velocity, wheel rotation, skid (4 wheels each)
  const steering = n.getFloat32(i, true); i += 4;
  const keys = e[i] & 31;   // the keys applied on this frame: up 1, right 2, down 4, left 8, reset 16
  return { frames, speedKmh, hasStarted, finished, finishFrames, nextCheckpointIndex, hasCheckpointToRespawnAt, position, quaternion, wheelsOnGround, collisions: impulses, steering, keys };
}

/** Recording in the game's format (Qa.serialize): per control, the frames where it switches. */
export function encodeRecording(sim, toggles) {
  const R = sim.S.Recording;
  return new R({ up: toggles.up || [], right: toggles.right || [], down: toggles.down || [], left: toggles.left || [], reset: toggles.reset || [] }).serialize();
}
