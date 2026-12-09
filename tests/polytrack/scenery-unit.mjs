// Scenery generator checks without a browser (a few seconds): for every Track Builder example and some random
// tracks, in every environment and style -
//  · nothing within the margin of the track: every scenery tile (the game's footprint rule) is more than
//    `margin` units (Chebyshev, in x and z, at any height) from every column the track's tiles use
//  · scenery parts do not overlap each other (no shared tiles), stand on the ground (none below the
//    track's lowest tile) and use only colours their part takes
//  · the same seed gives the same scenery, another seed another one; more density gives more objects
//  · it stays under its part cap
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const builderSrc = read('js/builder.js');
const examples = new Function(builderSrc.slice(builderSrc.indexOf('const BUILD_EXAMPLES'), builderSrc.indexOf('};', builderSrc.indexOf('const BUILD_EXAMPLES')) + 2) + '\nreturn BUILD_EXAMPLES;')();
const src = ['const dbg = () => {}, log = () => {}, toast = () => {};', read('js/state.js').replace(/^const \$ = .*$/m, ''), read('js/part-catalog.js'), read('js/part-shapes.js'), read('js/track-pieces.js'), read('js/scenery.js')].join('\n;\n');
const L = new Function(src + '\nreturn { parseRecipe, layoutTrack, randomPieces, partTiles, makeScenery, sceneryColumns, PART_SHAPES };')();
const colours = new Map(L.PART_SHAPES.map(s => [s.id, new Set(s.colors)]));

let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failed++; };

const tracks = Object.entries(examples).map(([k, r]) => [k, L.layoutTrack(L.parseRecipe(r), { style: 'road', width: 1, cpEvery: 0, finish: true })]);
for (const [seed, style, width] of [[3, 'road', 1], [5, 'plane', 2], [11, 'road', 1]]) {
  tracks.push([`random ${style} ${seed}`, L.layoutTrack(L.randomPieces({ length: 200, seed, style, width }), { style, width, cpEvery: 30, finish: true })]);
}
const ENV = ['Summer', 'Winter', 'Desert'];
let checked = 0;
for (const [name, lay] of tracks) {
  const tl = lay.parts.map(p => L.partTiles(p.id, p.rot, p.x, p.y, p.z));
  const { cols, ground } = L.sceneryColumns(tl);
  for (const [style, env] of [['nature', 0], ['nature', 1], ['nature', 2], ['city', 0]]) {
    const opts = { style, env, density: 60, spread: 10, seed: 7, margin: 6 };
    const sc = L.makeScenery(cols, ground, opts);
    const label = `${name}, ${style}${style === 'nature' ? ' ' + ENV[env] : ''}`;
    // distance to the track
    let close = 0, below = 0, badColour = 0, overlap = 0;
    const own = new Set();
    for (const p of sc.parts) {
      if (!colours.get(p.id)?.has(p.color)) badColour++;
      const t = L.partTiles(p.id, p.rot, p.x, p.y, p.z);
      for (let i = 0; i < t.length; i += 3) {
        const k = `${t[i]},${t[i + 1]},${t[i + 2]}`;
        if (own.has(k)) overlap++; else own.add(k);
        if (t[i + 1] < ground) below++;
      }
    }
    const scCols = new Set();
    for (const k of own) { const [x, , z] = k.split(',').map(Number); scCols.add(x * 65536 + z); }
    for (const c of scCols) {
      const x = Math.round(c / 65536), z = c - x * 65536;
      search: for (let dx = -6; dx <= 6; dx++) for (let dz = -6; dz <= 6; dz++) if (cols.has((x + dx) * 65536 + z + dz)) { close++; break search; }
    }
    const objects = Object.values(sc.objects).reduce((a, b) => a + b, 0);
    ok(!close && !below && !badColour && !overlap && sc.parts.length > 0 && sc.parts.length <= 20000 + 600,
      `${label}: ${sc.parts.length} parts in ${objects} objects ${JSON.stringify(sc.objects)}; ${close} columns within 6 units of the track, ${below} tiles underground, ${overlap} shared tiles, ${badColour} bad colours`);
    checked++;
    if (name === 'grandprix') {
      const again = L.makeScenery(cols, ground, opts), other = L.makeScenery(cols, ground, { ...opts, seed: 8 }), sparse = L.makeScenery(cols, ground, { ...opts, density: 15 });
      const key = s => s.parts.map(p => [p.id, p.rot, p.x, p.y, p.z, p.color].join()).join(';');
      ok(key(again) === key(sc) && key(other) !== key(sc), `${label}: seed 7 twice gives the same scenery, seed 8 another`);
      const n = s => Object.values(s.objects).reduce((a, b) => a + b, 0);
      ok(n(sparse) < objects, `${label}: density 15 % gives fewer objects (${n(sparse)}) than 60 % (${objects})`);
    }
  }
}
// none / empty
ok(L.makeScenery(new Set(), 0, { style: 'nature' }).parts.length === 0 && L.makeScenery(new Set([0]), 0, { style: 'none' }).parts.length === 0, 'no track or style "none": no scenery');
console.log(failed ? `\n${failed} scenery check(s) FAILED` : `\nall ${checked} scenery layouts passed`);
process.exit(failed ? 1 : 0);
