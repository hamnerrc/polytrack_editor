// Track Editor checks without a browser (a few seconds):
//  · track codes: this site's encoder → js/decoder.js gives back every part (place, turn, colour,
//    checkpoint and start orders), also for the game's own PolyTrack2 codes (out/ samples, when present)
//  · turning parts: a part turned by turnOrient covers the turned tiles (with js/track-editor.js's port of
//    the game's footprint rule - the real-game scenario checks that port against the game itself)
//  · moveLines turns a group of parts as a whole: the turned group covers the turned tiles
//  · the map-preview prediction for a known case
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const stubs = `const dbg = () => {}, log = () => {}, toast = () => {}, CODE_MAKERS = {}, document = undefined;
  const PREVIEW_COLORS = { background: [33, 43, 88], base: { Summer: [255, 255, 255], Winter: [190, 216, 247], Desert: [237, 226, 175] }, checkpoint: [226, 192, 38], start: [51, 140, 224], finish: [209, 41, 41] };
  const ENVIRONMENTS = ['Summer', 'Winter', 'Desert'];`;
const src = [stubs, read('js/state.js').replace(/^const \$ = .*$/m, ''), read('js/part-catalog.js'), read('js/part-shapes.js'), read('js/encoder.js'), read('js/decoder.js'), read('js/track-editor.js')].join('\n;\n');
const E = new Function(src + '\nreturn { encodeTrack, decodeTrack, editPartTiles, turnOrient, turnXZ, moveLines, editThumbnail, PART_CATALOG, CHECKPOINT_IDS, START_IDS, isValidBlockId };')();

let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failed++; };
let seed = 7;
const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };

// 1. round trip
{
  const ids = E.PART_CATALOG.map(c => c.id).filter(E.isValidBlockId);
  const parts = [];
  for (let i = 0; i < 3000; i++) {
    const id = ids[rnd(ids.length)];
    parts.push({ id, x: rnd(4000) - 2000, y: rnd(300), z: rnd(4000) - 2000, rot: rnd(4), axis: rnd(6), color: rnd(4) + (rnd(2) ? 32 + rnd(5) : 0),
      cp: E.CHECKPOINT_IDS.has(id) ? rnd(9) : null, start: E.START_IDS.has(id) ? rnd(5) : null });
  }
  const lines = parts.map(p => ({ id: p.id, rot: p.rot, axis: p.axis, color: p.color, points: [{ x: p.x, y: p.y, z: p.z, cpIndex: p.cp ?? 0, startIndex: p.start ?? 0 }] }));
  const code = await E.encodeTrack(lines, 'Round trip ✓', 'Tester', 2, 77);
  const t = await E.decodeTrack(code);
  const key = (p, dx = 0, dy = 0, dz = 0) => [p.id, p.x + dx, p.y + dy, p.z + dz, p.rot, p.axis, p.color, p.cp ?? '', p.start ?? ''].join();
  // (the encoder shifts everything so it is not negative: by whole blocks in x and z)
  const mn = a => Math.min(...parts.map(p => p[a])), sx = Math.ceil(-mn('x') / 4) * 4, sz = Math.ceil(-mn('z') / 4) * 4, sy = Math.max(0, -mn('y'));
  const want = new Set(parts.map(p => key(p, sx, sy, sz))), got = t.parts.map(p => key(p));
  const dupes = parts.length - new Set(parts.map(p => key(p))).size;
  ok(t.name === 'Round trip ✓' && t.author === 'Tester' && t.environment === 2 && t.sun === 77, `name, author, environment, sun come back (${t.name}, ${t.author}, ${t.environment}, ${t.sun})`);
  ok(got.length === parts.length - dupes && got.every(k => want.has(k)), `${parts.length} random parts (all IDs, turns, colours, checkpoint and start orders) come back exactly (${got.filter(k => !want.has(k)).length} differ)`);
  for (const bad of ['', 'hello', 'PolyTrack1', 'PolyTrack1AAAA', code.slice(0, 40), 'PolyTrack1' + '!'.repeat(10)]) {
    let msg = '';
    try { await E.decodeTrack(bad); } catch (e) { msg = e.message; }
    ok(/PolyTrack track code|damaged|cut short/.test(msg), `"${bad.slice(0, 16)}…" is refused with a plain message ("${msg}")`);
  }
}
// the game's own exports (PolyTrack2), when a test run has saved one
{
  const dir = path.join(import.meta.dirname, 'out');
  const samples = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('game-export-') && f.endsWith('.txt')) : [];
  for (const f of samples) {
    const [code, json] = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
    const want = JSON.parse(json), t = await E.decodeTrack(code);
    const k = p => [p.id, p.x, p.y, p.z, p.rot, p.axis, p.color, p.cp ?? '', p.start ?? ''].join();
    const w = new Set(want.parts.map(k));
    ok(t.version === 2 && t.name === want.name && t.parts.length === want.parts.length && t.parts.every(p => w.has(k(p))), `the game's export ${f}: ${t.parts.length} parts as the game decodes them`);
  }
  if (!samples.length) console.log('(no saved game exports in out/: the real-game editor scenario saves some)');
}

// 2. turning a part = turning its tiles
{
  const cell = ([x, y, z], k) => { const [a, b] = E.turnXZ(x + 0.5, z + 0.5, k); return [a - 0.5, y, b - 0.5].join(); };
  let bad = 0, n = 0;
  for (const c of E.PART_CATALOG) for (let axis = 0; axis < 6; axis++) for (let rot = 0; rot < 4; rot++) for (let k = 1; k < 4; k++) {
    const t0 = E.editPartTiles(c.id, rot, axis), [r1, a1] = E.turnOrient(rot, axis, k), t1 = E.editPartTiles(c.id, r1, a1);
    const want = new Set(), got = new Set();
    for (let i = 0; i < t0.length; i += 3) want.add(cell([t0[i], t0[i + 1], t0[i + 2]], k));
    for (let i = 0; i < t1.length; i += 3) got.add([t1[i], t1[i + 1], t1[i + 2]].join());
    n++;
    if (want.size !== got.size || [...want].some(x => !got.has(x))) bad++;
  }
  ok(!bad, `every part, turned a quarter, half, three quarters from all 24 turns, covers its turned tiles (${n - bad}/${n})`);
}

// 3. a group turned as a whole
{
  const lines = [{ id: 29, rot: 0, axis: 0, color: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 4, y: 1, z: 0 }] }, { id: 29, rot: 1, axis: 4, color: 0, points: [{ x: 2, y: 3, z: 6 }] }, { id: 2, rot: 3, axis: 0, color: 0, points: [{ x: -4, y: 0, z: 8 }] }];
  const tiles = ls => { const s = new Set(); for (const l of ls) { const t = E.editPartTiles(l.id, l.rot, l.axis); for (const p of l.points) for (let i = 0; i < t.length; i += 3) s.add([p.x + t[i], p.y + t[i + 1], p.z + t[i + 2]].join()); } return s; };
  const before = tiles(lines);
  let bad = 0;
  for (let k = 1; k < 4; k++) {
    const after = tiles(E.moveLines(lines, k, 0, 0, 0, 0, 0));
    const want = new Set([...before].map(s => { const [x, y, z] = s.split(',').map(Number); const [a, b] = E.turnXZ(x + 0.5, z + 0.5, k); return [a - 0.5, y, b - 0.5].join(); }));
    if (want.size !== after.size || [...want].some(x => !after.has(x))) bad++;
  }
  ok(!bad, 'a group of parts turned with moveLines covers its turned tiles (3 turns)');
}

// 4. map preview: a Plane (4 × 4 tiles, x - 2 .. x + 1) at x 4 covers tiles 2..5 = preview pixel 0 (pixel P is
//    tiles 4 P + 2 .. 4 P + 5); a PlaneCheckpoint 8 units east is pixel 2. The game pads a picture under 10
//    pixels by ceil((10 - n) / 2) on each side: 3 → 11 wide, 1 → 11 high.
{
  const th = E.editThumbnail([{ id: 25, rot: 0, axis: 0, points: [{ x: 4, y: 0, z: 4 }] }, { id: 75, rot: 0, axis: 0, points: [{ x: 12, y: 0, z: 4 }] }], 0);
  const filled = [];
  for (let z = 0; z < th.h; z++) for (let x = 0; x < th.w; x++) if (th.data[(z * th.w + x) * 4 + 3]) filled.push(`${x},${z}:${[...th.data.slice((z * th.w + x) * 4, (z * th.w + x) * 4 + 3)].join(' ')}`);
  ok(th.w === 11 && th.h === 11, `the preview is padded as the game pads it (${th.w} × ${th.h}, want 11 × 11)`);
  ok(filled.join() === '4,5:255 255 255,6,5:226 192 38', `a white pixel at (4, 5) and a yellow checkpoint pixel at (6, 5): ${filled.join(' ')}`);
}

// 5. the page's scripts share one global scope: no two may declare the same top-level name (a second
//    `function partTiles` silently replaced the Track Builder's once)
{
  const html = read('index.html'), files = [...html.matchAll(/<script src="(js\/[^"]+)"/g)].map(m => m[1]);
  const seen = new Map(), dupes = [];
  for (const f of files) for (const m of read(f).matchAll(/^(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) {
    if (seen.has(m[1]) && seen.get(m[1]) !== f) dupes.push(`${m[1]} (${seen.get(m[1])} and ${f})`);
    else seen.set(m[1], f);
  }
  ok(!dupes.length, `the ${files.length} scripts of index.html declare ${seen.size} top-level names, none twice${dupes.length ? ': ' + dupes.join(', ') : ''}`);
}

console.log(failed ? `\n${failed} editor check(s) FAILED` : '\nall editor checks passed');
process.exit(failed ? 1 : 0);
