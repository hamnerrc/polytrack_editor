// Measures what upright ("painting") pixel-art blocks really look like in the game.
//
// An upright picture stands in front of the start, facing the car. Its colours depend on the sun,
// which a track can aim (sun byte: compass angle 2 × byte degrees, always ~38° high). So for every
// environment and for a sweep of sun angles PHI (degrees between the sun's compass direction and the
// picture's face normal), a wall of swatches is built with the editor's own encoder, imported into the
// real game, photographed face-on and sampled:
//   square: one block per 4 × 4-unit pixel, tipped onto its side (rotation axis 4 or 5 - they show
//           different faces of the block, so they count as different colours)
//   rows:   flat blocks stacked, each pixel 4 units wide × 1 unit tall (the block's side face)
// Writes js/pixel-palette-upright.js.
//
// Usage: node calibrate-upright.mjs [--dry]
//        PHIS=0,90 ENVS=0 CAMBACK=400 node calibrate-upright.mjs   (one photo from 400 units; checks the fog model)
import fs from 'node:fs';
import path from 'node:path';
import { launch, openTool, openGame, importTrack, gameClick, decodePng, samplePixels, OUT, UNIT_M } from './lib.mjs';

const ENVIRONMENTS = ['Summer', 'Winter', 'Desert'];
const PHIS = process.env.PHIS ? process.env.PHIS.split(',').map(Number) : [0, 15, 30, 45, 60, 75, 90, 120, 150, 180];
const ENVS = process.env.ENVS ? process.env.ENVS.split(',').map(Number) : [0, 1, 2];
const BLOCK_COLOURS = [1, 2, 3, 32, 33, 34, 35, 36, 37, 38, 39, 40];
const CANDS = [
  ...BLOCK_COLOURS.flatMap(color => [{ style: 'square', id: 29, color, axis: 4 }, { style: 'square', id: 29, color, axis: 5 }, { style: 'rows', id: 29, color, axis: 0 }]),
  ...[1, 2, 3].flatMap(color => [{ style: 'square', id: 25, color, axis: 4 }, { style: 'square', id: 25, color, axis: 5 }]),
];
// The car (start rotation 0) faces -Z; the wall's front face looks +Z, DIST units ahead.
// The game's fog: final sRGB colour mixed with the fog colour by smoothstep(0, 2000, depth). Bright
// channels can be lit past 255 and the screen clips them, so every wall is photographed twice: from
// NEAR units (under 1 % fog: precise) and from FAR units (50 % fog, which brings clipped channels back
// into range). The palette stores the fog-free surface colour (channels may exceed 255).
// CAMBACK=<units>: one extra photo from that distance only, written to out/ (checks the fog model).
const DIST = 60, BASEY = 16, COLS = 13, PITCH = 12;
const CAMBACK = +process.env.CAMBACK || 0, NEAR = 110, FAR = 1000;
const DEPTHS = CAMBACK ? [CAMBACK] : [NEAR, FAR];
const TAG = CAMBACK ? `-d${CAMBACK}` : '';
const FOG = [155, 208, 255], fogAt = d => { const t = Math.min(1, d / 2000); return t * t * (3 - 2 * t); };

/** Swatch i: 8 × 8 units (2 × 2 tipped blocks, or 2 wide × 8 high stacked rows); centre (u, v) on the face. */
function swatch(c, i) {
  const u0 = (i % COLS - (COLS - 1) / 2) * PITCH - 4, v0 = BASEY + Math.floor(i / COLS) * PITCH, pts = [];
  if (c.style === 'square') {
    for (const du of [2, 6]) for (const dv of [2, 6]) pts.push({ x: u0 + du, y: v0 + dv, z: c.axis === 4 ? -DIST - 1 : -DIST });
  } else {
    for (const du of [2, 6]) for (let dv = 0; dv < 8; dv++) pts.push({ x: u0 + du, y: v0 + dv, z: -DIST - 2 });
  }
  // sample the middle of one block (the swatch's centre is a seam between blocks)
  return { line: { id: c.id, rot: 0, axis: c.axis, color: c.color, points: pts }, u: u0 + 2, v: v0 + 2.5 };
}

const browser = await launch();
const tool = await openTool(browser);
const game = await openGame(browser);
const sw = CANDS.map(swatch);
const rows = Math.ceil(CANDS.length / COLS);
const camY = BASEY + rows * PITCH / 2, camX = -2;
const palette = {};

/** Fog-free colour of one channel from photos at each depth: the nearest photo that isn't clipped. */
function surface(k, shots) {
  for (const [d, v] of shots) if (v < 254) { const f = fogAt(d); return (v - f * FOG[k]) / (1 - f); }
  const [d] = shots.at(-1), f = fogAt(d);
  return (255 - f * FOG[k]) / (1 - f);   // still clipped: at least this bright
}

for (const env of ENVS) {
  const byPhi = [];
  for (const phi of PHIS) {
    const sun = ((Math.round((90 + phi) / 2) % 180) + 180) % 180;   // face normal +Z = compass 90°
    // start block behind the farthest camera, so the ground in between is the track's flat area (no scenery hills)
    const START_Z = Math.max(...DEPTHS) - DIST + 20;
    const lines = [{ id: 92, rot: 0, points: [{ x: 0, y: 0, z: START_Z }] }, ...sw.map(s => s.line)];
    const code = await tool.evaluate((l, n, env, sun) => encodeTrack(l, n, 'tests', env, sun), lines, `upright calibration ${env} ${phi}`, env, sun);
    await importTrack(game, code);
    await game.evaluate(() => window.__pt.scenes.clear());
    await gameClick(game, 'Play', { wait: 3000 });
    // decoded coordinates are shifted so the minimum is 0: find where the start ended up
    const shift = await game.evaluate(code => { let s = null; window.__pt.Track.fromExportString(code).trackData.forEachPart((x, y, z, id) => { if (id === 92) s = [x, y, z]; }); return s; }, code);
    shift[2] -= START_Z;
    const W = UNIT_M, at = (x, y, z) => [(x + shift[0]) * W, (y + shift[1]) * W, (z + shift[2]) * W];
    await game.bringToFront();
    await game.waitForFunction(() => { let n = 0; for (const s of window.__pt.scenes) s.traverse(o => { if (o.isPerspectiveCamera) n++; }); return n > 0; }, { timeout: 30000 });
    const shots = [];
    for (const depth of DEPTHS) {
      // farther away: zoom in by the same factor, so the swatches land on the same screen pixels
      const fov = 2 * Math.atan(Math.tan(35 * Math.PI / 180) * NEAR / depth) * 180 / Math.PI;
      const view = await game.evaluate((cam, look, fov) => {
        window.__camOverride = { cam, look, fov };
        const cams = [];
        for (const s of window.__pt.scenes) s.traverse(o => { if (o.isPerspectiveCamera) cams.push(o); });
        for (const c of cams) {
          if (c.__overridden) continue;
          c.__overridden = true;
          const orig = Object.getPrototypeOf(c).updateMatrixWorld;
          c.updateMatrixWorld = function (f) {
            const o = window.__camOverride;
            this.position.set(...o.cam); this.up.set(0, 1, 0); this.lookAt(...o.look); this.updateMatrix();
            if (Math.abs(this.fov - o.fov) > 1e-6) { this.fov = o.fov; this.updateProjectionMatrix(); }
            return orig.call(this, f);
          };
        }
        document.getElementById('ui').style.visibility = 'hidden';
        return new Promise(res => setTimeout(() => res({ w: innerWidth, h: innerHeight }), 1500));
      }, at(camX, camY, -DIST + depth), at(camX, camY, -DIST), fov);
      const file = path.join(OUT, `upright-${ENVIRONMENTS[env].toLowerCase()}-${phi}-d${depth}.png`);
      await game.screenshot({ path: file });
      const img = decodePng(fs.readFileSync(file));
      // Face-on view: project by hand. (The game has several cameras and the last one found is not
      // always the one that renders; the photo's swatch spacing matches the 70° play camera.)
      const f = (view.h / 2) / Math.tan(35 * Math.PI / 180) * depth / NEAR;
      const toScreen = (u, v) => [view.w / 2 + (u - camX) / depth * f, view.h / 2 - (v - camY) / depth * f];
      shots.push({ depth, samples: sw.map(s => samplePixels(img, ...toScreen(s.u, s.v), 5)) });
    }
    await game.evaluate(() => { document.getElementById('ui').style.visibility = ''; });
    byPhi.push(shots);
    const sp = shots[0].samples.map((p, i) => [Math.max(...shots.map(s => s.samples[i].spread)), i]).sort((a, b) => b[0] - a[0]);
    console.log(`${ENVIRONMENTS[env]} phi ${phi}° (sun byte ${sun}): noisiest swatches ${sp.slice(0, 3).map(([v, i]) => `${CANDS[i].style}/${CANDS[i].id}/c${CANDS[i].color}/a${CANDS[i].axis}: ${v}`).join(', ')}`);
  }
  palette[ENVIRONMENTS[env]] = CANDS.map((c, i) => ({
    ...c,
    rgb: byPhi.map(shots => [0, 1, 2].map(k => Math.round(surface(k, shots.map(s => [s.depth, s.samples[i].rgb[k]]))))),
    spread: Math.max(...byPhi.flatMap(shots => shots.map(s => s.samples[i].spread))),
    ...(CAMBACK ? { seen: byPhi.map(shots => shots[0].samples[i].rgb) } : {}),
  }));
  fs.writeFileSync(path.join(OUT, `upright-${ENVIRONMENTS[env].toLowerCase()}${TAG}.json`), JSON.stringify(palette[ENVIRONMENTS[env]]));
}
await browser.close();

if (!process.argv.includes('--dry') && !CAMBACK) {
  const js = `'use strict';
// GENERATED by tests/polytrack/calibrate-upright.mjs - do not edit by hand.
// Colour (sRGB × 255) of upright pixel-art blocks seen face-on without fog, per environment, for each sun
// angle in UPRIGHT_SUN_PHIS (degrees between the sun's compass direction and the picture's face normal).
// Brightly lit channels can exceed 255: the screen clips them, but fog mixes in before the clipping.
// style square: tipped block (axis 4 / 5 show different faces), one 4 × 4-unit pixel;
// style rows: flat blocks stacked, each pixel 4 units wide × 1 unit tall.
const UPRIGHT_SUN_PHIS = ${JSON.stringify(PHIS)};
const UPRIGHT_PALETTE = ${JSON.stringify(palette).replace(/\],"(Summer|Winter|Desert)"/g, '],\n"$1"').replace(/\},\{/g, '},\n {')};
`;
  fs.writeFileSync(path.resolve(OUT, '../../../js/pixel-palette-upright.js'), js);
  console.log('wrote js/pixel-palette-upright.js');
}
