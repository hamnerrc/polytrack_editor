// End-to-end test of the editor against the REAL PolyTrack game, in headless Chrome.
//
// For every scenario:
//   1. the editor's real UI generates a track code,
//   2. the game's own importer decodes it and the game's own part footprints are used to check
//      for overlapping parts, gaps, reachability of checkpoints / finish, orientation, etc.,
//   3. the code is imported through the game's Import dialog and the car is actually driven
//      (autopilot) until the game itself registers a finish.
//
// Usage: node run.mjs [filter]      e.g. node run.mjs kml
import fs from 'node:fs';
import path from 'node:path';
import { texturedBox, gltfBox } from './model-gen.mjs';
import {
  launch, openTool, openGame, setFields, toolClick, generate, kml, analyze, importTrack, drive,
  screenshot, topDownShot, samplePixels, gameThumbnail, gameClick, decodePng, sleep, OUT, UNIT_M,
  screenCamera, project, toggleSpectator, leaveSpectator, cleanShot, waitScreenRender,
} from './lib.mjs';


const toolState = tool => tool.evaluate(() => {
  const r = state.lastKML;
  return r && { blockPts: r.blockPts, start: r.lines.find(l => l.id === 92).points[0] };
});
/** Editor block coordinates → game world metres [x, z], with the decoded start part as the anchor. */
function routeFromTool(ts, a) {
  const dx = a.startPart.x - ts.start.x, dz = a.startPart.z - ts.start.z;
  return ts.blockPts.map(p => [(p.bx + dx) * UNIT_M, (p.bz + dz) * UNIT_M]);
}
const sign = v => v > 0 ? 1 : v < 0 ? -1 : 0;

/** KML scenario: generate from a path given in real-world metres [east, north]. */
function kmlScenario(name, pathM, { fields = {}, elevation = null, expect = {} } = {}) {
  return {
    name,
    async build(tool) {
      tool.elevation = elevation;
      await setFields(tool, { kmlInput: kml(pathM), kmlTrackName: name, useElevation: !!elevation, ...fields });
      const code = await generate(tool, 'Generate Circuit Code');
      this.ts = await toolState(tool);
      this.pathM = pathM;
      return code;
    },
    // the designed centre line, a hint for the bot (it plans its own line and speed)
    route(a) { return routeFromTool(this.ts, a); },
    check(a) {
      const fails = [];
      // Real-world handedness: a left turn on the map must be a left turn in the game.
      // Game world is right-handed with Y up, so viewed from above a left turn has cross(X,Z) < 0.
      const p = this.pathM, b = this.ts.blockPts;
      for (let i = 1; i < p.length - 1; i++) {
        const real = sign((p[i][0] - p[i - 1][0]) * (p[i + 1][1] - p[i][1]) - (p[i][1] - p[i - 1][1]) * (p[i + 1][0] - p[i][0]));
        if (!real || b.length !== p.length) continue;
        const game = sign((b[i].bx - b[i - 1].bx) * (b[i + 1].bz - b[i].bz) - (b[i].bz - b[i - 1].bz) * (b[i + 1].bx - b[i].bx));
        if (game !== -real) fails.push(`track is mirrored: map turns ${real > 0 ? 'left' : 'right'} at corner ${i}, game turns ${game < 0 ? 'left' : 'right'}`);
        break;
      }
      // The car must start facing along the first road segment
      const d = [b[1].bx - b[0].bx, b[1].bz - b[0].bz];
      const want = Math.abs(d[0]) > Math.abs(d[1]) ? [sign(d[0]), 0] : [0, sign(d[1])];
      if (a.startForward && (a.startForward[0] !== want[0] || a.startForward[1] !== want[1]))
        fails.push(`start faces (${a.startForward}) but the road leaves towards (${want})`);
      for (const [k, v] of Object.entries(expect)) {
        const got = k.split('.').reduce((o, key) => o?.[key], a) ?? 0;
        if (typeof v === 'function' ? !v(got) : got !== v) fails.push(`expected ${k} ${typeof v === 'function' ? v : '= ' + v}, got ${got}`);
      }
      return fails;
    },
  };
}

/**
 * Track Builder scenario: lay a recipe (or a random track) through the editor's UI, then check that
 * the game sees no overlapping parts and that the car can drive the editor's centre line to the finish.
 */
function builderScenario(name, recipe, { fields = {}, random = null, expect = {}, extra = {} } = {}) {
  return {
    name: 'builder ' + name,
    async build(tool) {
      await tool.evaluate(() => switchMode('build'));
      await setFields(tool, { buildCpEvery: 0, ...fields, buildTrackName: this.name });
      if (random) { await setFields(tool, random); await toolClick(tool, 'New random track'); }
      else if (recipe in await tool.evaluate(() => BUILD_EXAMPLES)) await setFields(tool, { buildExample: recipe });
      else await setFields(tool, { buildRecipe: recipe });
      const code = await generate(tool, 'Generate Track Code');
      this.ts = await tool.evaluate(() => ({
        path: state.build.layout.path, collisions: state.build.layout.collisions.length,
        parts: state.build.layout.parts.length + state.build.extraParts.length + (state.build.scenery?.length || 0), recipe: document.getElementById('buildRecipe').value,
        scenery: state.build.scenery?.length || 0, sceneryInfo: document.getElementById('buildSceneryInfo')?.textContent || '',
      }));
      this.code = code;
      return code;
    },
    // the designed centre line, a hint for the bot (the editor's start block is at (0, 0); the game
    // shifts coordinates so the minimum is 0)
    route(a) { return this.ts.path.map(p => [(p.x + a.startPart.x) * UNIT_M, (p.z + a.startPart.z) * UNIT_M, (p.y + a.startPart.y) * UNIT_M]); },
    check(a) {
      const fails = [];
      if (this.ts.collisions) fails.push(`the editor reports ${this.ts.collisions} collisions for its own track (${this.ts.recipe.slice(0, 80)})`);
      if (a.nParts !== this.ts.parts) fails.push(`editor laid ${this.ts.parts} parts but the game decoded ${a.nParts}`);
      if (a.startForward && (a.startForward[0] !== 0 || a.startForward[1] !== -1)) fails.push(`start faces (${a.startForward}), expected north (0,-1)`);
      for (const [k, v] of Object.entries(expect)) {
        const got = k.split('.').reduce((o, key) => o?.[key], a) ?? 0;
        if (typeof v === 'function' ? !v(got) : got !== v) fails.push(`expected ${k} ${typeof v === 'function' ? v : '= ' + v}, got ${got}`);
      }
      return fails;
    },
    ...extra,
  };
}

/** A colourful 320×240 scene (sky gradient, sun, cloud, hill, house) drawn in the browser. */
function drawTestPicture() {
        const c = document.createElement('canvas'); c.width = 320; c.height = 240;
        const g = c.getContext('2d');
        const sky = g.createLinearGradient(0, 0, 0, 150); sky.addColorStop(0, '#2a3a9a'); sky.addColorStop(1, '#8fd0ff');
        g.fillStyle = sky; g.fillRect(0, 0, 320, 150);
        g.fillStyle = '#f2e9a0'; g.beginPath(); g.arc(250, 55, 30, 0, 7); g.fill();                     // sun
        g.fillStyle = '#2f8a4a'; g.beginPath(); g.moveTo(0, 240); g.quadraticCurveTo(110, 60, 230, 240); g.fill();   // hill
        g.fillStyle = '#7a4a2a'; g.fillRect(0, 200, 320, 40);                                             // soil
        g.fillStyle = '#a02830'; g.fillRect(200, 150, 70, 50);                                            // house
        g.fillStyle = '#151515'; g.beginPath(); g.moveTo(190, 150); g.lineTo(235, 115); g.lineTo(280, 150); g.fill();
        g.fillStyle = '#7b3fa0'; g.fillRect(226, 170, 18, 30);                                            // door
        g.fillStyle = '#ffffff'; g.fillRect(30, 30, 60, 18); g.fillRect(45, 20, 40, 12);                  // cloud
        return c.toDataURL('image/png');
      }

/**
 * Flat in-game picture with the start above its centre, looked at the way a player would: play, "/"
 * (spectator camera), drag the mouse down to look straight down, Shift + Z for a second to rise above
 * the start block. Every pixel must be on screen with the colour the editor promised.
 */
async function skyView(game, a, slug) {
  const { w, h, cells, env, sky } = this.px;
  await game.evaluate(() => { window.__pt.scenes.clear(); window.__pt.renders.clear(); });
  await gameClick(game, 'Play', { wait: 3500 });
  await game.bringToFront();
  await toggleSpectator(game);
  const vp = game.viewport();
  await game.mouse.move(vp.width / 2, vp.height * 0.3);
  await game.mouse.down();
  await game.mouse.move(vp.width / 2, vp.height * 0.3 + vp.width * 0.2, { steps: 15 });   // 10 rad per window width: 2 rad, clamped at straight down
  await game.mouse.up();
  // Shift + C (C: up, in 0.6.3): a player holds it about a second (400 m/s). The camera moves per drawn
  // frame, and this software-rendered game may draw only a few a second, so hold it until it has risen.
  const y0 = (await screenCamera(game)).pos[1];
  await game.keyboard.down('ShiftLeft'); await game.keyboard.down('KeyC');
  for (const t0 = Date.now(); Date.now() - t0 < 30000 && (await screenCamera(game)).pos[1] - y0 < 0.95 * 400;) await sleep(30);
  await game.keyboard.up('KeyC'); await game.keyboard.up('ShiftLeft');
  await sleep(500);
  const { img, cam } = await cleanShot(game, path.join(OUT, `${slug}-spectator-down.png`));
  await leaveSpectator(game);   // the next scenario needs the game's menus
  const fails = [];
  if (cam.fwd[1] > -0.99) fails.push(`spectator camera is not looking straight down (forward ${cam.fwd.map(v => v.toFixed(2))})`);
  // editor coordinates → world: the start is at (2w - 2, H, 2h - 2), pixel (i, j) at (4i, 0, 4j), top face 1 unit up
  const dx = a.startPart.x - (2 * w - 2), dy = a.startPart.y - sky.H, dz = a.startPart.z - (2 * h - 2);
  const at = (x, z) => project(cam, [(x + dx) * UNIT_M, (dy + 1) * UNIT_M, (z + dz) * UNIT_M]);
  const corners = [[-2, -2], [4 * w - 2, -2], [-2, 4 * h - 2], [4 * w - 2, 4 * h - 2]].map(([x, z]) => at(x, z));
  const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
  if (Math.min(...xs) < 0 || Math.max(...xs) > cam.w || Math.min(...ys) < 0 || Math.max(...ys) > cam.h)
    fails.push(`picture not fully in view: x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, y ${Math.round(Math.min(...ys))}..${Math.round(Math.max(...ys))} of ${cam.w}×${cam.h}`);
  if (corners[0][1] > corners[2][1]) fails.push('picture is upside down on screen (its top row should be at the top)');
  const rise = cam.pos[1] / UNIT_M - (a.startPart.y + 0.47);
  // how much of the view the picture fills, scaled to the height the editor planned it to be seen from
  // (the camera moves per drawn frame, so it rarely stops exactly 400 m up)
  const fill = Math.max((Math.max(...xs) - Math.min(...xs)) / cam.w, (Math.max(...ys) - Math.min(...ys)) / cam.h);
  const above = cam.pos[1] / UNIT_M - (dy + 1), atPlan = fill * above / sky.view;
  if (atPlan < 0.8 || atPlan > 1) fails.push(`from the planned ${Math.round(sky.view * 5)} m the picture would fill ${Math.round(atPlan * 100)}% of the view (expected 80-100%)`);
  const pxSize = (Math.max(...xs) - Math.min(...xs)) / w, rad = Math.max(0, Math.floor(pxSize / 2) - 1);
  let sum = 0, bad = 0, n = 0;
  cells.forEach((c, i) => {
    if (!c || c.id === null) return;
    const [sx, sy] = at(4 * (i % w), 4 * Math.floor(i / w));
    // the start block (and the car) hide a patch in the middle: skip pixels behind them
    const startPt = at(2 * w - 2, 2 * h - 2);
    if (Math.hypot(sx - startPt[0], sy - startPt[1]) < 3.5 * cam.h / (2 * Math.tan(cam.fov * Math.PI / 360) * rise)) return;
    const got = samplePixels(img, sx, sy, rad).rgb;
    const d = Math.max(...got.map((v, k) => Math.abs(v - c.rgb[k])));
    sum += d; n++; if (d > 30) bad++;
  });
  const mean = sum / n;
  const info = `start ${Math.round(sky.H * 5)} m up, camera rose ${Math.round(rise * 5)} m above it (fills ${Math.round(fill * 100)}%, ${Math.round(atPlan * 100)}% from the planned ${Math.round(sky.view * 5)} m); picture spans x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, y ${Math.round(Math.min(...ys))}..${Math.round(Math.max(...ys))} of ${cam.w}×${cam.h}; ${env}: colour error mean ${mean.toFixed(1)}/255, ${bad}/${n} pixels off`;
  if (mean > 10 || bad > n * 0.06) fails.push(`on-screen colours differ from the editor preview (${info})`);
  if (!/spectator camera/.test(this.px.hint)) fails.push(`the editor doesn't explain how to look down (hint: "${this.px.hint}")`);
  return { info, fails };
}

const FRAME_SQUARE = 16;
/** A big picture frame: transparent inside, a 2-pixel border and solid corner and centre squares, in four colours. */
function drawFramePicture(size) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d'), b = 2, s = FRAME_SQUARE;
  g.fillStyle = '#d02020'; g.fillRect(0, 0, size, b);              // top: red
  g.fillStyle = '#2050d0'; g.fillRect(0, size - b, size, b);      // bottom: blue
  g.fillStyle = '#f0d020'; g.fillRect(0, 0, b, size);              // left: yellow
  g.fillStyle = '#20a040'; g.fillRect(size - b, 0, b, size);      // right: green
  g.fillStyle = '#ffffff';
  for (const [x, y] of [[0, 0], [size - s, 0], [0, size - s], [size - s, size - s], [(size - s) / 2, (size - s) / 2]]) g.fillRect(Math.round(x), Math.round(y), s, s);
  return c.toDataURL('image/png');
}

const scenarios = [
  builderScenario('road: straight', 'S10', { expect: { 'byName.Straight': 10, 'byName.Start': 1, 'byName.Finish': 1 } }),
  builderScenario('road: every turn size, right and left', 'S3 R1 S3 L1 S3 R2 S2 L2 S2 R3 S2 L3 S2 R4 S2 L4 S2 R5 S2 L5 S3',
    { expect: { 'byName.TurnSharp': 2, 'byName.TurnShort': 2, 'byName.TurnLong': 2, 'byName.TurnLong2': 2, 'byName.TurnLong3': 2 } }),
  builderScenario('road: hills, S-bends and checkpoints', 'S3 C U1 S2 D1 S2 U2 C S2 ZL S2 ZR D2 C S3',
    { expect: { 'checkpointOrders.length': 3, 'byName.SlopeUpLong': 6, 'byName.SlopeDownLong': 6, 'byName.TurnSLeft': 1, 'byName.TurnSRight': 1 } }),
  builderScenario('road: automatic checkpoints', 'S20 R3 S20 L3 S20', { fields: { buildCpEvery: 10 }, expect: { 'checkpointOrders.length': v => v >= 5 } }),
  builderScenario('plane: turns, hills and S-bends (width 1)', 'S4 R2 U1 S3 L1 S3 ZL S2 D1 L3 C S4', { fields: { buildStyle: 'plane', buildWidth: 1 } }),
  builderScenario('plane: turns, hills and S-bends (width 3)', 'S4 R2 U1 S3 L1 S3 ZL S2 D1 L3 C S4',
    { fields: { buildStyle: 'plane', buildWidth: 3 }, expect: { 'byName.PlaneCheckpoint': 3, 'byName.PlaneFinish': 3, 'byName.PlaneSlopeUpLong': 6 } }),
  ...['grandprix', 'switchbacks', 'spiral', 'slalom', 'coaster'].map(ex => builderScenario(`example: ${ex}`, ex, { fields: { buildCpEvery: 30 } })),
  builderScenario('random road track (seed 3)', null, { fields: { buildCpEvery: 30 }, random: { rndSeed: 3, rndLen: 150, rndCurves: 60, rndHills: 40 } }),
  builderScenario('random road track (seed 11, twisty)', null, { fields: { buildCpEvery: 30 }, random: { rndSeed: 11, rndLen: 150, rndCurves: 100, rndHills: 60 } }),
  builderScenario('random plane track (seed 5, width 2)', null,
    { fields: { buildStyle: 'plane', buildWidth: 2, buildCpEvery: 30 }, random: { rndSeed: 5, rndLen: 120, rndCurves: 60, rndHills: 40 } }),
  {
    ...builderScenario('extra blocks by name', 'S6', { expect: { 'byName.Block': 12, 'byName.SignWarning': 1 } }),
    noDrive: true, skipReach: true,
    async build(tool) {
      await tool.evaluate(() => switchMode('build'));
      await setFields(tool, { buildRecipe: 'S6', buildCpEvery: 0, buildTrackName: this.name });
      // pick blocks by their NAME, as a user would
      const pick = name => tool.evaluate(name => { const o = [...document.getElementById('exBlock').options].find(o => o.text.startsWith(name + ' ')); return o && o.value; }, name);
      await setFields(tool, { exBlock: await pick('Block'), exE: 3, exN: 1, exY: 0, exCountE: 3, exCountN: 2, exCountY: 2 });
      await toolClick(tool, '+ Add blocks');
      await setFields(tool, { exBlock: await pick('Sign Warning'), exE: -2, exN: 2, exY: 0, exCountE: 1, exCountN: 1, exCountY: 1 });
      await toolClick(tool, '+ Add blocks');
      const code = await generate(tool, 'Generate Track Code');
      this.ts = await tool.evaluate(() => ({ path: state.build.layout.path, collisions: 0, parts: state.build.layout.parts.length + state.build.extraParts.length, recipe: '' }));
      return code;
    },
  },
  {
    name: 'builder warns when the track runs into itself', noDrive: true, skipReach: true, allowOverlap: true,
    async build(tool) {
      await tool.evaluate(() => switchMode('build'));
      await setFields(tool, { buildRecipe: 'S4 R2 R2 R2 R2 S4', buildTrackName: this.name });
      this.msg = await tool.evaluate(() => document.getElementById('buildMsg').textContent);
      this.bad = await tool.evaluate(() => { document.getElementById('buildRecipe').value = 'S4 Q9'; rebuildTrack(); return document.getElementById('buildMsg').textContent; });
      await setFields(tool, { buildRecipe: 'S4 R2 R2 R2 R2 S4' });
      return generate(tool, 'Generate Track Code');
    },
    check(a) {
      const fails = [];
      if (!/runs into/.test(this.msg)) fails.push('no collision warning in the editor: ' + this.msg);
      if (!/not a piece/.test(this.bad)) fails.push('no readable error for a bad recipe: ' + this.bad);
      if (!a.overlapTiles) fails.push('the game sees no overlap, so the editor\'s collision warning was wrong');
      return fails;
    },
  },
  ...[['auto', false, 'side'], ['Summer', true, 'sky']].map(([envChoice, dither, start]) => ({
    // A colourful 32×24 scene. After import, the game is photographed from straight above and every
    // pixel's on-screen colour is compared with the colour the editor's preview promised.
    // start 'side': start beside the picture, the game's camera is moved above it by the test;
    // start 'sky': start high above the middle, seen the way a player would - spectator camera ("/"),
    // mouse dragged down to look straight down, Shift + C held for a second to rise above the start block.
    name: `pixel art, in-game view (${envChoice} environment${dither ? ', dithered' : ''}, start ${start === 'sky' ? 'above the centre, spectator camera' : 'beside it'})`, noDrive: true, skipReach: true,
    async build(tool) {
      await tool.evaluate(() => switchMode('pixel'));
      const png = path.join(OUT, 'pixel-input.png');
      const dataUrl = await tool.evaluate(drawTestPicture);
      fs.writeFileSync(png, Buffer.from(dataUrl.split(',')[1], 'base64'));
      await (await tool.$('#imgUpload')).uploadFile(png);
      await setFields(tool, { resValue: 32, pixelTarget: 'game', pixelEnv: envChoice, pixelDither: dither, gameStart: start });
      await tool.evaluate(() => { state.pixels = null; processUpload(); });   // (re)process with the fields set above
      await tool.waitForFunction(() => state.pixels, { timeout: 5000 });
      this.px = await tool.evaluate(() => ({ w: state.pixels.w, h: state.pixels.h, env: state.pixels.env, sky: skyStartLayout(state.pixels.w, state.pixels.h), hint: $('gameStartHint').textContent,
        cells: [...state.pixels.cells].map(c => c < 0 ? null : state.pixels.palette[c]) }));
      return generate(tool, 'Generate Pixel Track');
    },
    check(a) {
      const fails = [];
      const blocks = this.px.cells.filter(c => c && c.id !== null).length;
      if (a.nParts !== blocks + 1) fails.push(`expected ${blocks} blocks + 1 start, got ${a.nParts} parts`);
      const kinds = new Set(a.parts.map(p => p.id + ':' + p.color)).size;
      if (kinds < 8) fails.push(`expected a rich palette, only ${kinds} block colours used`);
      return fails;
    },
    async inGame(game, a, slug) {
      if (start === 'sky') return skyView.call(this, game, a, slug);
      // start block sits at editor (-8, -8); pixel (x, y) at editor (4x, 4y)
      const dx = a.startPart.x + 8, dz = a.startPart.z + 8, { w, h, cells, env } = this.px;
      const view = await topDownShot(game, { cxM: (dx + (w - 1) * 2) * UNIT_M, czM: (dz + (h - 1) * 2) * UNIT_M, file: `${slug}-game-topdown.png` });
      let sum = 0, worst = 0, bad = 0;
      cells.forEach((c, i) => {
        if (!c) return;
        const [sx, sy] = view.toScreen((dx + (i % w) * 4) * UNIT_M, (dz + Math.floor(i / w) * 4) * UNIT_M);
        const got = samplePixels(view.img, sx, sy, 4).rgb;
        const d = Math.max(...got.map((v, k) => Math.abs(v - c.rgb[k])));
        sum += d; worst = Math.max(worst, d); if (d > 30) bad++;
      });
      const mean = sum / cells.length;
      const info = `rendered in ${env}: mean colour error ${mean.toFixed(1)}/255, worst ${worst}, ${bad}/${cells.length} pixels off`;
      // a few pixels sit in the shadow of a neighbouring raised block, so allow a small fraction
      return { info, fails: mean > 8 || bad > cells.length * 0.05 ? [`in-game colours differ from the editor preview (${info})`] : [] };
    },
  })),
  ...[['square', 32], ['rows', 32], ['square', 128], ['square', 256, true]].map(([style, res, fogOff]) => ({
    // An upright "painting": after import the game is started and photographed from the car's own
    // spawn camera. The whole picture must be in view, above the car, and every pixel's on-screen
    // colour must match the colour the editor promised (the sun is aimed at the picture).
    // (size 128 stands ~3.5 km away, behind 17 % of the game's fog; size 256 ~5 km away, where fog
    // would cover half of it, so the editor makes it for players who turn fog off - tested that way)
    name: `pixel art, upright painting (${style === 'rows' ? 'fine rows' : 'square pixels'}${res !== 32 ? `, size ${res}, ${fogOff ? 'fog turned off in the game' : 'in the fog'}` : ''})`, noDrive: true, skipReach: true,
    gameSettings: fogOff ? { FogEnabled: 'false' } : undefined,
    async build(tool) {
      await tool.evaluate(() => switchMode('pixel'));
      const png = path.join(OUT, 'pixel-input.png');
      fs.writeFileSync(png, Buffer.from((await tool.evaluate(drawTestPicture)).split(',')[1], 'base64'));
      await (await tool.$('#imgUpload')).uploadFile(png);
      await setFields(tool, { pixelTarget: 'upright', uprightStyle: style, resValue: res, pixelEnv: 'auto', pixelDither: false });
      await tool.evaluate(() => { state.pixels = null; processUpload(); });
      await tool.waitForFunction(() => state.pixels && state.pixels.target === 'upright', { timeout: 10000 });
      const code = await generate(tool);
      this.px = await tool.evaluate(() => ({ w: state.pixels.w, h: state.pixels.h, env: state.pixels.env, phi: state.pixels.phi, sun: state.pixels.sun, style: state.pixels.style, fog: state.pixels.fog, fogOff: state.pixels.fogOff, warn: $('resWarn').hidden ? '' : $('resWarn').textContent,
        cells: [...state.pixels.cells].map(c => c < 0 ? null : state.pixels.palette[c]),
        lines: buildPixelLines().map(l => ({ id: l.id, axis: l.axis, points: l.points || Array.from({ length: l.packed.length / 3 }, (_, i) => ({ x: l.packed[3 * i], y: l.packed[3 * i + 1], z: l.packed[3 * i + 2] })) })) }));
      return code;
    },
    check(a) {
      const blocks = this.px.cells.filter(Boolean).length, fails = [];
      if (a.nParts !== blocks + 1) fails.push(`expected ${blocks} blocks + 1 start, got ${a.nParts} parts`);
      if (!!this.px.fogOff !== !!fogOff) fails.push(`editor ${this.px.fogOff ? 'made the picture for fog off' : 'kept fog on'} (fog ${Math.round(this.px.fog * 100)}%)`);
      if (fogOff && !/fog off/i.test(this.px.warn)) fails.push(`no "turn fog off" warning (warning: "${this.px.warn}")`);
      return fails;
    },
    async inGame(game, a, slug) {
      const { w, h, cells, style, lines } = this.px;
      await game.evaluate(() => { window.__pt.scenes.clear(); window.__pt.renders.clear(); });
      await gameClick(game, 'Play', { wait: 3500 });
      await game.bringToFront();
      await sleep(300);
      // the camera that last drew a scene to the screen (the game keeps several cameras), read before
      // and after the photo: the car settles on its springs after spawning, so retry until it is still
      await waitScreenRender(game);
      const camera = () => game.evaluate(() => {
        const c = [...window.__pt.renders.values()].filter(r => !r.target).sort((a, b) => b.frame - a.frame)[0].camera;
        c.updateMatrixWorld();
        document.getElementById('ui').style.visibility = 'hidden';
        return { w: innerWidth, h: innerHeight, view: [...c.matrixWorldInverse.elements], proj: [...c.projectionMatrix.elements] };
      });
      const file = path.join(OUT, `${slug}-spawn-view.png`);
      let view;
      for (let tries = 0; tries < 8; tries++) {
        const before = await camera();
        await sleep(300);
        await game.screenshot({ path: file });
        view = await camera();
        if (view.view.every((v, i) => Math.abs(v - before.view[i]) < 1e-4)) break;
      }
      await game.evaluate(() => { document.getElementById('ui').style.visibility = ''; });
      const img = decodePng(fs.readFileSync(file));
      // editor coordinates → game world: the decoded start part anchors the shift
      const start = lines.find(l => l.id === 92).points[0];
      const dx = a.startPart.x - start.x, dy = a.startPart.y - start.y, dz = a.startPart.z - start.z;
      const mul = (m, v) => [0, 1, 2, 3].map(i => m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2] + m[12 + i] * v[3]);
      const toScreen = (x, y, z) => { const c = mul(view.proj, mul(view.view, [(x + dx) * UNIT_M, (y + dy) * UNIT_M, (z + dz) * UNIT_M, 1])); return [(c[0] / c[3] + 1) / 2 * view.w, (1 - c[1] / c[3]) / 2 * view.h]; };
      // the picture's face: x from -2w to 2w, bottom = lowest pixel, z = front face
      const pts = lines.filter(l => l.id !== 92).flatMap(l => l.points.map(p => ({ ...p, axis: l.axis })));
      const ph = style === 'rows' ? 1 : 4;
      const bottom = Math.min(...pts.map(p => style === 'rows' ? p.y : p.y - 2)), top = bottom + ph * h;
      const face = Math.max(...pts.map(p => style === 'rows' ? p.z + 2 : p.axis === 4 ? p.z + 1 : p.z));
      const corners = [[-2 * w, bottom], [2 * w, bottom], [-2 * w, top], [2 * w, top]].map(([x, y]) => toScreen(x, y, face));
      const fails = [];
      const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
      if (Math.min(...xs) < 0 || Math.max(...xs) > view.w || Math.min(...ys) < 0) fails.push(`picture not fully in view: x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, top ${Math.round(Math.min(...ys))} (screen ${view.w}×${view.h})`);
      if (Math.max(...ys) > view.h * 0.6) fails.push(`picture reaches down behind the car (bottom edge at ${Math.round(Math.max(...ys))} of ${view.h})`);
      const fill = Math.max((Math.max(...xs) - Math.min(...xs)) / view.w, (Math.max(...ys) - Math.min(...ys)) / (view.h * 0.55));
      if (fill < 0.7) fails.push(`picture is too far away (fills ${Math.round(fill * 100)}% of the space it could use)`);
      // colours: centre of every pixel, from a window that stays inside the pixel on screen
      const pxW = (Math.max(...xs) - Math.min(...xs)) / w, pxH = (Math.max(...ys) - Math.min(...ys)) / h;
      const rad = Math.max(0, Math.floor(Math.min(pxW, pxH) / 2) - 1);
      let sum = 0, bad = 0, n = 0;
      cells.forEach((c, i) => {
        if (!c) return;
        const x = i % w, r = h - 1 - Math.floor(i / w);
        const [sx, sy] = toScreen(-2 * w + 4 * x + 2, bottom + ph * r + ph / 2, face);
        const got = samplePixels(img, sx, sy, rad).rgb;
        const d = Math.max(...got.map((v, k) => Math.abs(v - c.rgb[k])));
        sum += d; n++; if (d > 30) bad++;
      });
      const mean = sum / n;
      const info = `${this.px.env}, sun ${this.px.phi}° off the face (byte ${this.px.sun}), ${this.px.fogOff ? `made for fog off (would be ${Math.round(this.px.fog * 100)}% fogged)` : `fog ${Math.round(this.px.fog * 100)}%`}; picture spans x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, y ${Math.round(Math.min(...ys))}..${Math.round(Math.max(...ys))} of ${view.w}×${view.h}; colour error mean ${mean.toFixed(1)}/255, ${bad}/${n} pixels off`;
      if (mean > 10 || bad > n * 0.06) fails.push(`on-screen colours differ from the editor preview (${info})`);
      return { info, fails };
    },
  })),
  {
    // An upright painting bigger than the screen (size 450): it stands as far away as it can while its
    // farthest corner stays inside the game's view distance. Looked at the way a player would: the
    // spectator camera ("/") from the spawn, turned to each corner square and the centre - all drawn,
    // in the promised colours. (A frame picture, transparent inside, keeps it to ~5k blocks.)
    name: 'pixel art, upright painting (size 450, bigger than the screen: looked around with the spectator camera, fog off)', noDrive: true, skipReach: true,
    gameSettings: { FogEnabled: 'false' },
    async build(tool) {
      await tool.evaluate(() => switchMode('pixel'));
      const png = path.join(OUT, 'pixel-frame-450.png');
      await tool.evaluate(`var FRAME_SQUARE = ${FRAME_SQUARE}`);
      fs.writeFileSync(png, Buffer.from((await tool.evaluate(drawFramePicture, 450)).split(',')[1], 'base64'));
      await (await tool.$('#imgUpload')).uploadFile(png);
      await setFields(tool, { pixelTarget: 'upright', uprightStyle: 'square', resValue: 450, pixelEnv: 'Summer', pixelDither: false });
      await tool.evaluate(() => { state.pixels = null; processUpload(); });
      await tool.waitForFunction(() => state.pixels && state.pixels.target === 'upright' && state.pixels.w === 450, { timeout: 30000 });
      const code = await generate(tool);
      this.px = await tool.evaluate(() => {
        const px = state.pixels, cells = {};
        px.cells.forEach((c, i) => { if (c >= 0 && px.palette[c].id !== null) cells[i] = px.palette[c].rgb; });
        const lines = buildPixelLines(), pts = [];
        for (const l of lines) if (l.id !== 92) for (let i = 0; i < l.packed.length; i += 3) pts.push([l.packed[i + 1], l.packed[i + 2], l.axis]);
        return { w: px.w, h: px.h, lookAround: px.lookAround, fogOff: px.fogOff, warn: $('resWarn').hidden ? '' : $('resWarn').textContent, cells,
          start: lines.find(l => l.id === 92).points[0], bottom: Math.min(...pts.map(p => p[0] - 2)), face: Math.max(...pts.map(p => p[2] === 4 ? p[1] + 1 : p[1])) };
      });
      return code;
    },
    check(a) {
      const fails = [], blocks = Object.keys(this.px.cells).length;
      if (a.nParts !== blocks + 1) fails.push(`expected ${blocks} blocks + 1 start, got ${a.nParts} parts`);
      if (!this.px.lookAround) fails.push('the editor did not lay it out as bigger than the screen');
      if (!/spectator camera/.test(this.px.warn)) fails.push(`the warning doesn't explain looking around (warning: "${this.px.warn}")`);
      return fails;
    },
    async inGame(game, a, slug) {
      const { w, h, cells, start, bottom, face } = this.px;
      await game.evaluate(() => { window.__pt.scenes.clear(); window.__pt.renders.clear(); });
      await gameClick(game, 'Play', { wait: 3500 });
      await game.bringToFront();
      await toggleSpectator(game);
      // as the editor says: hold W for about a second (50 m/s) to move off the start block (it hides the
      // bottom of the picture). The camera moves per drawn frame: hold it until it has gone 40 m.
      const z0 = (await screenCamera(game)).pos[2];
      await game.keyboard.down('KeyW');
      for (const t0 = Date.now(); Date.now() - t0 < 30000 && z0 - (await screenCamera(game)).pos[2] < 40;) await sleep(30);
      await game.keyboard.up('KeyW'); await sleep(300);
      const d = [a.startPart.x - start.x, a.startPart.y - start.y, a.startPart.z - start.z];
      // pixel (column x, row r from the bottom) → world metres, on the picture's front face
      const world = (x, r) => [(-2 * w + 4 * x + 2 + d[0]) * UNIT_M, (bottom + 4 * r + 2 + d[1]) * UNIT_M, (face + d[2]) * UNIT_M];
      const S = FRAME_SQUARE, targets = { 'top left': [0, h - S], 'top right': [w - S, h - S], 'bottom left': [0, 0], 'bottom right': [w - S, 0], centre: [Math.round((w - S) / 2), Math.round((h - S) / 2)] };
      const fails = [], notes = [];
      let far = 0;
      // look at the middle of a square (6 × 6 pixels well inside it): mean on-screen colour vs promised.
      // Far away a pixel is about one screen pixel and the block texture shimmers, so compare averages.
      const look = async (name, [x0, r0]) => {
        const aim = world(x0 + S / 2, r0 + S / 2);
        await game.evaluate(p => {
          const c = [...window.__pt.renders.values()].filter(r => !r.target).sort((a, b) => b.frame - a.frame)[0].camera;
          c.lookAt(p[0], p[1], p[2]);
        }, aim);
        await sleep(500);
        const { img, cam } = await cleanShot(game, path.join(OUT, `${slug}-look-${name.replace(/ /g, '-')}.png`));
        far = cam.far;
        const got = [0, 0, 0], want = [0, 0, 0];
        let n = 0;
        for (let x = x0 + S / 2 - 3; x < x0 + S / 2 + 3; x++) for (let r = r0 + S / 2 - 3; r < r0 + S / 2 + 3; r++) {
          const rgb = cells[(h - 1 - r) * w + x];
          if (!rgb) continue;
          const [sx, sy] = project(cam, world(x, r));
          const g = samplePixels(img, sx, sy, 1).rgb;
          for (let k = 0; k < 3; k++) { got[k] += g[k]; want[k] += rgb[k]; }
          n++;
        }
        const err = n ? Math.max(...got.map((v, k) => Math.abs(v - want[k]) / n)) : Infinity;
        return { dist: Math.hypot(aim[0] - cam.pos[0], aim[1] - cam.pos[1], aim[2] - cam.pos[2]), err, got: got.map(v => Math.round(v / n)) };
      };
      for (const [name, at] of Object.entries(targets)) {
        const { dist, err, got } = await look(name, at);
        notes.push(`${name} ${Math.round(dist)} m: error ${err.toFixed(1)}`);
        // drawn: white-ish (the sky behind is ~200 off). At ~1 screen pixel per block the block texture's darker
        // speckles are not filtered away, so the average of a white square comes out up to ~45 below white.
        if (err > 50) fails.push(`${name} of the picture not drawn as promised when the spectator camera looks at it (${Math.round(dist)} m away; mean colour ${got}, ${err.toFixed(0)}/255 off)`);
        if (name !== 'centre' && dist > far) fails.push(`${name} is ${Math.round(dist)} m away, past the camera's ${far} m view distance`);
        if (name.startsWith('top') && dist < 0.9 * far) fails.push(`${name} is only ${Math.round(dist)} m away: the picture could stand farther back`);
      }
      // control: 800 m farther back the top corners are out of range, so the test can tell drawn from not drawn
      await game.evaluate(() => { const c = [...window.__pt.renders.values()].filter(r => !r.target).sort((a, b) => b.frame - a.frame)[0].camera; c.position.z += 800; });
      const ctl = await look('top right from 800 m back', targets['top right']);
      notes.push(`control: top right from 800 m back (${Math.round(ctl.dist)} m) error ${ctl.err.toFixed(1)}`);
      // (drawn squares that far come out up to ~45 off white; the sky behind is blue, or a white cloud ~90 off)
      if (ctl.dist > far && ctl.err <= 65) fails.push(`control failed: the top right corner still looks drawn from ${Math.round(ctl.dist)} m, past the view distance - the test can't tell`);
      return { info: `view distance ${far} m; ${notes.join('; ')}`, fails };
    },
  },
  ...[['auto', false, 48], ['Desert', true, 48], ['auto', false, 'max']].map(([envChoice, dither, res]) => ({
    // Pixel art for the game's MAP PREVIEW (the picture on a track's page). The editor's prediction is
    // compared pixel-for-pixel with the preview the game itself draws for the generated track.
    name: `pixel art, map preview (${envChoice} environment${dither ? ', dithered' : ''}${res === 'max' ? ', largest useful size' : ''})`, noDrive: true, skipReach: true, noStart: true,
    async build(tool) {
      await tool.evaluate(() => switchMode('pixel'));
      const png = path.join(OUT, 'pixel-input.png');
      fs.writeFileSync(png, Buffer.from((await tool.evaluate(drawTestPicture)).split(',')[1], 'base64'));
      await (await tool.$('#imgUpload')).uploadFile(png);
      await setFields(tool, { pixelTarget: 'preview', resValue: res === 'max' ? await tool.evaluate(() => previewUsefulRes()) : res, pixelEnv: envChoice, pixelDither: dither, pixelOptimizeSec: 2 });
      await tool.evaluate(() => { state.pixels = null; processUpload(); });   // (re)process with the fields set above
      await tool.waitForFunction(() => state.pixels && state.pixels.planInfo && !state.pixels.optimizing, { timeout: 180000 });
      this.px = await tool.evaluate(() => ({ w: state.pixels.w, h: state.pixels.h, env: state.pixels.env, parts: state.pixels.planInfo.size, lb: state.pixels.planInfo.lb, proven: state.pixels.planInfo.proven,
        cells: [...state.pixels.cells].map(c => c < 0 ? null : state.pixels.palette[c]) }));
      const code = await generate(tool, 'Generate Pixel Track');
      this.code = code;
      return code;
    },
    check(a) {
      const fails = [];
      const used = new Set(this.px.cells.filter(Boolean).map(c => String(c.id))).size;
      if (used < 4) fails.push(`expected at least 4 of the 5 preview colours to be used, got ${used}`);
      // one part paints many preview pixels: far fewer parts than pixels (dithering scatters single pixels)
      const pixels = this.px.cells.filter(c => c && c.id !== null).length, want = dither ? 2 : 4;
      if (a.nParts !== this.px.parts) fails.push(`editor planned ${this.px.parts} parts, the game decoded ${a.nParts}`);
      if (pixels / a.nParts < want) fails.push(`only ${(pixels / a.nParts).toFixed(2)} pixels per part (expected >= ${want})`);
      if (!(this.px.lb > 0 && this.px.lb <= a.nParts)) fails.push(`bad proven minimum ${this.px.lb} for ${a.nParts} parts`);
      this.ratioInfo = `${pixels} pixels painted by ${a.nParts} parts (${(pixels / a.nParts).toFixed(2)} per part; proven minimum ${this.px.lb}${this.px.proven ? ', optimal' : ''})`;
      return fails;
    },
    async inGame(game) {
      const { w, h, cells, env } = this.px;
      const thumb = await gameThumbnail(game, this.code);
      // the game crops its preview to the blocks' bounding box
      const filled = cells.map((c, i) => c && c.id !== null ? i : -1).filter(i => i >= 0);
      const minX = filled.reduce((m, i) => Math.min(m, i % w), w), minY = filled.reduce((m, i) => Math.min(m, Math.floor(i / w)), h);
      let wrong = 0;
      for (let y = 0; y < thumb.h; y++) for (let x = 0; x < thumb.w; x++) {
        const c = cells[(y + minY) * w + (x + minX)], o = (y * thumb.w + x) * 4;
        const empty = !c || c.id === null;
        if (empty ? thumb.data[o + 3] !== 0 : (thumb.data[o + 3] !== 255 || c.rgb.some((v, k) => v !== thumb.data[o + k]))) wrong++;
      }
      const info = `game preview ${thumb.w}×${thumb.h} (${env}): ${wrong} of ${thumb.w * thumb.h} pixels differ from the editor's preview; ${this.ratioInfo}`;
      return { info, fails: wrong ? [info] : [] };
    },
  })),
  kmlScenario('kml straight north', [[0, 0], [0, 400]], { expect: { 'byName.Plane': v => v <= 22 } }),
  kmlScenario('kml straight east', [[0, 0], [400, 0]]),
  kmlScenario('kml L-turn (left on the map)', [[0, 0], [300, 0], [300, 300]], { expect: { 'checkpointOrders.length': v => v >= 1 } }),
  kmlScenario('kml circuit with diagonals', [[0, 0], [300, 0], [500, 200], [500, 500], [200, 600], [0, 400], [0, 60]],
    { expect: { 'checkpointOrders.length': v => v >= 4 } }),
  kmlScenario('kml circuit, road width 3', [[0, 0], [300, 0], [300, 300], [0, 300], [0, 60]], { fields: { roadWidth: 3 } }),
  kmlScenario('kml elevation: climb then descend around a corner', [[0, 0], [400, 0], [400, 400]],
    { elevation: (e, n) => 40 * Math.min(1, e / 400) * (1 - Math.max(0, n) / 400),
      expect: { 'byName.PlaneSlopeUpLong': v => v >= 2, 'byName.PlaneSlopeDownLong': v => v >= 2 } }),
  kmlScenario('kml elevation: hill in the middle of a straight road', [[0, 0], [800, 0]],
    { elevation: e => 20 * Math.max(0, 1 - Math.abs(e - 400) / 200),
      expect: { 'byName.PlaneSlopeUpLong': v => v >= 2 } }),
  modelScenario('3D model: colour STL box, front view from the spawn', { size: 12, colourStyle: 'viscam' }),
  modelScenario('3D model: plain STL box spun 30 degrees, one colour', { size: 10, colourStyle: null, spin: 30, colour: 36 }),
  modelScenario('3D model: textured GLB box, front half teal and half red from the spawn', { size: 12, textured: true }),
  modelScenario('3D model: colour STL box from Blocks only', { size: 12, colourStyle: 'viscam', shapes: 'blocks' }),
  modelScenario('3D model: sphere from all shapes, one colour', { size: 10, sphere: true, colour: 33 }),
  sceneryScenario('nature, Summer', 'grandprix', { buildScenery: 'nature', buildEnv: '0', buildSceneryDensity: 50 }),
  sceneryScenario('nature, Winter, open platform', 'S4 R2 U1 S3 L1 S3 ZL S2 D1 L3 C S4', { buildScenery: 'nature', buildEnv: '1', buildSceneryDensity: 60, buildStyle: 'plane', buildWidth: 2 }),
  sceneryScenario('nature, Desert', 'switchbacks', { buildScenery: 'nature', buildEnv: '2', buildSceneryDensity: 60 }),
  sceneryScenario('city', 'S8 R3 S6 L2 U1 S6 D1 R2 S10', { buildScenery: 'city', buildEnv: '0', buildSceneryDensity: 60, buildScenerySpread: 8 }),
  editorScenario('map preview, painting and model on a hilly road', { recipe: 'S3 C U1 S2 D1 S2 U2 C S2 ZL S2 ZR D2 C S3' }, { preview: true, painting: true, model: true }),
  editorScenario('painting for a start facing east (KML)', { kind: 'kml', path: [[0, 0], [400, 0]] }, { painting: true }),
];

/**
 * A box (2 × 1.2 × 1 file units, Z up like a 3D-printing file) with each face in a block colour, as a
 * binary STL (VisCAM / SolidView colours, or none). Faces: +x green, -x purple, top sand, bottom
 * black, front (towards the car, file -y) teal, back dark red.
 */
function boxSTL(colourStyle) {
  const S = [2, 1, 1.2];   // file x, y, z (z up)
  const faces = [[0, 1, [54, 140, 85]], [0, 0, [113, 59, 156]], [2, 1, [231, 213, 159]], [2, 0, [25, 29, 34]], [1, 0, [45, 148, 173]], [1, 1, [102, 41, 48]]];
  const tris = [];
  for (const [a, side, rgb] of faces) {
    const u = (a + 1) % 3, w = (a + 2) % 3;
    const P = (pu, pw) => { const p = [0, 0, 0]; p[a] = side * S[a]; p[u] = pu * S[u]; p[w] = pw * S[w]; return p; };
    tris.push([...P(0, 0), ...P(1, 0), ...P(1, 1), rgb], [...P(0, 0), ...P(1, 1), ...P(0, 1), rgb]);
  }
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => {
    const o = 84 + i * 50;
    for (let k = 0; k < 9; k++) buf.writeFloatLE(t[k], o + 12 + k * 4);
    const c = t[9].map(v => Math.round(v * 31 / 255));
    buf.writeUInt16LE(colourStyle === 'viscam' ? 0x8000 | c[0] << 10 | c[1] << 5 | c[2] : 0, o + 48);
  });
  return { buf, front: [45, 148, 173] };
}

/** A sphere (file z up), 48 × 24 facets, no colours. */
function sphereSTL() {
  const tris = [], N = 24, M = 48, P = (i, j) => { const th = Math.PI * i / N, ph = 2 * Math.PI * j / M; return [Math.sin(th) * Math.cos(ph), Math.sin(th) * Math.sin(ph), Math.cos(th)]; };
  for (let i = 0; i < N; i++) for (let j = 0; j < M; j++) {
    const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
    tris.push([...a, ...b, ...c], [...a, ...c, ...d]);
  }
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => { for (let k = 0; k < 9; k++) buf.writeFloatLE(t[k], 84 + i * 50 + 12 + k * 4); });
  return buf;
}

/** The same box as glTF (y up), coloured by a texture; its front (+z) is teal on the left, dark red on the right. */
function texturedGLB() {
  const TEAL = [45, 148, 173], RED = [102, 41, 48];
  const box = texturedBox([2, 1.2, 1], { '+x': [54, 140, 85], '-x': [113, 59, 156], '+y': [231, 213, 159], '-y': [25, 29, 34], '+z': [TEAL, RED], '-z': [41, 54, 132] });
  return { files: gltfBox(box, { name: 'model-box-textured' }), frontAt: f => f < 0.5 ? TEAL : RED };
}

/**
 * 3D model scenario: a generated STL (or textured GLB) loaded through the editor's file input, built from blocks; the
 * game must decode the same blocks in the same colours, and from the spawn the car must look at the
 * model's front face: fully in view, in the front face's colour.
 */
function modelScenario(name, { size, colourStyle, spin = 0, colour = null, textured = false, shapes = 'fit', sphere = false }) {
  return {
    name, noDrive: true, skipReach: true, allowOverlap: true,   // (parts may overlap: "block mixing")
    async build(tool) {
      await tool.evaluate(() => switchMode('model'));
      let paths;
      if (textured) {
        const { files, frontAt } = texturedGLB();
        this.frontAt = frontAt;
        paths = Object.entries(files).map(([n, b]) => { const f = path.join(OUT, n); fs.writeFileSync(f, b); return f; });
      } else if (sphere) {
        paths = [path.join(OUT, 'model-sphere.stl')];
        fs.writeFileSync(paths[0], sphereSTL());
      } else {
        const { buf, front } = boxSTL(colourStyle);
        this.frontAt = () => front;
        paths = [path.join(OUT, `model-box-${colourStyle || 'plain'}.stl`)];
        fs.writeFileSync(paths[0], buf);
      }
      await (await tool.$('#modelUpload')).uploadFile(...paths);
      await tool.waitForFunction(() => modelState.mesh && modelState.vox, { timeout: 120000 });
      await setFields(tool, { modelSizeValue: size, modelEnv: 'Summer', modelShapes: shapes });
      if (spin) await tool.evaluate(s => { $('modelSpin').value = s; $('modelSpin').dispatchEvent(new Event('input')); }, spin);
      if (colour) await tool.evaluate(c => { modelState.blockColour = c; renderModelColourPick(); finishModel(); }, colour);
      // (rebuilt 150 ms after the last change, in a worker)
      await tool.waitForFunction(s => modelState.vox && !modelState.pending && !modelState.workerBusy && modelState.layout.side === s
        && modelState.voxKey === modelKey(modelState.layout), { timeout: 120000, polling: 100 }, size);
      const code = await generate(tool);
      this.m = await tool.evaluate(() => {
        const { vox, layout: L, colours: c } = modelState, counts = {};
        c.palette.forEach((p, i) => { if (c.counts[i]) counts[p.color] = c.counts[i]; });
        // every part as the editor wrote it: id, turn, colour and place
        const keys = [];
        for (const l of buildModelLines()) if (l.packed) for (let i = 0; i < l.packed.length; i += 3)
          keys.push([l.id, l.rot, l.axis || 0, l.color, l.packed[i], l.packed[i + 1], l.packed[i + 2]].join());
        return { n: vox.n, fit: !!vox.fit, counts, keys: keys.sort(), L: { nx: L.nx, ny: L.ny, nz: L.nz, ox: L.ox, oz: L.oz, D: L.D }, fromFile: $('modelColours').value === 'file',
          info: $('modelInfo').textContent, warn: $('modelWarn').hidden ? '' : $('modelWarn').textContent };
      });
      return code;
    },
    check(a) {
      const fails = [], m = this.m;
      if (a.nParts !== m.n + 1) fails.push(`expected ${m.n} parts + 1 start, got ${a.nParts} parts`);
      if (!m.fit) fails.push('built from flat Blocks on the block grid, not fitted to the unit');
      const got = {}, kinds = {};
      for (const p of a.parts) if (p.start == null) { got[p.color] = (got[p.color] || 0) + 1; kinds[p.name] = (kinds[p.name] || 0) + 1; }
      if (JSON.stringify(Object.entries(got).sort()) !== JSON.stringify(Object.entries(m.counts).sort())) fails.push(`colours in the game ${JSON.stringify(got)} ≠ editor ${JSON.stringify(m.counts)}`);
      // the same parts, turned the same way, in the same places (the start shifts the whole track)
      const s = a.startPart, keys = a.parts.filter(p => p.start == null).map(p => [p.id, p.rot, p.axis, p.color, p.x - s.x, p.y - s.y, p.z - s.z].join()).sort();
      const diff = keys.filter((k, i) => k !== m.keys[i]);
      if (diff.length) fails.push(`${diff.length} parts differ from the editor's (e.g. game ${diff[0]} vs editor ${m.keys[keys.indexOf(diff[0])]})`);
      if (shapes === 'blocks' && Object.keys(kinds).some(k => k !== 'Block')) fails.push(`Blocks only used ${JSON.stringify(kinds)}`);
      if (shapes === 'fit' && sphere && Object.keys(kinds).length < 2) fails.push(`a sphere from all shapes used only ${JSON.stringify(kinds)}`);
      this.kinds = kinds;
      if ((colourStyle || textured) && !m.fromFile) fails.push(`the file's colours were not used (${m.info})`);
      if (textured && !/texture/.test(m.info)) fails.push(`the texture was not read (${m.info})`);
      if (!colourStyle && !textured && (Object.keys(got).length !== 1 || !got[colour])) fails.push(`expected only block colour ${colour}, got ${JSON.stringify(got)}`);
      return fails;
    },
    async inGame(game, a, slug) {
      const { L } = this.m;
      await game.evaluate(() => { window.__pt.scenes.clear(); window.__pt.renders.clear(); });
      await gameClick(game, 'Play', { wait: 3500 });
      await game.bringToFront();
      await sleep(300);
      const { img, cam } = await cleanShot(game, path.join(OUT, `${slug}-spawn-view.png`));
      // editor units → game metres: the decoded start part anchors the shift (the editor's start is at 0, 0, 0)
      const W = (x, y, z) => project(cam, [(x + a.startPart.x) * UNIT_M, (y + a.startPart.y) * UNIT_M, (z + a.startPart.z) * UNIT_M]);
      const x0 = L.ox, x1 = L.ox + 4 * L.nx, zf = L.oz + 4 * L.nz, top = L.ny;
      const corners = [[x0, 0], [x1, 0], [x0, top], [x1, top]].map(([x, y]) => W(x, y, zf));
      const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]), fails = [];
      if (Math.min(...xs) < 0 || Math.max(...xs) > cam.w || Math.min(...ys) < 0) fails.push(`model not fully in view: x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, top ${Math.round(Math.min(...ys))} (screen ${cam.w}×${cam.h})`);
      const fill = Math.max((Math.max(...xs) - Math.min(...xs)) / cam.w, (Math.max(...ys) - Math.min(...ys)) / (cam.h / 2));
      if (fill < 0.45) fails.push(`model looks small from the spawn (fills ${Math.round(fill * 100)}% of the space above the horizon)`);
      // the front face (inner 60 %, on a 5 × 5 grid): nearest block colour must be the face's
      const pal = [[68, 80, 93], [171, 201, 236], [231, 213, 159], [25, 29, 34], [102, 41, 48], [161, 115, 76], [186, 200, 80], [54, 140, 85], [45, 148, 173], [41, 54, 132], [113, 59, 156], [61, 53, 43], [68, 128, 99], [155, 208, 255]];
      const wantAt = colourStyle || textured ? this.frontAt : () => pal[[1, 2, 3, 32, 33, 34, 35, 36, 37, 38, 39, 40].indexOf(colour)];
      let ok = 0, n = 0;
      const seen = [];
      for (let u = 0; u < 5; u++) for (let v = 0; v < 5; v++) {
        const fx = 0.2 + 0.15 * u, want = wantAt(fx);
        if (textured && Math.abs(fx - 0.5) < 0.1) continue;   // (the seam between the texture's two halves)
        const x = x0 + (x1 - x0) * fx, y = top * (0.2 + 0.15 * v);
        // spun: sample the face that is turned towards the car less strictly (any point of the model)
        const [sx, sy] = W(x, y, spin ? L.oz + 2 * L.nz : zf);
        const rgb = samplePixels(img, sx, sy, 2).rgb;
        // nearest block colour at any brightness (a face away from the sun is a darker shade of its colour)
        const near = pal.reduce((b, p) => {
          const k = Math.max(0.25, Math.min(1.3, p.reduce((s, c, i) => s + c * rgb[i], 0) / (p.reduce((s, c) => s + c * c, 0) || 1)));
          const d = p.reduce((s, c, i) => s + (c * k - rgb[i]) ** 2, 0);
          return d < b.d ? { d, p } : b;
        }, { d: Infinity }).p;
        n++; if (near.join() === want.join()) ok++;
        if (seen.length < 4 && (!textured || v === 2)) seen.push(rgb.join(','));
      }
      const info = `${this.m.n} ${this.m.fit ? 'parts ' + JSON.stringify(this.kinds) : 'blocks'}, ${L.nx} × ${L.nz} × ${L.ny} layers, start ${L.D} units in front; front face spans x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, y ${Math.round(Math.min(...ys))}..${Math.round(Math.max(...ys))} of ${cam.w}×${cam.h}; ${ok}/${n} samples in the face colour${textured ? ' (left half teal, right half dark red)' : ''} (e.g. ${seen.join(' | ')})`;
      if (ok < n * 0.8) fails.push(`the model's front doesn't show its colour from the spawn (${info})`);
      return { info, fails };
    },
  };
}

// ── Scenery ─────────────────────────────────────────────────────────────────
/**
 * Track Builder scenery: the game decodes the track plus every scenery block; none of them (by the game's own
 * footprints) comes within 6 units of a column the track uses, at any height; they do not overlap each other
 * (the runner's own check); and the bot still drives the track to the finish.
 */
function sceneryScenario(name, recipe, fields) {
  const SCENERY_IDS = [29, 53, 71, 73];
  return builderScenario('scenery: ' + name, recipe, {
    fields,
    expect: { 'byName.Block': v => v > 50 },
    extra: {
      // (scenery stands apart from the road: exactly its blocks may be unconnected, every track part must be)
      looseParts() { return this.ts.scenery; },
      async inGame(game, a) {
        const fails = [], ts = this.ts;
        const r = await game.evaluate((code, ids) => {
          const { Track, partConfig } = window.__pt, scen = new Set(ids), track = new Set(), cols = [];
          let n = 0;
          Track.fromExportString(code).trackData.forEachPart((x, y, z, id, rot, axis) => {
            const isScen = scen.has(id);
            if (isScen) n++;
            partConfig(id).tiles.rotated(rot, axis).forEach((tx, ty, tz) => { if (isScen) cols.push([x + tx, z + tz]); else track.add((x + tx) * 65536 + z + tz); });
          });
          let close = 0, nearest = Infinity;
          for (const [x, z] of cols) for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++)
            if (track.has((x + dx) * 65536 + z + dz)) { const d = Math.max(Math.abs(dx), Math.abs(dz)); if (d < nearest) nearest = d; if (d <= 6) close++; }
          return { n, close, nearest: nearest === Infinity ? 99 : nearest };
        }, this.code, SCENERY_IDS);
        if (r.n !== ts.scenery) fails.push(`the builder made ${ts.scenery} scenery blocks, the game decoded ${r.n}`);
        if (r.close) fails.push(`${r.close} scenery tiles are within 6 units of the track`);
        return { info: `${ts.sceneryInfo} Nearest to the track: ${r.nearest > 8 ? 'more than 8' : r.nearest} units`, fails };
      },
    },
  });
}

// ── Track editor ────────────────────────────────────────────────────────────
/**
 * Track Editor: a track made with this site (Track Builder or KML) is loaded into the editor by its code,
 * pictures and a model are added, and the result goes to the game: decoded with the same parts plus the
 * added ones, none of them on the track's own tiles (the game's footprints), the checkpoint orders and the
 * start unchanged; the map preview exactly as the editor predicts; the painting in view from the spawn in
 * its colours; and the bot still drives it to the finish.
 */
function editorScenario(name, base, { preview = false, painting = false, model = false } = {}) {
  const full = 'track editor: ' + name, b = base.kind === 'kml' ? kmlScenario(full, base.path) : builderScenario(full, base.recipe);
  return {
    name: full, skipReach: true, allowOverlap: true,   // (sky parts reach nothing; a model's parts overlap each other)
    async build(tool) {
      this.tool = tool;
      if (base.kind === 'kml') await tool.evaluate(() => switchMode('kml'));
      this.baseCode = await b.build.call(this, tool);
      if (model) {
        await tool.evaluate(() => switchMode('model'));
        const f = path.join(OUT, 'model-box-editor.stl');
        fs.writeFileSync(f, boxSTL('viscam').buf);
        await (await tool.$('#modelUpload')).uploadFile(f);
        await tool.waitForFunction(() => modelState.mesh && modelState.vox, { timeout: 120000 });
        await setFields(tool, { modelSizeValue: 4, modelEnv: 'Summer' });
        await tool.waitForFunction(() => modelState.vox && !modelState.pending && !modelState.workerBusy && modelState.layout.side === 4 && modelState.voxKey === modelKey(modelState.layout), { timeout: 120000, polling: 100 });
      }
      await tool.evaluate(() => switchMode('edit'));
      await tool.evaluate(code => { $('editCode').value = code; return editLoadCode(code); }, this.baseCode);
      const png = path.join(OUT, 'pixel-input.png');
      fs.writeFileSync(png, Buffer.from((await tool.evaluate(drawTestPicture)).split(',')[1], 'base64'));
      const add = async (input, type) => {
        await (await tool.$(input)).uploadFile(png);
        await tool.waitForFunction(t => EDIT.items.some(i => i.type === t), { timeout: 60000 }, type);
      };
      if (preview) await add('#editAddPreview', 'preview');
      if (painting) await add('#editAddPainting', 'painting');
      if (model) await tool.evaluate(() => editAddModel());
      // (the track's name as the scenario's: the game lists it so, and refuses a second track of one name)
      await tool.evaluate(n => { $('editTrackName').value = n; }, this.name);
      const code = await generate(tool);
      this.code = code;
      this.e = await tool.evaluate(() => {
        const th = editThumbnail(editAllLines(), EDIT.track.environment);
        const p = EDIT.items.find(i => i.type === 'painting');
        return {
          trackParts: EDIT.track.parts.length, cpOrders: EDIT.track.cpOrders, start: EDIT.track.start, sun: EDIT.sun,
          items: EDIT.items.map(i => ({ type: i.type, parts: i.lines.reduce((n, l) => n + (l.packed ? l.packed.length / 3 : l.points.length), 0), clash: editClashes(i), note: (EDIT.sel = EDIT.items.indexOf(i), editRenderSelected(), $('editItemNote').textContent) })),
          thumb: { w: th.w, h: th.h, data: [...th.data] },
          painting: p && { w: p.w, h: p.h, pixels: p.pixels, phi: p.px.phi, fog: p.fog, raised: p.spot.raised, back: p.spot.back, dist: p.spot.dist },
          // the editor's footprints of every part, every turn (to compare with the game's)
          tiles: PART_CATALOG.map(c => [c.id, [0, 1, 2, 3, 4, 5].map(a => [0, 1, 2, 3].map(r => Array.from(editPartTiles(c.id, r, a)).join()))]),
        };
      });
      return code;
    },
    // the base track's centre line (the decoded start part anchors it, as for the base scenarios)
    route(a) {
      return base.kind === 'kml' ? routeFromTool(this.ts, a)
        : this.ts.path.map(p => [(p.x + a.startPart.x) * UNIT_M, (p.z + a.startPart.z) * UNIT_M, (p.y + a.startPart.y) * UNIT_M]);
    },
    check(a) {
      const fails = [], e = this.e, added = e.items.reduce((n, i) => n + i.parts, 0);
      if (a.nParts !== e.trackParts + added) fails.push(`the track's ${e.trackParts} parts + ${added} added = ${e.trackParts + added}, the game decoded ${a.nParts}`);
      const orders = [...new Set(a.checkpointOrders)].sort((x, y) => x - y);
      if (orders.join() !== e.cpOrders.join()) fails.push(`checkpoint orders changed: ${e.cpOrders} → ${orders}`);
      for (const i of e.items) if (i.clash) fails.push(`the editor reports ${i.clash} parts of the ${i.type} on the track`);
      return fails;
    },
    async inGame(game, a, slug) {
      const fails = [], notes = [], e = this.e;
      // 0. the game's own export of the edited track (PolyTrack2) reads back in the editor part for part
      const exp = await game.evaluate(code => {
        const r = window.__pt.Track.fromExportString(code), parts = [];
        r.trackData.forEachPart((x, y, z, id, rot, axis, color, cp, start) => parts.push({ id, x, y, z, rot, axis, color, cp, start }));
        return { code: r.trackData.toExportString(r.trackMetadata), name: r.trackMetadata.name, parts };
      }, this.code);
      fs.writeFileSync(path.join(OUT, `game-export-${slug}.txt`), exp.code + '\n' + JSON.stringify({ name: exp.name, parts: exp.parts }));
      const back = await this.tool.evaluate(async (code, want) => {
        const t = await decodeTrack(code), k = p => [p.id, p.x, p.y, p.z, p.rot, p.axis, p.color, p.cp ?? '', p.start ?? ''].join(), w = new Set(want.map(k));
        return { version: t.version, n: t.parts.length, same: t.parts.filter(p => w.has(k(p))).length };
      }, exp.code, exp.parts);
      if (!exp.code.startsWith('PolyTrack2') || back.version !== 2 || back.n !== exp.parts.length || back.same !== back.n) fails.push(`the game's own export (${exp.code.slice(0, 10)}): the editor read ${back.n} parts, ${back.same} as the game has them (of ${exp.parts.length})`);
      else notes.push(`the game's PolyTrack2 export reads back in the editor (${back.n} parts)`);
      // 1. footprints: the editor's turn of every part's tiles = the game's
      const bad = await game.evaluate(list => {
        const { partConfig } = window.__pt, out = [];
        for (const [id, axes] of list) axes.forEach((rots, axis) => rots.forEach((mine, rot) => {
          const t = []; partConfig(id).tiles.rotated(rot, axis).forEach((x, y, z) => t.push(x, y, z));
          if (t.join() !== mine) out.push(`${id} axis ${axis} rot ${rot}`);
        }));
        return out;
      }, e.tiles);
      if (bad.length) fails.push(`${bad.length} part footprints turned differently from the game (${bad.slice(0, 3).join('; ')})`);
      else notes.push(`footprints of all ${e.tiles.length} parts in all 24 turns = the game's`);
      // 2. nothing added lands on the track's own tiles (the game's footprints; the start part anchors the shift)
      const r = await game.evaluate((codeA, codeB) => {
        const { Track, partConfig } = window.__pt;
        const parts = code => { const out = []; Track.fromExportString(code).trackData.forEachPart((x, y, z, id, rot, axis, color, cp, start) => { const tl = []; partConfig(id).tiles.rotated(rot, axis).forEach((tx, ty, tz) => tl.push([x + tx, y + ty, z + tz])); out.push({ id, x, y, z, start, tl }); }); return out; };
        const A = parts(codeA), B = parts(codeB), s0 = A.find(p => p.start != null), s1 = B.find(p => p.start != null);
        const dx = s1.x - s0.x, dy = s1.y - s0.y, dz = s1.z - s0.z, occ = new Set(), own = new Set(A.map(p => [p.id, p.x + dx, p.y + dy, p.z + dz].join()));
        for (const p of A) for (const [x, y, z] of p.tl) occ.add([x + dx, y + dy, z + dz].join());
        let added = 0, clash = 0;
        for (const p of B) { if (own.has([p.id, p.x, p.y, p.z].join())) continue; added++; if (p.tl.some(t => occ.has(t.join()))) clash++; }
        return { added, clash, kept: B.length - added, base: A.length };
      }, this.baseCode, this.code);
      if (r.kept !== r.base) fails.push(`only ${r.kept} of the track's ${r.base} parts are where they were`);
      if (r.clash) fails.push(`${r.clash} of the ${r.added} added parts are on the track's tiles (the game's footprints)`);
      notes.push(`${r.base} track parts kept, ${r.added} added, ${r.clash} on the track`);
      // 3. the map preview, as the game draws it, = the editor's
      const thumb = await gameThumbnail(game, this.code);
      let wrong = thumb.w !== e.thumb.w || thumb.h !== e.thumb.h ? -1 : 0;
      if (!wrong) for (let i = 0; i < thumb.data.length; i += 4) if ([0, 1, 2, 3].some(k => thumb.data[i + k] !== e.thumb.data[i + k])) wrong++;
      if (wrong) fails.push(wrong < 0 ? `map preview ${thumb.w}×${thumb.h}, the editor predicted ${e.thumb.w}×${e.thumb.h}` : `${wrong} map-preview pixels differ from the editor's prediction`);
      else notes.push(`map preview ${thumb.w}×${thumb.h} = the editor's prediction`);
      // 4. the painting from the spawn: in view, above the car, in its colours (the track's own gates may hide some)
      if (e.painting) {
        await game.evaluate(() => { window.__pt.scenes.clear(); window.__pt.renders.clear(); });
        await gameClick(game, 'Play', { wait: 3500 });
        await game.bringToFront();
        await sleep(300);
        const { img, cam } = await cleanShot(game, path.join(OUT, `${slug}-spawn-view.png`));
        const d = [a.startPart.x - e.start.x, a.startPart.y - e.start.y, a.startPart.z - e.start.z];
        let ok = 0, xs = [], ys = [];
        for (const p of e.painting.pixels) {
          const [sx, sy, depth] = project(cam, [(p.x + d[0]) * UNIT_M, (p.y + d[1]) * UNIT_M, (p.z + d[2]) * UNIT_M]);
          xs.push(sx); ys.push(sy);
          if (depth <= 0 || sx < 0 || sy < 0 || sx >= cam.w || sy >= cam.h) continue;
          const got = samplePixels(img, sx, sy, 1).rgb;
          if (Math.max(...got.map((v, k) => Math.abs(v - p.rgb[k]))) <= 30) ok++;
        }
        const n = e.painting.pixels.length, share = ok / n;
        const box = `x ${Math.round(Math.min(...xs))}..${Math.round(Math.max(...xs))}, y ${Math.round(Math.min(...ys))}..${Math.round(Math.max(...ys))} of ${cam.w}×${cam.h}`;
        notes.push(`painting from the spawn (${Math.round(e.painting.dist)} units away${e.painting.raised ? `, raised ${e.painting.raised} over the track` : ''}${e.painting.back ? `, ${e.painting.back} farther back to show whole` : ''}): ${box}, ${Math.round(share * 100)} % of its pixels in their colours (sun ${e.painting.phi}° off its face)`);
        if (Math.min(...xs) < 0 || Math.max(...xs) > cam.w || Math.min(...ys) < 0) fails.push(`the painting is not fully in view from the spawn (${box})`);
        if (Math.max(...ys) > cam.h * 0.62) fails.push(`the painting reaches down behind the car (${box})`);
        if (share < 0.7) fails.push(`only ${Math.round(share * 100)} % of the painting's pixels show in their colours from the spawn`);
        // back to the track's page, for the drive
        for (let i = 0; i < 8; i++) {
          const bs = await game.evaluate(() => [...document.querySelectorAll('#ui button')].filter(b => b.offsetParent && !b.disabled).map(b => b.innerText.trim().replace(/\s+/g, ' ')));
          if (bs.includes('Play')) break;
          const mine = bs.find(t => t.startsWith(this.name));
          if (mine) await gameClick(game, mine, { exact: true, wait: 1200 });
          else if (bs.includes('Exit')) await gameClick(game, 'Exit', { exact: true, wait: 1200 });
          else { await game.keyboard.press('Escape'); await sleep(800); }
        }
      }
      return { info: notes.join('; '), fails };
    },
  };
}

// ── The site's test tracks (js/test-tracks-data.js): every track the bot drove, with its run ────────
const TT_FILE = path.join(import.meta.dirname, '../../js/test-tracks-data.js');
const testTracks = new Map();
try {
  const src = fs.readFileSync(TT_FILE, 'utf8');
  for (const t of JSON.parse(src.slice(src.indexOf('['), src.lastIndexOf(']') + 1))) testTracks.set(t.scenario, t);
} catch { /* none yet */ }
function saveTestTracks() {
  const names = new Set(scenarios.filter(s => !s.noDrive).map(s => s.name));
  const list = [...testTracks].filter(([k]) => names.has(k)).map(([scenario, t]) => ({ scenario, ...t }))
    .sort((a, b) => scenarios.findIndex(s => s.name === a.scenario) - scenarios.findIndex(s => s.name === b.scenario));
  fs.writeFileSync(TT_FILE, '// Written by tests/polytrack/run.mjs (do not edit): the test tracks the bot drove in the real game, with\n'
    + '// its runs as the game keeps them (local records) - the "Test tracks" tab lists them.\n'
    + 'const TEST_TRACKS = [\n' + list.map(t => '  ' + JSON.stringify(t)).join(',\n') + '\n];\n');
}
/** The game's local record of the track (after a finish): { id, name, frames, recording, deterministic }. */
async function gameRecord(game, code) {
  return game.evaluate(code => {
    const r = window.__pt.Track.fromExportString(code), id = r.trackData.getId();
    const k = Object.keys(localStorage).find(k => k.startsWith('polytrack_v5_prod_record_') && k.endsWith('_' + id));
    const v = k && JSON.parse(localStorage.getItem(k));
    return v ? { id, name: r.trackMetadata.name, frames: v.frames, recording: v.recording, deterministic: k.includes('_default_') } : null;
  }, code);
}

async function checkReplayLine(browser) {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../js/tests-mode.js'), 'utf8');
  const { replayLine } = new Function('CODE_MAKERS', src + '\nreturn { replayLine };')({});
  const tracks = [...testTracks.values()].filter(t => t.finished && t.recording);
  if (!tracks.length) return { info: '', fails: ['no finished test tracks to check'] };
  const ctx = await browser.createBrowserContext();
  try {
    const g = await openGame(ctx);
    const buttons = () => g.evaluate(() => [...document.querySelectorAll('#ui button')].filter(b => b.offsetParent !== null).map(b => (b.disabled ? '(off) ' : '') + b.innerText.trim().replace(/\s+/g, ' ')));
    const line = replayLine(tracks);
    await g.evaluate(line).catch(() => {});   // (ends with the reload)
    await sleep(3000);
    await g.waitForFunction(() => [...document.querySelectorAll('#ui button')].some(b => b.offsetParent && /^(Import|Play|Exit)$/.test(b.innerText.trim())), { timeout: 60000 }).catch(() => {});
    // (a fresh profile starts on the first official track: leave it)
    for (let i = 0; i < 8; i++) {
      const bs = await buttons();
      if (bs.some(b => /Custom tracks/.test(b))) break;
      const next = ['Exit', 'Play', 'Back'].find(b => bs.includes(b));
      if (next) await gameClick(g, next, { exact: true, wait: 1200 }); else { await g.keyboard.press('Escape'); await sleep(800); }
    }
    await gameClick(g, 'Custom tracks', { wait: 1500 });
    // (the list comes in pages: < 1 2 3 >)
    const listed = [], fails = [];
    let first = await buttons();
    for (let p = 0; p < 20; p++) {
      const bs = await buttons();
      listed.push(...bs);
      if (!bs.includes('>')) break;
      await gameClick(g, '>', { exact: true, wait: 800 });
    }
    for (let p = 0; p < 20 && (await buttons()).includes('<'); p++) await gameClick(g, '<', { exact: true, wait: 800 });
    first = await buttons();
    const label = t => `${t.name} ${framesToTime(t.frames)}`;
    for (const t of tracks) if (!listed.includes(label(t))) fails.push(`"${t.name}" is not under Custom tracks with the bot's time ${framesToTime(t.frames)}`);
    const t = tracks.find(t => first.includes(label(t))) ?? tracks[0];
    await gameClick(g, label(t), { exact: true, wait: 1500 });
    await gameClick(g, 'Watch', { exact: true, wait: 1500 });
    let st = null;
    for (const t0 = Date.now(); Date.now() - t0 < 30000 + t.frames * 2; await sleep(500)) {
      st = await g.evaluate(() => window.__bot.replay && { finished: window.__bot.replay.finished, finishFrames: window.__bot.replay.finishFrames });
      if (st?.finished) break;
    }
    if (!st?.finished || st.finishFrames !== t.frames) fails.push(`Watch on "${t.name}": the replay ${st?.finished ? `finished at frame ${st.finishFrames}, the record says ${t.frames}` : 'did not reach the finish'}`);
    await screenshot(g, 'test-tracks-replay-watch.png');
    return { fails, info: `one line (${(line.length / 1024).toFixed(1)} KB) installed ${tracks.length} tracks with the bot's runs; Watch on "${t.name}" ${st?.finished ? `finished at frame ${st.finishFrames} = the record` : 'did not finish'}` };
  } finally { await ctx.close(); }
}
const framesToTime = f => `${String(Math.floor(f / 60000)).padStart(2, '0')}:${String(Math.floor(f / 1000) % 60).padStart(2, '0')}.${String(f % 1000).padStart(3, '0')}`;

// ── Runner ─────────────────────────────────────────────────────────────────
const filter = (process.argv[2] || '').toLowerCase();
const browser = await launch();
const mainGame = await openGame(browser);
const results = [];
for (const sc of scenarios.filter(s => s.name.toLowerCase().includes(filter))) {
  const slug = sc.name.replace(/\+/g, 'plus').replace(/-(?=[XZ])/g, 'minus').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  const fails = []; let info = '', cleanup = null;
  process.stdout.write(`\n▶ ${sc.name}\n`);
  const tool = await openTool(browser);
  try {
    // The game refuses to import a second track with the same name, so every scenario gets its own
    await setFields(tool, { kmlTrackName: sc.name, buildTrackName: sc.name, pixelTrackName: sc.name, modelTrackName: sc.name });
    const code = await sc.build(tool);
    await screenshot(tool, `${slug}-editor.png`);
    fs.writeFileSync(path.join(OUT, `${slug}.txt`), code);
    if (tool.toolErrors.length) fails.push('editor JS errors: ' + tool.toolErrors.join('; '));

    const a = await analyze(mainGame, code);
    if (!a.decoded) fails.push('the game\'s importer rejected the track code');
    else {
      info = `${a.nParts} parts ${JSON.stringify(a.byName)}`;
      if (a.overlapTiles && !sc.allowOverlap) fails.push(`${a.overlappingParts} parts overlap each other (${a.overlapTiles} shared tiles)`);
      if (!sc.noStart && a.starts !== 1) fails.push(`expected exactly 1 start, found ${a.starts}`);
      const orders = [...new Set(a.checkpointOrders)];
      if (orders.some((o, i) => o !== i)) fails.push(`checkpoint orders are not a gap-free 0..n sequence: ${orders}`);
      if (!sc.skipReach) {
        if (!a.finishes) fails.push('no finish part');
        if (a.unreachableKey) fails.push(`${a.unreachableKey} checkpoint/finish parts are not connected to the start by road`);
        else if (a.unreachable && a.unreachable !== sc.looseParts?.()) fails.push(`${a.unreachable} parts are not connected to the start${sc.looseParts ? ` (${sc.looseParts()} of them scenery)` : ''}`);
      }
      fails.push(...(sc.check?.(a) || []));

      // The real thing: import through the game UI and drive it (some scenarios need the player's
      // settings changed, e.g. fog off: they get a game of their own, in a browser of its own - the
      // game refuses to run in two tabs of one browser)
      let game = mainGame;
      if (sc.gameSettings) {
        const own = await launch();
        cleanup = () => own.close();
        game = await openGame(own, { settings: sc.gameSettings });
      }
      await importTrack(game, code);
      await screenshot(game, `${slug}-game-imported.png`);
      if (sc.inGame) {
        const r = await sc.inGame(game, a, slug);
        info += ' | ' + r.info; fails.push(...r.fails);
      }
      if (!sc.noDrive) {
        const d = await drive(game, { route: sc.route?.(a), shot: `${slug}-game-drive.png`, log: m => console.log(m) });
        info += ` | drive: ${d.finished ? 'FINISHED in ' + d.time : 'did not finish'} (checkpoints ${d.checkpoints || '-'}`
          + `${d.resets ? `, ${d.resets} respawn(s)` : ''}); plan: ${d.plan ? `${d.plan.attempts} attempt(s), ${(d.plan.ms / 1000).toFixed(1)} s` : '-'}`
          + `${d.sameAsSim ? '; same finish frame in the bot\'s copy of the physics' : ''}`
          + `${d.inputDelayMs ? `; key presses reached the physics after ${d.inputDelayMs.median} ms (90% within ${d.inputDelayMs.p90} ms)` : ''}`;
        if (!d.finished) fails.push(`car could not finish the track in the game: ${d.reason}${d.lastPos ? ' at ' + d.lastPos : ''} (checkpoints ${d.checkpoints || '-'})`);
        // the bot's run as the game keeps it (its local record), for the site's "Test tracks" list
        const rec = d.finished ? await gameRecord(game, code) : null;
        if (d.finished && !rec) fails.push('the game kept no record of the bot\'s finish');
        else if (rec && !rec.deterministic) fails.push('the game marked the bot\'s record as not deterministic (it may not replay)');
        testTracks.set(sc.name, {
          name: rec?.name ?? sc.name, kind: sc.name.startsWith('track editor') ? 'Track Editor' : sc.name.startsWith('kml') ? 'KML circuit' : 'Track Builder', parts: a.nParts, code,
          finished: !!d.finished, time: d.time ?? null, frames: rec?.frames ?? null, id: rec?.id ?? null, recording: rec?.recording ?? null,
          respawns: d.resets ?? 0, reason: d.finished ? null : d.reason, date: new Date().toISOString().slice(0, 10),
        });
        if (d.finished && d.sameAsSim === false) fails.push(`the bot's copy of the physics disagrees with the game: ${d.simMismatch}`);
      }
    }
  } catch (e) {
    fails.push('exception: ' + e.message.split('\n')[0]);
  }
  await tool.close();
  await cleanup?.();
  results.push({ name: sc.name, fails, info });
  console.log(fails.length ? `  ✗ FAIL\n    - ${fails.join('\n    - ')}` : '  ✓ PASS');
  if (info) console.log('    ' + info);
}
saveTestTracks();
// The site's replay line (js/tests-mode.js), in a fresh game profile: every finished test track shows under
// Custom tracks with the bot's time, and the game's Watch button plays the first to the finish
if (!filter || 'test tracks replay'.includes(filter) || filter === 'replay') {
  const name = 'test tracks: the replay line in a fresh game profile';
  process.stdout.write(`\n▶ ${name}\n`);
  const fails = []; let info = '';
  try {
    await mainGame.close();
    const r = await checkReplayLine(browser);
    info = r.info; fails.push(...r.fails);
  } catch (e) { fails.push('exception: ' + e.message.split('\n')[0]); }
  results.push({ name, fails, info });
  console.log(fails.length ? `  ✗ FAIL\n    - ${fails.join('\n    - ')}` : '  ✓ PASS');
  if (info) console.log('    ' + info);
}
await browser.close();

const failed = results.filter(r => r.fails.length);
console.log(`\n══ ${results.length - failed.length}/${results.length} scenarios passed ══`);
for (const r of results) console.log(`${r.fails.length ? '✗' : '✓'} ${r.name}`);
fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
