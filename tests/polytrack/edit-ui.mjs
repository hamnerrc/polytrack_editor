// Track Editor and scenery in the page, without the game (about 2 minutes):
//  · a Track Builder track loaded by its code; a map-preview picture, a painting, the 3D Model tab's model and
//    scenery added: none on the track's tiles, the scenery clear of everything (the track by 6 units, the
//    other items, the line of sight to the painting, the whole square under the sky picture)
//  · the painting from the start: every pixel inside the car's view (the editor's camera model), above the car
//  · the predicted map preview = the code's own parts drawn by the game's rule (editThumbnail of the decoded code)
//  · 3D view and the view from the start draw; a damaged code gives a message; dragging moves the selected item
//  · Track Builder scenery in every style and environment makes a code; "None" adds nothing
// Screenshots in out/edit-ui-*.png. No JS errors anywhere.
//   node edit-ui.mjs
import fs from 'node:fs';
import path from 'node:path';
import { launch, openTool, setFields, generate, OUT, sleep } from './lib.mjs';

let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failed++; };
const browser = await launch();
const tool = await openTool(browser);
await tool.setViewport({ width: 1400, height: 900 });
const shot = async n => { await sleep(400); await tool.screenshot({ path: path.join(OUT, `edit-ui-${n}.png`) }); };
try {
  await tool.evaluate(() => switchMode('build'));
  await setFields(tool, { buildCpEvery: 0, buildRecipe: 'S3 C U1 S2 D1 S2 U2 C S2 ZL S2 ZR D2 C S3', buildTrackName: 'editor ui', buildScenery: 'none' });
  const base = await generate(tool);
  // a model in the 3D Model tab (the game test's colour box)
  await tool.evaluate(() => switchMode('model'));
  const tris = [], faces = [[0, 1, [54, 140, 85]], [0, 0, [113, 59, 156]], [2, 1, [231, 213, 159]], [2, 0, [25, 29, 34]], [1, 0, [45, 148, 173]], [1, 1, [102, 41, 48]]], S = [2, 1, 1.2];
  for (const [a, side] of faces) { const u = (a + 1) % 3, w = (a + 2) % 3; const P = (pu, pw) => { const p = [0, 0, 0]; p[a] = side * S[a]; p[u] = pu * S[u]; p[w] = pw * S[w]; return p; }; tris.push([...P(0, 0), ...P(1, 0), ...P(1, 1)], [...P(0, 0), ...P(1, 1), ...P(0, 1)]); }
  const stl = Buffer.alloc(84 + tris.length * 50); stl.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.forEach((v, k) => stl.writeFloatLE(v, 84 + i * 50 + 12 + k * 4)));
  const stlFile = path.join(OUT, 'edit-ui-box.stl'); fs.writeFileSync(stlFile, stl);
  await (await tool.$('#modelUpload')).uploadFile(stlFile);
  await tool.waitForFunction(() => modelState.mesh && modelState.vox, { timeout: 120000 });
  await setFields(tool, { modelSizeValue: 4 });
  await tool.waitForFunction(() => modelState.vox && !modelState.pending && !modelState.workerBusy && modelState.layout.side === 4 && modelState.voxKey === modelKey(modelState.layout), { timeout: 120000, polling: 100 });

  await tool.evaluate(() => switchMode('edit'));
  await shot('0-empty');
  await tool.evaluate(code => { $('editCode').value = code; return editLoadCode(code); }, base);
  ok(await tool.evaluate(() => EDIT.track?.parts.length > 0 && !$('editWrap').hidden), 'the code loads: the map shows');
  const png = path.join(OUT, 'edit-ui-picture.png');
  fs.writeFileSync(png, Buffer.from((await tool.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 320; c.height = 240; const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 150); sky.addColorStop(0, '#2a3a9a'); sky.addColorStop(1, '#8fd0ff');
    g.fillStyle = sky; g.fillRect(0, 0, 320, 150); g.fillStyle = '#f2e9a0'; g.beginPath(); g.arc(250, 55, 30, 0, 7); g.fill();
    g.fillStyle = '#3c8c3c'; g.fillRect(0, 150, 320, 90); g.fillStyle = '#b83a2a'; g.fillRect(60, 110, 70, 60);
    return c.toDataURL('image/png');
  })).split(',')[1], 'base64'));
  for (const [input, type] of [['#editAddPreview', 'preview'], ['#editAddPainting', 'painting']]) {
    await (await tool.$(input)).uploadFile(png);
    await tool.waitForFunction(t => EDIT.items.some(i => i.type === t), { timeout: 60000 }, type);
  }
  await tool.evaluate(() => { editAddModel(); editAddScenery(); });
  await generate(tool);
  await shot('1-items');
  const r = await tool.evaluate(async () => {
    const t = EDIT.track, by = Object.fromEntries(EDIT.items.map(i => [i.type, i]));
    const cols = lines => { const s = new Set(); for (const l of lines) { const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0); eachLinePoint([l], (x, y, z) => { for (let k = 0; k < tl.length; k += 3) s.add((x + tl[k]) * 65536 + z + tl[k + 2]); }); } return s; };
    const sc = cols(by.scenery.lines), near = (set, d) => { let n = 0; for (const c of sc) { const x = Math.round(c / 65536), z = c - x * 65536; search: for (let dx = -d; dx <= d; dx++) for (let dz = -d; dz <= d; dz++) if (set.has((x + dx) * 65536 + z + dz)) { n++; break search; } } return n; };
    const trackCols = new Set(t.top.keys());
    const p = by.preview, underSky = [...sc].filter(c => { const x = Math.round(c / 65536), z = c - x * 65536; return x >= p.mapAt.x && x < p.mapAt.x + 4 * p.w && z >= p.mapAt.z && z < p.mapAt.z + 4 * p.h; }).length;
    // the painting through the editor's camera model: tangents up / across from the car's camera
    const s = t.start, [fx, fz] = turnXZ(0, -1, s.rot), [rx, rz] = turnXZ(1, 0, s.rot), C = SPAWN_CAMERA;
    const cam = { x: s.x - fx * C.back, y: s.y + C.up, z: s.z - fz * C.back };
    let up = -Infinity, down = Infinity, across = 0;
    for (const q of by.painting.pixels) {
      const dx = q.x - cam.x, dz = q.z - cam.z, d = dx * fx + dz * fz, a = dx * rx + dz * rz;
      for (const e of [-2, 2]) { const tu = (q.y + e - cam.y) / d + C.pitchTan; up = Math.max(up, tu); down = Math.min(down, tu); across = Math.max(across, Math.abs(a + e) / d); }
    }
    // the predicted map preview vs the code's own parts drawn by the same rule
    const decoded = await decodeTrack(state.code), lines = decoded.parts.map(q => ({ id: q.id, rot: q.rot, axis: q.axis, points: [{ x: q.x, y: q.y, z: q.z }] }));
    const a = editThumbnail(editAllLines(), t.environment), b = editThumbnail(lines, decoded.environment);
    let diff = a.w !== b.w || a.h !== b.h ? -1 : 0;
    if (!diff) for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) diff++;
    return {
      clashes: EDIT.items.map(i => `${i.type} ${editClashes(i)}`), scenery: by.scenery.count, objects: by.scenery.objects,
      nearTrack: near(trackCols, 6), nearItems: near(new Set([...cols(by.painting.lines), ...cols(by.model.lines)]), 0), underSky,
      view: { up, down, across, tanTop: C.tanHalfV, tanSide: C.tanHalfV * innerWidth / innerHeight }, spot: by.painting.spot,
      thumb: `${a.w}×${a.h}`, diff, added: EDIT.items.reduce((n, i) => n + i.lines.reduce((m, l) => m + (l.packed ? l.packed.length / 3 : l.points.length), 0), 0),
      decodedParts: decoded.parts.length, trackParts: t.parts.length,
    };
  });
  ok(r.clashes.every(c => c.endsWith(' 0')), `no item on the track's tiles (${r.clashes.join(', ')})`);
  // nothing below the ground, even a model whose lowest parts are Blocks on their side (they reach 2 below)
  const low = await tool.evaluate(() => {
    const lowest = lines => { let lo = Infinity; for (const l of lines) { const tl = editPartTiles(l.id, l.rot || 0, l.axis || 0); eachLinePoint([l], (x, y) => { for (let k = 1; k < tl.length; k += 3) lo = Math.min(lo, y + tl[k]); }); } return lo; };
    const real = window.buildModelLines;
    window.buildModelLines = () => [{ id: 29, rot: 0, axis: 4, color: 1, points: [{ x: 0, y: 2, z: 0 }, { x: 0, y: 2, z: 4 }] }, { id: 29, rot: 0, axis: 0, color: 2, points: [{ x: 0, y: 4, z: 0 }] }];
    editAddModel();
    window.buildModelLines = real;
    const r = EDIT.items.map(i => `${i.type} ${lowest(i.lines)}`);
    editRemoveItem(EDIT.items.length - 1);
    return r;
  });
  ok(low.every(s => +s.split(' ')[1] >= 0), `no part below the ground, lowest tiles: ${low.join(', ')} (the last: a model of Blocks on their side)`);
  ok(r.scenery > 100 && !r.nearTrack && !r.nearItems && !r.underSky, `scenery: ${r.scenery} blocks ${JSON.stringify(r.objects)}; ${r.nearTrack} columns within 6 units of the track, ${r.nearItems} on the painting or model, ${r.underSky} under the sky picture`);
  ok(r.decodedParts === r.trackParts + r.added, `the code has the track's ${r.trackParts} parts + ${r.added} added (${r.decodedParts})`);
  ok(r.view.up <= 0.62 + 0.02 && r.view.down >= -0.17 && r.view.across <= r.view.tanSide, `painting from the start: up to ${r.view.up.toFixed(3)} (frame top 0.62, screen ${r.view.tanTop.toFixed(2)}), down to ${r.view.down.toFixed(3)} (above the car's roof, -0.17), across ${r.view.across.toFixed(3)} of ${r.view.tanSide.toFixed(2)}; ${Math.round(r.spot.dist)} units away, raised ${r.spot.raised}, set back ${r.spot.back}`);
  ok(r.diff === 0, `the predicted map preview (${r.thumb}) = the code's parts drawn by the same rule${r.diff ? ` (${r.diff} values differ)` : ''}`);

  // dragging the map preview moves it on the 4-unit grid
  const drag = await tool.evaluate(() => { const i = EDIT.items.findIndex(x => x.type === 'preview'); EDIT.sel = i; editRefresh(); const it = EDIT.items[i]; const b = editItemBox(it); const W = $('editCanvas').clientWidth, H = $('editCanvas').clientHeight; const [sx, sz] = editW2S((b.x0 + b.x1) / 2, (b.z0 + b.z1) / 2, W, H); const rc = $('editCanvas').getBoundingClientRect(); return { x: rc.left + sx, y: rc.top + sz, px: it.px, scale: EDIT.view.scale }; });
  await tool.mouse.move(drag.x, drag.y); await tool.mouse.down(); await tool.mouse.move(drag.x + 40 * drag.scale, drag.y, { steps: 5 }); await tool.mouse.up();
  const moved = await tool.evaluate(() => EDIT.items.find(x => x.type === 'preview').px);
  ok(moved === drag.px + 10, `dragging the map preview 40 units east moves it 10 preview pixels (${drag.px} → ${moved})`);

  await tool.evaluate(() => editSetView('3d'));
  await tool.waitForFunction(() => typeof TRACK_SHAPES !== 'undefined' && trackView.triangles > 0, { timeout: 30000 });
  await shot('2-3d');
  ok(await tool.evaluate(() => trackView.triangles) > 10000, `3D view: ${await tool.evaluate(() => trackView.triangles.toLocaleString())} triangles`);
  await tool.evaluate(() => editSetView('start'));
  await shot('3-start');
  await tool.evaluate(() => editSetView('map'));
  await tool.evaluate(() => editLoadCode('PolyTrack1hello'));
  ok(await tool.evaluate(() => !$('editError').hidden && /damaged|cut short/.test($('editError').textContent)), 'a damaged code: a plain message');
  await shot('4-bad-code');

  // Track Builder scenery
  await tool.evaluate(() => switchMode('build'));
  const none = await tool.evaluate(() => state.build.scenery.length);
  ok(none === 0, 'Track Builder scenery "None": no blocks');
  for (const [st, env] of [['nature', '0'], ['nature', '1'], ['nature', '2'], ['city', '0']]) {
    await setFields(tool, { buildScenery: st, buildEnv: env, buildSceneryDensity: 50 });
    const code = await generate(tool);
    const info = await tool.evaluate(() => ({ n: state.build.scenery.length, text: $('buildSceneryInfo').textContent }));
    ok(info.n > 200 && code.startsWith('PolyTrack'), `Track Builder scenery ${st} ${['Summer', 'Winter', 'Desert'][env]}: ${info.text}`);
    await shot(`5-build-${st}-${env}`);
  }
  await setFields(tool, { buildScenery: 'none' });
  ok(!tool.toolErrors.length, `no JS errors${tool.toolErrors.length ? ': ' + tool.toolErrors.join('; ') : ''}`);
} finally { await browser.close(); }
console.log(failed ? `\n${failed} editor UI check(s) FAILED` : '\nall editor UI checks passed');
process.exit(failed ? 1 : 0);
