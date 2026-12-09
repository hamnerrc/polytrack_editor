// Stress test of the editor: hostile inputs, rapid changes, extreme sizes, in every mode.
// After each step: no JS errors, page responsive, code matches the state, the game's importer
// accepts the code (no part below ground, no overlaps where it matters), no page overflow.
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { launch, openTool, openGame, setFields, sleep, OUT } from './lib.mjs';
import { texturedBox, gltfBox, objBox, zip as zipFile } from './model-gen.mjs';

const S = path.join(OUT, 'stress');
fs.mkdirSync(S, { recursive: true });
const only = process.argv[2] || '';
const GAME_DECODE_MAX = 300000;   // characters
const browser = await launch({ protocolTimeout: 900000 });
// Memory watchdog: this Mac has 8 GB and crashed once under a huge track. If macOS reports less than
// 12 % memory free, kill the browser and stop rather than take the computer down.
const watchdog = setInterval(() => {
  try {
    const free = +(/free percentage: (\d+)%/.exec(execSync('memory_pressure', { encoding: 'utf8' })) || [])[1];
    if (free && free < 12) {
      console.log(`\n  ✗ memory free ${free}% (step "${step}"): stopping the stress test to protect the computer`);
      issues.push(`[${step}] memory ran low (${free}% free) - stopped`);
      browser.process()?.kill('SIGKILL');
      fs.writeFileSync(path.join(S, 'issues.json'), JSON.stringify(issues, null, 1));
      process.exit(2);
    }
  } catch { /* memory_pressure unavailable: no watchdog */ }
}, 3000);
watchdog.unref();
const game = await openGame(browser);
const tool = await openTool(browser);
await tool.setViewport({ width: 1280, height: 800 });
const consoleErrors = [];
tool.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
const issues = [];
let step = '';
const issue = msg => { issues.push(`[${step}] ${msg}`); console.log(`  ✗ [${step}] ${msg}`); };

/** Wait for the code to catch up (and the map-preview planner to finish), with a time limit. */
async function settle(limit = 60000) {
  const t0 = Date.now();
  try {
    await tool.waitForFunction(() => codeIsCurrent() && !(state.mode === 'pixel' && state.pixels && state.pixels.optimizing), { timeout: limit, polling: 200 });
  } catch {
    issue(`did not settle within ${limit / 1000} s`);
    const why = await tool.evaluate(() => ({ wanted: codeGen.wanted, done: codeGen.done, log: $('logBox').textContent,
      debug: [...$('debugLog').children].slice(-10).map(e => e.textContent) })).catch(e => 'page not answering: ' + e.message);
    console.log('    state: ' + JSON.stringify(why));
  }
  return Date.now() - t0;
}
/** Decode with the game: part count, lowest tile, overlaps (counted for up to 300k parts). */
async function decode(code) {
  return game.evaluate(code => {
    const { Track, partConfig } = window.__pt;
    let res;
    try { res = Track.fromExportString(code); } catch (e) { return { decoded: false, error: e.message }; }
    if (!res) return { decoded: false };
    let n = 0, minY = Infinity, starts = 0, overlaps = 0;
    let total = 0; res.trackData.forEachPart(() => total++);
    const occ = new Set(), big = total > 200000;   // overlap check only for tracks of up to 200k parts
    res.trackData.forEachPart((x, y, z, id, rot, axis, color, cp, start) => {
      n++; if (start != null) starts++;
      partConfig(id).tiles.rotated(rot, axis).forEach((tx, ty, tz) => {
        if (y + ty < minY) minY = y + ty;
        if (big) return;
        const k = (x + tx) + ',' + (y + ty) + ',' + (z + tz);
        if (occ.has(k)) overlaps++; else occ.add(k);
      });
    });
    return { decoded: true, n, minY, starts, overlaps };
  }, code);
}
async function checkErrors() {
  if (tool.toolErrors.length) { issue('JS errors: ' + [...new Set(tool.toolErrors)].join(' | ')); tool.toolErrors.length = 0; }
  if (consoleErrors.length) { issue('console errors: ' + [...new Set(consoleErrors)].slice(0, 5).join(' | ')); consoleErrors.length = 0; }
  const o = await tool.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, w: innerWidth, sh: document.scrollingElement.scrollHeight, h: innerHeight }));
  if (o.sw > o.w + 1) issue(`page wider than the window (${o.sw} > ${o.w})`);
  if (o.sh > o.h + 1 && o.w > 820) issue(`page taller than the window (${o.sh} > ${o.h})`);
}
/** Check the current code against the game; expect: { parts, starts, noOverlap }. */
async function checkCode(expect = {}) {
  const { code, log } = await tool.evaluate(() => ({ code: state.code, log: $('logBox').textContent }));
  if (!code) { if (!expect.none) issue(`no code (log: "${log}")`); return null; }
  if (expect.none) issue('expected no code, got one');
  // The game's decoder needs many minutes (and lots of memory) for codes this big; this machine has
  // 8 GB, and the computer crashed once while the game held a 262k-part track. Check those in the editor only.
  if (code.length > GAME_DECODE_MAX) { console.log(`    (code ${code.length.toLocaleString()} characters: not decoded by the game)`); return { decoded: 'skipped' }; }
  const d = await decode(code);
  if (!d.decoded) { issue(`game rejects the code${d.error ? ': ' + d.error : ''}`); return d; }
  if (d.minY < 0) issue(`a part reaches below ground (lowest tile y ${d.minY})`);
  if (expect.parts != null && d.n !== expect.parts) issue(`code has ${d.n} parts, expected ${expect.parts}`);
  if (expect.starts != null && d.starts !== expect.starts) issue(`code has ${d.starts} starts, expected ${expect.starts}`);
  if (expect.noOverlap && d.overlaps) issue(`${d.overlaps} overlapping tiles`);
  return d;
}
const assertOption = (id, v) => tool.evaluate((id, v) => { if (![...document.getElementById(id).options].some(o => o.value === String(v))) throw new Error('#' + id + ' has no option ' + v); }, id, v);
const setVal = (id, v, ev) => tool.evaluate((id, v, ev) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event(ev || (e.type === 'range' ? 'input' : 'change'), { bubbles: true })); }, id, v, ev);
const timed = async (label, fn) => { const t = Date.now(); const r = await fn(); const ms = Date.now() - t; if (ms > 20000) issue(`${label} took ${(ms / 1000).toFixed(1)} s`); return [r, ms]; };

// ── Images ─────────────────────────────────────────────────────────────────
async function makeImage(name, w, h, kind) {
  const url = await tool.evaluate((w, h, kind) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d');
    if (kind === 'transparent') { /* nothing */ }
    else if (Array.isArray(kind)) kind.forEach((rgb, i) => { x.fillStyle = `rgb(${rgb.join(',')})`; x.fillRect(Math.floor(i * w / kind.length), 0, Math.ceil(w / kind.length), h); });   // stripes
    else if (kind === 'noise') { const d = x.createImageData(w, h); for (let i = 0; i < d.data.length; i++) d.data[i] = (i % 4 === 3) ? 255 : Math.random() * 256; x.putImageData(d, 0, 0); }
    else if (kind === 'halfalpha') { const g = x.createLinearGradient(0, 0, w, 0); g.addColorStop(0, 'rgba(255,0,0,0)'); g.addColorStop(1, 'rgba(0,0,255,1)'); x.fillStyle = g; x.fillRect(0, 0, w, h); }
    else { const g = x.createLinearGradient(0, 0, w, h); g.addColorStop(0, '#f00'); g.addColorStop(.5, '#0f0'); g.addColorStop(1, '#00f'); x.fillStyle = g; x.fillRect(0, 0, w, h); x.fillStyle = '#fff'; x.fillRect(w / 4, h / 4, w / 2, h / 2); }
    return c.toDataURL('image/png');
  }, w, h, kind);
  const f = path.join(S, name);
  fs.writeFileSync(f, Buffer.from(url.split(',')[1], 'base64'));
  return f;
}
async function upload(file) {
  tool.toolErrors.length = 0;
  await tool.evaluate(() => { state.pixels = null; });
  await (await tool.$('#imgUpload')).uploadFile(file);
  await sleep(500);
}
async function pixelState() {
  return tool.evaluate(() => state.pixels && {
    w: state.pixels.w, h: state.pixels.h, target: state.pixels.target, parts: pixelPartCount(),
    filled: [...state.pixels.cells].filter(c => c >= 0 && state.pixels.palette[c].id !== null).length,
    res: +$('resValue').value,
  });
}
/** Expected part count of the code for the current pixel state. */
async function pixelExpect() {
  const p = await pixelState();
  if (!p) return { none: true };
  // nothing to draw (e.g. a fully transparent picture): no code, and the log says why
  if (p.target === 'preview') return p.parts ? { parts: p.parts } : { none: true };
  return p.filled ? { parts: p.filled + 1, starts: 1 } : { none: true };
}

async function pixelTests() {
  await tool.evaluate(() => switchMode('pixel'));
  const imgs = {
    one: await makeImage('one.png', 1, 1, 'grad'),
    tiny: await makeImage('tiny.png', 3, 2, 'grad'),
    wide: await makeImage('wide.png', 4000, 10, 'grad'),
    tall: await makeImage('tall.png', 10, 3000, 'grad'),
    trans: await makeImage('trans.png', 64, 64, 'transparent'),
    half: await makeImage('half.png', 128, 128, 'halfalpha'),
    noise: await makeImage('noise.png', 512, 512, 'noise'),
    huge: await makeImage('huge.png', 6000, 6000, 'grad'),
  };
  const bad = path.join(S, 'bad.png'); fs.writeFileSync(bad, Buffer.from(Array.from({ length: 5000 }, () => Math.random() * 256 | 0)));
  const txt = path.join(S, 'notes.txt'); fs.writeFileSync(txt, 'hello, not an image');
  for (const target of ['preview', 'game', 'upright']) {
    for (const [name, f] of Object.entries(imgs)) {
      step = `pixel ${target} ${name}`;
      await upload(f);
      await setFields(tool, { pixelTarget: target, pixelOptimizeSec: 1 });
      await settle(90000);
      await checkCode(await pixelExpect());
      await checkErrors();
      console.log(`  · ${step}: ${JSON.stringify(await pixelState())}`);
    }
    for (const f of [bad, txt]) {
      step = `pixel ${target} ${path.basename(f)}`;
      await upload(f);
      await sleep(1500);
      const msg = await tool.evaluate(() => $('logBox').textContent);
      if (!/isn't an image/.test(msg)) issue(`no clear message for a file that isn't an image (log: "${msg}")`);
      await checkErrors();
      console.log(`  · ${step}: log "${msg}"`);
    }
  }
  // rapid typing in the size box: many input events without waiting, then the final value must win
  for (const target of ['preview', 'game', 'upright']) {
    step = `pixel ${target} rapid size typing`;
    await upload(imgs.noise);
    await setFields(tool, { pixelTarget: target, pixelOptimizeSec: 1 });
    await settle(60000);
    await tool.evaluate(() => { const e = $('resValue'); for (let v = 8; v <= 300; v += 7) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); } e.value = 77; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle(60000);
    const p = await pixelState();
    if (Math.max(p.w, p.h) !== 77) issue(`after rapid typing the picture is ${p.w}×${p.h}, expected 77 on the long side`);
    await checkCode(await pixelExpect());
    await checkErrors();
    // switch targets rapidly while the planner runs
    step = `pixel rapid target switches from ${target}`;
    await tool.evaluate(() => { for (const t of ['preview', 'game', 'upright', 'preview', 'upright', 'game', 'preview']) { const e = $('pixelTarget'); e.value = t; e.dispatchEvent(new Event('change', { bubbles: true })); } });
    await settle(90000);
    const q = await pixelState();
    if (q.target !== 'preview') issue(`target ended as ${q.target}, expected preview`);
    await checkCode(await pixelExpect());
    await checkErrors();
  }
  // the number box: hostile values
  step = 'pixel size box';
  await upload(imgs.noise);
  await setFields(tool, { pixelTarget: 'game' });
  // (no upper limit any more: a big size is built, with a warning; past what a canvas can hold, a message)
  for (const v of ['0', '-5', '', 'abc', '3.7', '1e3', '2100', '99999', '40']) {
    if (v === '2100') await upload(imgs.wide);   // (big sizes on a thin picture: a big noise picture would be millions of parts)
    if (v === '40') await upload(imgs.noise);
    await setVal('resValue', v, 'change');
    await settle(120000);
    const p = await pixelState();
    const warn = await tool.evaluate(() => $('resWarn').hidden ? '' : $('resWarn').textContent), log = await tool.evaluate(() => $('logBox').textContent);
    console.log(`  · size box "${v}" → box ${p?.res ?? '-'}, picture ${p ? `${p.w}×${p.h}` : 'none'}; warning "${warn}"; log "${log.slice(0, 80)}"`);
    if (v === '99999') { if (p || !/Too big for the browser/.test(log)) issue(`size 99999: expected the "too big for the browser" message, got picture ${p && p.w} and "${log}"`); continue; }
    if (!p) { issue(`size box "${v}": no picture`); continue; }
    if (Math.max(p.w, p.h) !== p.res) issue(`size box "${v}": box says ${p.res} but the picture is ${p.w}×${p.h}`);
    if (p.res < 1 || !Number.isInteger(p.res)) issue(`size box "${v}" left an invalid size ${p.res}`);
    if (p.res > 2048 && !/Big:/.test(warn)) issue(`size ${v}: no "big" warning`);
    if (p.res <= 2048 && /Big:/.test(warn)) issue(`size ${p.res}: a "big" warning`);
    await checkCode(await pixelExpect());
  }
  await checkErrors();
  // offsets: extreme values
  for (const target of ['game', 'upright', 'preview']) for (const [ox, oy, oz] of [[0, -500, 0], [1000000, 0, -1000000], [0, 1000000, 0], [2e9, 2e9, 2e9], ['abc', '', '1e400']]) {
    step = `pixel ${target} offsets ${ox},${oy},${oz}`;
    await setFields(tool, { pixelTarget: target, resValue: 24, offsetX: ox, offsetY: oy, offsetZ: oz });
    await settle(60000);
    const shown = await tool.evaluate(() => ['offsetX', 'offsetY', 'offsetZ'].map(id => $(id).value));
    if (ox === 2e9) {   // no limit on the box: the code can't reach that far, and says so (no old code left to copy)
      const r = await tool.evaluate(() => ({ log: $('logBox').textContent, code: state.code }));
      if (shown.some(v => v !== '2000000000') || r.code || !/Too far apart/.test(r.log)) issue(`offset 2e9: box ${shown}, code ${r.code.length} chars, log "${r.log}"`);
    } else await checkCode(await pixelExpect());
    await checkErrors();
  }
  await setFields(tool, { offsetX: 0, offsetY: 0, offsetZ: 0 });
  // colours the blocks can't show well: a warning (the picture is still built), and none for a picture
  // made only of colours the blocks have
  for (const target of ['game', 'upright', 'preview']) {
    step = `pixel ${target} colour warning`;
    await upload(imgs.half);
    await setFields(tool, { pixelTarget: target, pixelEnv: 'Summer', pixelDither: false, resValue: 32 });
    await settle(60000);
    const pal = await tool.evaluate(() => state.pixels.palette.map(p => p.rgb.map(Math.round)));
    const far = await tool.evaluate(() => {   // the colour least like any block colour
      let best = null, bd = -1;
      for (let r = 0; r < 256; r += 17) for (let g = 0; g < 256; g += 17) for (let b = 0; b < 256; b += 17) { const m = nearest(state.pixels.palette, [r, g, b]); if (m.dist > bd) { bd = m.dist; best = [r, g, b]; } }
      return { rgb: best, d: Math.sqrt(bd) };
    });
    for (const [kind, expectWarn] of [[pal, false], [[far.rgb], true]]) {
      await upload(await makeImage(`colours-${target}-${expectWarn ? 'far' : 'palette'}.png`, 64, 32, kind));
      await settle(60000);
      const w = await tool.evaluate(() => ({ shown: !$('colorWarn').hidden, text: $('colorWarn').textContent, share: state.pixels.hardColours.share }));
      console.log(`  · ${step} ${expectWarn ? `far colour rgb(${far.rgb}) (${far.d.toFixed(2)} from the closest block colour)` : 'palette colours'}: share ${(w.share * 100).toFixed(0)} %, warning ${w.shown ? '"' + w.text.slice(0, 90) + '…"' : 'none'}`);
      if (w.shown !== expectWarn) issue(`${expectWarn ? 'no' : 'a'} colour warning for a picture ${expectWarn ? `in rgb(${far.rgb}), far from every block colour` : 'made of the block colours only'} (share ${(w.share * 100).toFixed(0)} %)`);
      await checkCode(await pixelExpect());
    }
    await checkErrors();
  }
  // option combinations
  step = 'pixel option combinations';
  for (const target of ['preview', 'game', 'upright']) for (const env of ['auto', 'Summer', 'Winter', 'Desert']) for (const dither of [false, true]) {
    await setFields(tool, { pixelTarget: target, pixelEnv: env, pixelDither: dither, resValue: 40, pixelOptimizeSec: 1 });
    if (target === 'upright') await setFields(tool, { uprightStyle: dither ? 'rows' : 'square' });
    await settle(60000);
    await checkCode(await pixelExpect());
  }
  await checkErrors();
  // biggest sizes
  for (const [target, res, style] of [['game', 2048], ['upright', 366, 'square'], ['upright', 512, 'rows'], ['preview', 1024]]) {
    step = `pixel ${target}${style ? ' ' + style : ''} size ${res}`;
    await upload(imgs.huge);
    await setFields(tool, { pixelTarget: target, pixelDither: true, pixelOptimizeSec: 2 });
    if (style) await setFields(tool, { uprightStyle: style });
    const [, ms] = await timed(step, async () => { await setVal('resValue', res, 'change'); return settle(300000); });
    const p = await pixelState();
    const heap = await tool.evaluate(() => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : -1);
    console.log(`  · ${step}: ${p.w}×${p.h}, ${p.parts} parts, ${(ms / 1000).toFixed(1)} s, heap ${heap} MB, code ${(await tool.evaluate(() => state.code.length)).toLocaleString()} chars`);
    await checkCode(await pixelExpect());
    await checkErrors();
  }
}

// ── Builder ────────────────────────────────────────────────────────────────
async function builderTests() {
  await tool.evaluate(() => switchMode('build'));
  const recipes = ['', '   ', 'S', 'S0', 'S-5', 'S99999', 'X3', '(S2', 'S2)', '((S1 L1)x2)x3', '(S1)x100000', 'L9', 'R0', 'U100', 'D100', '🚗🚗', 'S1'.repeat(3000),
    'S10 R3 U1 S5 D1 (L2 S4)x3', 'S1 G1 S1 G100 S1', 'C S1 C C', 'L1 L1 L1 L1 L1 L1 L1 L1', 'R5 R5 R5 R5', 's3 r2 u1', 'S3,R2;U1', 'S 3 R 2', '(S1)x0', '(S1)x-1', '(S1)x', 'x3', ')(', '((((((((S1))))))))',
    Array.from({ length: 2000 }, (_, i) => 'SLRUD'[i % 5] + (1 + i % 3)).join(' ')];
  for (const style of ['road', 'plane']) for (const r of recipes) {
    step = `build ${style} recipe "${r.length > 40 ? r.slice(0, 40) + '…(' + r.length + ')' : r}"`;
    await setFields(tool, { buildStyle: style });
    const [, ms] = await timed(step, async () => { await tool.evaluate(r => setRecipe(r), r); return settle(60000); });
    const info = await tool.evaluate(() => ({ msg: $('buildMsg').textContent, code: !!state.code, pieces: build?.pieces?.length }));
    const d = info.code ? await checkCode({ noOverlap: false }) : null;
    console.log(`  · ${step}: ${ms} ms, msg "${info.msg.slice(0, 80)}", ${d ? d.n + ' parts' : 'no code'}`);
    await checkErrors();
  }
  // random tracks
  for (const [len, curves, hills, style, width] of [[1, 0, 0, 'road', 1], [10, 1, 1, 'road', 1], [300, .5, .3, 'road', 1], [300, .5, .3, 'plane', 5], [3000, 1, 1, 'road', 1], [3000, .2, 1, 'plane', 3], [20000, .5, .5, 'road', 1]]) {
    for (const seed of [1, 7, 12345]) {
      step = `build random len ${len} curves ${curves} hills ${hills} ${style} w${width} seed ${seed}`;
      await setFields(tool, { buildStyle: style, rndLen: len, rndSeed: seed, rndCurves: curves, rndHills: hills });
      if (style === 'plane') await setFields(tool, { buildWidth: width });
      const [, ms] = await timed(step, async () => { await tool.evaluate(() => randomTrack(false)); return settle(120000); });
      const info = await tool.evaluate(() => ({ msg: $('buildMsg').textContent }));
      const d = await checkCode({ starts: 1, noOverlap: true });
      console.log(`  · ${step}: ${ms} ms, ${d?.n} parts, msg "${info.msg.slice(0, 60)}"`);
      await checkErrors();
    }
  }
  // scenery at its most: every style around a long random track
  for (const [st, env] of [['nature', '0'], ['nature', '1'], ['nature', '2'], ['city', '0']]) {
    step = `build scenery ${st} env ${env}, density 100, spread 40, around a 3000-piece track`;
    await setFields(tool, { buildStyle: 'road', rndLen: 3000, rndSeed: 7, rndCurves: 1, rndHills: 1 });
    await tool.evaluate(() => randomTrack(false));
    await settle(120000);
    const [, ms] = await timed(step, async () => { await setFields(tool, { buildScenery: st, buildEnv: env, buildSceneryDensity: 100, buildScenerySpread: 40 }); return settle(120000); });
    const info = await tool.evaluate(() => ({ n: state.build.scenery.length, text: $('buildSceneryInfo').textContent, pieces: build.pieces.length }));
    if (info.n > 20600) issue(`${info.n} scenery parts, over the cap`);
    if (!info.n) issue('no scenery');
    const d = await checkCode({ starts: 1 });
    console.log(`  · ${step}: ${ms} ms, ${info.text} ${d?.n} parts`);
    await checkErrors();
  }
  await setFields(tool, { buildScenery: 'none' });
  await settle(60000);

  // extra blocks: every 10th block type, then big counts
  const opts = await tool.evaluate(() => [...$('exBlock').options].map(o => o.value));
  const picks = [...opts.filter((_, i) => i % 10 === 0).map(v => [v, 1, 1, 1]), [opts[0], 500, 1, 1], [opts[0], 500, 500, 1]];
  for (const [id, ne, nn, ny] of picks) {
    step = `build extra #${id} ${ne}×${nn}×${ny}`;
    await tool.evaluate(() => setRecipe('S3 L2 S3'));
    await setFields(tool, { exBlock: id, exE: 3, exN: 2, exY: 0, exCountE: ne, exCountN: nn, exCountY: ny });
    const [, ms] = await timed(step, async () => { await tool.evaluate(() => addExtra()); return settle(120000); });
    const d = await checkCode({ starts: 1 });
    console.log(`  · ${step}: ${ms} ms, ${d?.n} parts`);
    await checkErrors();
    await tool.evaluate(() => { build.extras.length = 0; rebuildTrack(); });
  }
}

// ── KML ────────────────────────────────────────────────────────────────────
async function kmlTests() {
  await tool.evaluate(() => switchMode('kml'));
  const kmlDoc = coords => `<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><LineString><coordinates>${coords}</coordinates></LineString></Placemark></Document></kml>`;
  const line = (n, f) => Array.from({ length: n }, (_, i) => f(i).join(',')).join(' ');
  const cases = {
    'not xml': 'this is not xml <<<',
    'empty kml': '<kml></kml>',
    'no coordinates': kmlDoc(''),
    'one point': kmlDoc('-122.08,37.42,0'),
    'two same points': kmlDoc('-122.08,37.42,0 -122.08,37.42,0'),
    'short line': kmlDoc(line(2, i => [-122.08 + i * 0.001, 37.42, 0])),
    'circle 50 pts': kmlDoc(line(51, i => [-122.08 + 0.003 * Math.cos(i / 50 * 2 * Math.PI), 37.42 + 0.003 * Math.sin(i / 50 * 2 * Math.PI), 0])),
    'zigzag hairpins': kmlDoc(line(40, i => [-122.08 + i * 0.0002, 37.42 + (i % 2) * 0.002, 0])),
    'long 20000 pts': kmlDoc(line(20000, i => [-122.08 + i * 0.00002, 37.42 + 0.002 * Math.sin(i / 300), 0])),
    '1000 km': kmlDoc(line(3, i => [-122 + i * 5, 37.42, 0])),
    'antimeridian': kmlDoc('179.999,10,0 -179.999,10,0 -179.99,10.01,0'),
    'pole': kmlDoc(line(5, i => [i * 0.01, 89.999, 0])),
    'garbage numbers': kmlDoc('a,b,c 1,2 NaN,NaN,0 -122.08,37.42'),
    'stray point in the middle': kmlDoc(line(40, i => i === 17 ? [2.35, 48.85, 0] : [-122.08 + i * 0.0005, 37.42, 0])),
    'stray first point': kmlDoc('0,0,0 ' + line(40, i => [-122.08 + i * 0.0005, 37.42 + 0.0002 * i, 0])),
    'altitudes': kmlDoc(line(30, i => [-122.08 + i * 0.0005, 37.42, i * 50])),
  };
  for (const elev of [false, true]) for (const [name, txt] of Object.entries(cases)) {
    step = `kml ${name}${elev ? ' +elevation' : ''}`;
    const f = path.join(S, name.replace(/\W+/g, '_') + '.kml');
    fs.writeFileSync(f, txt);
    await setFields(tool, { useElevation: elev });
    tool.elevation = (e, n) => 30 * Math.sin(e / 200);
    const [, ms] = await timed(step, async () => {
      if (elev) await (await tool.$('#fileInput')).uploadFile(f);   // as a file
      else await setFields(tool, { kmlInput: txt });                 // pasted
      await sleep(900);
      return settle(120000);
    });
    const info = await tool.evaluate(() => ({ log: $('logBox').textContent, code: !!state.code, warn: $('kmlWarn').hidden ? '' : $('kmlWarn').textContent }));
    const d = info.code ? await checkCode({ starts: 1 }) : null;
    console.log(`  · ${step}: ${ms} ms, ${d?.n ? d.n + ' parts' + (d.overlaps ? `, ${d.overlaps} overlapping tiles` : '') : d ? 'code' : 'no code'}, log "${info.log.slice(0, 90)}"${info.warn ? `, warning "${info.warn.slice(0, 160)}"` : ''}`);
    if (/stray/.test(name) && !/stray point/.test(info.warn)) issue('stray point not reported');
    await checkErrors();
  }
  for (const [rw, ta] of [[1, 0], [50, 180], [-3, -10], ['', ''], [1e6, 1e6]]) {
    step = `kml road width ${rw} turn ${ta}`;
    await setFields(tool, { useElevation: false, roadWidth: rw, turnAngle: ta });
    await settle(60000);
    if (rw === 1e6) {   // no limit on the box: a road a million blocks wide is past what the browser holds - said plainly
      const log = await tool.evaluate(() => $('logBox').textContent);
      if (!/Too big for the browser/.test(log)) issue(`road width 1e6: expected "too big for the browser", log "${log}"`);
      await checkCode({ none: true });
    } else await checkCode({ starts: 1 });
    await checkErrors();
  }
}

// ── 3D models ──────────────────────────────────────────────────────────────
/** Binary STL from triangles [[9 numbers], rgb | null] (VisCAM colours when any triangle has one). */
function stlFile(name, tris) {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach(([v, rgb], i) => {
    const o = 84 + i * 50;
    v.forEach((x, k) => buf.writeFloatLE(x, o + 12 + k * 4));
    if (rgb) { const c = rgb.map(x => Math.round(x * 31 / 255)); buf.writeUInt16LE(0x8000 | c[0] << 10 | c[1] << 5 | c[2], o + 48); }
  });
  const f = path.join(S, name);
  fs.writeFileSync(f, buf);
  return f;
}
/** A box, each face its own colour (null: no colours). */
function boxTris(size = [1, 1, 1], colours = null) {
  const out = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    const u = (a + 1) % 3, w = (a + 2) % 3, rgb = colours ? colours[a * 2 + side] : null;
    const P = (pu, pw) => { const p = [0, 0, 0]; p[a] = side * size[a]; p[u] = pu * size[u]; p[w] = pw * size[w]; return p; };
    out.push([[...P(0, 0), ...P(1, 0), ...P(1, 1)], rgb], [[...P(0, 0), ...P(1, 1), ...P(0, 1)], rgb]);
  }
  return out;
}
/** A UV sphere with about n triangles, coloured in latitude bands. */
function sphereTris(n) {
  const rings = Math.max(4, Math.round(Math.sqrt(n / 2))), segs = rings * 2 - 0, out = [];
  const pt = (r, s) => { const th = Math.PI * r / rings, ph = 2 * Math.PI * s / segs; return [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)]; };
  const bands = [[231, 213, 159], [45, 148, 173], [102, 41, 48], [54, 140, 85]];
  for (let r = 0; r < rings; r++) for (let s = 0; s < segs; s++) {
    const c = bands[Math.floor(r / rings * 4)];
    out.push([[...pt(r, s), ...pt(r + 1, s), ...pt(r + 1, s + 1)], c], [[...pt(r, s), ...pt(r + 1, s + 1), ...pt(r, s + 1)], c]);
  }
  return out;
}
async function uploadModel(...files) {
  tool.toolErrors.length = 0;
  await tool.evaluate(() => { $('logBox').textContent = ''; });
  await (await tool.$('#modelUpload')).uploadFile(...files);
  await tool.waitForFunction(() => $('logBox').textContent !== '' && !/Reading/.test($('modelBadge').textContent), { timeout: 60000, polling: 100 }).catch(() => issue('no reaction to the file within 60 s'));
}
/** Wait for the blocks and the code; check the code against the voxel count. */
async function modelSettled(label) {
  const t0 = Date.now();
  try {
    // (the blocks built for the settings as they are now, not the ones before a change was picked up)
    await tool.waitForFunction(() => !modelState.workerBusy && !modelState.pending && !$('modelBadge').textContent.startsWith('Building') 
      && (!modelState.mesh || modelState.voxKey === modelKey(modelLayout()) || /Too big/.test($('modelBadge').textContent)), { timeout: 60000, polling: 200 });
  } catch { issue(`${label}: blocks not built within 60 s`); }
  const ms = await settle(60000) + (Date.now() - t0);
  const s = await tool.evaluate(() => ({ n: modelState.vox?.n ?? null, side: modelState.layout?.side, badge: $('modelBadge').textContent,
    current: modelState.voxKey === modelKey(modelState.layout), fit: !!modelState.vox?.fit, code: state.code.length }));
  return { ...s, ms };
}
async function modelTests() {
  await tool.evaluate(() => switchMode('model'));
  const pal = [[54, 140, 85], [113, 59, 156], [231, 213, 159], [25, 29, 34], [45, 148, 173], [102, 41, 48]];
  const box = stlFile('box.stl', boxTris([2, 1, 1.2], pal));

  // all shapes (the default): small to medium sizes, timed; then Blocks only for the rest
  step = 'model box from all shapes';
  await uploadModel(box);
  for (const size of [1, 2, 4, 12, 30]) {
    await setVal('modelSizeValue', size, 'change');
    const s = await modelSettled(`all shapes, size ${size}`);
    if (!s.current || !s.fit) issue(`all shapes, size ${size}: not built from all shapes ("${s.badge}")`);
    if (s.ms > 30000) issue(`all shapes, size ${size} took ${(s.ms / 1000).toFixed(1)} s`);
    const d = await checkCode({ parts: s.n + 1, starts: 1 });
    console.log(`    all shapes, size ${size}: ${s.n} parts, ${(s.ms / 1000).toFixed(1)} s, ${d?.decoded === true ? 'game decodes it' : 'not decoded'}`);
    await checkErrors();
  }
  await setVal('modelShapes', 'blocks', 'change');

  step = 'model box at extreme sizes';
  for (const size of [1, 2, 4, 30, 120, 200]) {
    await setVal('modelSizeValue', size, 'change');
    const s = await modelSettled(`size ${size}`);
    if (!s.current) issue(`size ${size}: the blocks do not match the settings`);
    if (s.ms > 20000) issue(`size ${size} took ${(s.ms / 1000).toFixed(1)} s`);
    const d = await checkCode({ parts: s.n + 1, starts: 1 });   // (Blocks overlap: "block mixing")
    console.log(`    size ${size}: ${s.n} blocks, ${(s.ms / 1000).toFixed(1)} s, ${d?.decoded === true ? 'game decodes it' : 'not decoded'}`);
    await checkErrors();
  }

  // no size limit: a big model is built (with a warning); one past the browser's memory says so
  step = 'model big size';
  await setVal('modelShapes', 'fit', 'change');   // (too big to fit to the unit: flat Blocks, with a note)
  await setVal('modelSizeValue', 400, 'change');
  const big = await modelSettled('size 400');
  const bigWarn = await tool.evaluate(() => $('modelWarn').hidden ? '' : $('modelWarn').textContent);
  console.log(`    size 400: ${big.n} blocks, ${(big.ms / 1000).toFixed(1)} s, warning "${bigWarn}"`);
  if (!big.current || !big.n) issue(`size 400: not built ("${big.badge}")`);
  if (!/Big:/.test(bigWarn)) issue(`size 400 (${big.n} blocks): no "big" warning`);
  if (big.fit || !/flat Blocks/.test(bigWarn)) issue(`size 400 with all shapes: expected flat Blocks on the block grid, with a note ("${bigWarn}")`);
  await checkCode({ parts: big.n + 1, starts: 1 });
  await checkErrors();
  step = 'model past the browser memory';
  await setVal('modelSizeValue', 6000, 'change');
  const huge = await modelSettled('size 6000');
  console.log(`    size 6000: "${huge.badge}"`);
  if (!/Too big for the browser/.test(huge.badge)) issue(`size 6000: expected "too big for the browser's memory", got "${huge.badge}" (${huge.n} blocks)`);
  await checkCode({ none: true });
  await checkErrors();
  await setVal('modelShapes', 'blocks', 'change');

  step = 'model rapid turning and resizing';
  for (let i = 0; i < 25; i++) {
    await tool.evaluate(i => {
      const r = () => Math.round(Math.random() * 360 - 180);
      for (const id of ['modelSpin', 'modelPitch', 'modelRoll']) { $(id).value = r(); $(id).dispatchEvent(new Event('input')); }
      if (i % 5 === 0) { $('modelSizeValue').value = 5 + Math.floor(Math.random() * 40); $('modelSizeValue').dispatchEvent(new Event('change')); }
      if (i % 7 === 0) { $('modelUp').value = ['x', 'y', 'z'][i % 3]; $('modelUp').dispatchEvent(new Event('change')); }
    }, i);
    await sleep(40);
  }
  {
    const s = await modelSettled('after churn');
    if (!s.current) issue('after rapid turning the blocks do not match the last settings');
    await checkCode({ parts: s.n + 1, starts: 1 });
    await checkErrors();
  }

  step = 'model big sphere (200k triangles) at 100 blocks';
  await setVal('modelSizeValue', 30, 'change');
  await uploadModel(stlFile('sphere.stl', sphereTris(200000)));
  await tool.evaluate(() => { for (const id of ['modelSpin', 'modelPitch', 'modelRoll']) { $(id).value = 0; $(id).dispatchEvent(new Event('input')); } });
  await setVal('modelSizeValue', 100, 'change');
  {
    const s = await modelSettled('sphere');
    if (s.ms > 20000) issue(`sphere at 100 blocks took ${(s.ms / 1000).toFixed(1)} s`);
    console.log(`    sphere: ${s.n} blocks, ${(s.ms / 1000).toFixed(1)} s`);
    await checkCode({ parts: s.n + 1, starts: 1 });
    await checkErrors();
  }
  step = 'model big sphere from all shapes at 30 blocks';
  await setVal('modelSizeValue', 30, 'change');
  await setVal('modelShapes', 'fit', 'change');
  {
    const s = await modelSettled('sphere, all shapes');
    if (!s.fit) issue(`sphere, all shapes: not built from all shapes ("${s.badge}")`);
    if (s.ms > 45000) issue(`sphere from all shapes at 30 blocks took ${(s.ms / 1000).toFixed(1)} s`);
    console.log(`    sphere, all shapes: ${s.n} parts, ${(s.ms / 1000).toFixed(1)} s`);
    await checkCode({ parts: s.n + 1, starts: 1 });
    await checkErrors();
  }
  await setVal('modelShapes', 'blocks', 'change');

  step = 'model hostile files';
  const bad = {
    'empty.stl': Buffer.alloc(0), 'garbage.stl': Buffer.from(Array.from({ length: 999 }, () => Math.random() * 256 | 0)),
    'notzip.3mf': Buffer.from('this is not a zip'), 'nofaces.obj': Buffer.from('v 0 0 0\nv 1 0 0\n'),
    'truncated.ply': Buffer.from('ply\nformat binary_little_endian 1.0\nelement vertex 100\nproperty float x\nproperty float y\nproperty float z\nelement face 50\nproperty list uchar int vertex_indices\nend_header\n\x00\x00'),
    'nan.stl': Buffer.from('solid x\nfacet normal 0 0 0\nouter loop\nvertex nan 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n'),
    'notes.txt': Buffer.from('hello'),
  };
  const before = await tool.evaluate(() => modelState.mesh?.name);
  for (const [name, data] of Object.entries(bad)) {
    const f = path.join(S, name);
    fs.writeFileSync(f, data);
    consoleErrors.length = 0;
    await uploadModel(f);
    const r = await tool.evaluate(() => ({ msg: $('modelFileError').hidden ? '' : $('modelFileError').textContent, toast: $('toast').textContent, mesh: modelState.mesh?.name }));
    console.log(`    ${name}: "${r.msg.slice(0, 140)}"`);
    if (r.mesh !== before) issue(`${name}: the last good model was replaced (now ${r.mesh})`);
    if (!r.msg) issue(`${name}: no message in the model panel`);
    if (!r.msg.includes(name)) issue(`${name}: the message doesn't name the file: "${r.msg}"`);
    if (/undefined|null|NaN|\bat\b.*:\d+|Error:/.test(r.msg)) issue(`${name}: unclear message "${r.msg}"`);
    await checkErrors();
  }

  step = 'model textures';
  const write = files => Object.entries(files).map(([n, b]) => { const f = path.join(S, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); return f; });
  {
    const TEAL = [45, 148, 173];
    const tb = texturedBox([2, 1.2, 1], { '+x': pal[0], '-x': pal[1], '+y': pal[2], '-y': pal[3], '+z': TEAL, '-z': pal[5] });
    /** Share of the blocks on the front (+z) face shown in the block colour nearest teal. */
    const frontTeal = () => tool.evaluate(t => {
      const { vox } = modelState, { palette, idx } = modelState.colours;
      const tealIdx = palette.reduce((b, p, i) => { const d = p.rgb.reduce((s, c, k) => s + (c - t[k]) ** 2, 0); return d < b.d ? { d, i } : b; }, { d: Infinity }).i;
      let n = 0, ok = 0;
      if (vox.fit) {
        // fitted to the unit: the frontmost parts
        let mz = -Infinity;
        for (let i = 0; i < vox.n; i++) mz = Math.max(mz, vox.parts[i * 4 + 3]);
        for (let i = 0; i < vox.n; i++) if (vox.parts[i * 4 + 3] === mz) { n++; if (idx[i] === tealIdx) ok++; }
      } else for (let i = 0; i < vox.n; i++) if (vox.faces[i] === 16) { n++; if (idx[i] === tealIdx) ok++; }
      return n ? ok / n : 0;
    }, TEAL);
    // a photo-sized texture (5000 × 3000, not a power of two): kept smaller, the front still teal
    const W = 5000, H = 3000, big = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) { const sy = Math.floor(y * 32 / H); for (let x = 0; x < W; x++) { const s = (sy * 64 + Math.floor(x * 64 / W)) * 4; big.set(tb.atlas.rgba.subarray(s, s + 4), (y * W + x) * 4); } }
    let t0 = Date.now();
    await uploadModel(...write(gltfBox({ ...tb, atlas: { w: W, h: H, rgba: big } }, { name: 'bigtex' })));
    await setVal('modelSizeValue', 60, 'change');
    let s = await modelSettled('big texture');
    const kept = await tool.evaluate(() => modelState.mesh.textures?.map(t => t && [t.w, t.h]));
    const ft = await frontTeal();
    console.log(`    5000 × 3000 texture: kept at ${JSON.stringify(kept)}, ${s.n} blocks, ${((Date.now() - t0) / 1000).toFixed(1)} s, front ${Math.round(ft * 100)} % teal`);
    if (!kept?.[0] || Math.max(...kept[0]) > 2048 || kept[0].some(v => (v & (v - 1)) !== 0)) issue(`big texture kept at ${JSON.stringify(kept)} (want ≤ 2048, powers of two)`);
    if (ft < 0.9) issue(`textured box: only ${Math.round(ft * 100)} % of the front blocks are teal`);
    if (Date.now() - t0 > 30000) issue(`big texture took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await checkCode({ parts: s.n + 1, starts: 1 });
    await checkErrors();
    // turning churn with a textured model (the worker is replaced mid-build, textures and all), then the model view
    for (let i = 0; i < 12; i++) { await tool.evaluate(a => { $('modelSpin').value = a; $('modelSpin').dispatchEvent(new Event('input')); }, (i * 37) % 360 - 180); await sleep(40); }
    await tool.evaluate(() => { $('modelSpin').value = 0; $('modelSpin').dispatchEvent(new Event('input')); });
    s = await modelSettled('textured turning churn');
    if (!s.current) issue('textured model: after turning, the blocks do not match the settings');
    if (await frontTeal() < 0.9) issue('textured model: front no longer teal after turning back');
    await setVal('modelShow', 'mesh', 'change'); await sleep(300); await setVal('modelShow', 'blocks', 'change');
    await checkErrors();
    // a model with its texture inside a .zip, and in a folder path with a space (by relative path)
    const objFiles = objBox(tb, { imageName: 'tex/atlas map.png', mapLine: 'map_Kd tex/atlas map.png' });
    t0 = Date.now();
    await uploadModel(...write({ 'zipped.zip': zipFile(Object.entries(objFiles).map(([n, b]) => ['my model/' + n, b, true])) }));
    s = await modelSettled('zipped OBJ');
    const zinfo = await tool.evaluate(() => $('modelInfo').textContent);
    if (!/texture/.test(zinfo) || await frontTeal() < 0.9) issue(`OBJ + MTL + texture in a .zip: not textured ("${zinfo}")`);
    await checkErrors();
  }
  step = 'model textured files, damaged';
  {
    const tb = texturedBox([1, 1, 1], { '+x': pal[0], '-x': pal[1], '+y': pal[2], '-y': pal[3], '+z': pal[4], '-z': pal[5] });
    const good = gltfBox(tb, { name: 'ok' })['ok.glb'];
    const sep = gltfBox(tb, { name: 'sep', format: 'gltf' });
    const badAccessor = JSON.parse(sep['sep.gltf']); badAccessor.accessors[0].count = 1e6;
    const files = {
      'cut.glb': good.subarray(0, good.length >> 1), 'badjson.glb': Buffer.concat([good.subarray(0, 20), Buffer.from('{{{{'), good.subarray(24)]),
      'nobin.gltf': sep['sep.gltf'], 'notjson.gltf': Buffer.from('<html>not glTF</html>'),
      'overrun.gltf': Buffer.from(JSON.stringify(badAccessor).replace('sep.bin', 'overrun.bin')), 'overrun.bin': sep['sep.bin'],
      'nomodel.zip': zipFile([['readme.txt', 'hello', true], ['pic.png', sep['atlas.png'], false]]), 'broken.zip': Buffer.from('PK\x03\x04 this is not really a zip'),
    };
    const before = await tool.evaluate(() => modelState.mesh?.name);
    for (const [name, data] of Object.entries(files)) {
      if (name === 'overrun.bin') continue;
      const list = [path.join(S, name)];
      fs.writeFileSync(list[0], data);
      if (name === 'overrun.gltf') { list.push(path.join(S, 'overrun.bin')); fs.writeFileSync(list[1], files['overrun.bin']); }
      await uploadModel(...list);
      const r = await tool.evaluate(() => ({ msg: $('modelFileError').hidden ? '' : $('modelFileError').textContent, mesh: modelState.mesh?.name }));
      console.log(`    ${name}: "${r.msg.slice(0, 150)}"`);
      if (r.mesh !== before) issue(`${name}: the last good model was replaced (now ${r.mesh})`);
      if (!r.msg) issue(`${name}: no message in the model panel`);
      if (/undefined|null|NaN|\bat\b.*:\d+|Error:|Unexpected token/.test(r.msg)) issue(`${name}: unclear message "${r.msg}"`);
      await checkErrors();
    }
    // a texture that isn't an image: the model loads, plain, with a note
    sep['atlas.png'] = Buffer.from('this is not a picture');
    await uploadModel(...write(Object.fromEntries(Object.entries(sep).map(([n, b]) => ['badimg/' + n, b]))));
    const r = await tool.evaluate(() => ({ info: $('modelInfo').textContent, mesh: modelState.mesh?.name }));
    console.log(`    damaged texture image: "${r.info.slice(0, 160)}"`);
    if (r.mesh !== 'sep.gltf' || !/read texture atlas\.png/.test(r.info)) issue(`damaged texture image: "${r.info}" (model ${r.mesh})`);
    await checkErrors();
    await uploadModel(box);
    await modelSettled('back to the box');
  }

  step = 'model colour warning';
  await setVal('modelSizeValue', 12, 'change');
  await uploadModel(stlFile('hard.stl', boxTris([1, 1, 1], Array(6).fill([255, 0, 255]))));
  await modelSettled('hard colours');
  if (await tool.evaluate(() => $('modelColorWarn').hidden)) issue('a magenta model gave no colour warning');
  await uploadModel(box);
  await modelSettled('palette colours');
  if (!(await tool.evaluate(() => $('modelColorWarn').hidden))) issue('a model in block colours gave a colour warning');
  await setVal('modelColours', 'one');
  await modelSettled('one colour');
  if (!(await tool.evaluate(() => $('modelColorWarn').hidden))) issue('one-colour mode still shows the colour warning');
  await checkErrors();

  step = 'model mode switching while building';
  await setVal('modelSizeValue', 150, 'change');
  await tool.evaluate(() => { switchMode('pixel'); switchMode('model'); switchMode('build'); switchMode('model'); });
  {
    const s = await modelSettled('mode switching');
    if (!s.current) issue('after switching modes mid-build the blocks do not match');
    await checkCode({ parts: s.n + 1, starts: 1 });
    await checkErrors();
  }
}

// ── Track Editor ───────────────────────────────────────────────────────────
async function editorTests() {
  await tool.evaluate(() => switchMode('build'));
  await setFields(tool, { buildStyle: 'road', buildScenery: 'none' });
  await tool.evaluate(() => setRecipe('S4 R2 U1 S3 L1 S3 D1 S4'));
  await settle(60000);
  const small = await tool.evaluate(() => state.code);
  await setFields(tool, { rndLen: 3000, rndSeed: 7, rndCurves: 1, rndHills: 1 });
  await tool.evaluate(() => randomTrack(false));
  await settle(120000);
  const big = await tool.evaluate(() => state.code);
  await tool.evaluate(() => switchMode('edit'));
  const load = code => tool.evaluate(async c => {
    const t0 = performance.now(); await editLoadCode(c, { quiet: true });
    return { ms: Math.round(performance.now() - t0), parts: EDIT.track?.parts.length, err: $('editError').hidden ? '' : $('editError').textContent };
  }, code);
  // hostile codes: a message every time, never a JS error; good ones (whitespace, line breaks) load
  for (const [label, code, good] of [['empty', ''], ['spaces', '   '], ['prefix only', 'PolyTrack1'], ['other version', 'PolyTrack3abc'], ['emoji', '🚗'.repeat(1000)],
    ['1 MB of letters', 'PolyTrack1' + 'a'.repeat(1e6)], ['line breaks every 60', small.replace(/(.{60})/g, '$1\n'), true], ['spaces around', `  ${small}\n\n`, true],
    ['twice in a row', small + small], ['cut short', small.slice(0, -10)], ['one letter changed', small.slice(0, 40) + (small[40] === 'a' ? 'b' : 'a') + small.slice(41)]]) {
    step = `editor code: ${label}`;
    await tool.evaluate(() => { EDIT.track = null; });
    const r = await load(code);
    if (good && !r.parts) issue(`does not load: ${r.err}`);
    if (!r.parts && !r.err) issue('no track and no message');
    if (r.ms > 20000) issue(`took ${r.ms} ms`);
    console.log(`  · ${step}: ${r.parts ? r.parts + ' parts' : 'says "' + r.err + '"'} (${r.ms} ms)`);
    await checkErrors();
  }

  step = 'editor: every item at its biggest on a 3000-piece track';
  {
    const r = await load(big);
    const pic = await makeImage('editor-pic.png', 320, 240, 'gradient');
    for (const input of ['#editAddPreview', '#editAddPainting']) {
      const n = await tool.evaluate(() => EDIT.items.length);
      await (await tool.$(input)).uploadFile(pic);
      await tool.waitForFunction(n => EDIT.items.length > n, { timeout: 60000 }, n).catch(() => issue(`${input}: no item added`));
      await tool.evaluate(() => editSet('res', 256));
    }
    await tool.evaluate(() => { editAddModel(); editAddScenery(); editSet('density', 100); editSet('spread', 40); });
    const [, ms] = await timed(step, () => settle(180000));
    const info = await tool.evaluate(() => ({ items: EDIT.items.map(i => `${i.type} ${i.lines.reduce((m, l) => m + (l.packed ? l.packed.length / 3 : l.points.length), 0)} parts, clash ${editClashes(i)}`), added: EDIT.items.reduce((n, it) => n + it.lines.reduce((m, l) => m + (l.packed ? l.packed.length / 3 : l.points.length), 0), 0) }));
    if (info.items.some(t => !t.endsWith('clash 0'))) issue('an item on the track: ' + info.items.join('; '));
    const d = await checkCode({ starts: 1, parts: r.parts + info.added });
    console.log(`  · ${step}: ${ms} ms; ${info.items.join('; ')}; ${d?.n ?? d?.decoded} parts in the code`);
    await checkErrors();
  }

  step = 'editor: rapid changes (seed, moves, views)';
  {
    const t0 = Date.now(), slow = {};
    for (let i = 0; i < 40; i++) {
      const ms = await tool.evaluate(i => {
        const t = [performance.now()];
        EDIT.sel = i % EDIT.items.length;
        const it = EDIT.items[EDIT.sel];
        if (it.type === 'scenery') editSet('seed', i);
        else if (it.type === 'preview') editSet('px', it.px + 3);
        else if (it.type === 'painting') editSet('push', (i * 7) % 60 - 10);
        else editTurnModel(1);
        t.push(performance.now());
        editSetView(['map', '3d', 'start'][i % 3]);
        t.push(performance.now());
        return { [it.type]: t[1] - t[0], ['view ' + ['map', '3d', 'start'][i % 3]]: t[2] - t[1] };
      }, i);
      for (const [k, v] of Object.entries(ms)) slow[k] = Math.max(slow[k] || 0, Math.round(v));
    }
    console.log(`    slowest of each: ${JSON.stringify(slow)} ms`);
    for (const [k, v] of Object.entries(slow)) if (v > 10000) issue(`${k} took ${(v / 1000).toFixed(1)} s`);
    await tool.evaluate(() => editSetView('map'));
    await settle(180000);
    const d = await checkCode({ starts: 1 });
    console.log(`  · ${step}: ${Date.now() - t0} ms, ${d?.n ?? d?.decoded} parts`);
    await checkErrors();
  }

  step = 'editor: another track loaded with the items in place';
  {
    const r = await load(small);
    await settle(120000);
    const clash = await tool.evaluate(() => EDIT.items.map(i => editClashes(i)).reduce((a, b) => a + b, 0));
    if (clash) issue(`${clash} item tiles on the new track`);
    await checkCode({ starts: 1 });
    console.log(`  · ${step}: ${r.parts} track parts, ${clash} clashes`);
    await checkErrors();
  }

  step = 'editor: two codes loaded at once (the last one wins)';
  {
    const n = await tool.evaluate(async (a, b) => { const p = editLoadCode(a, { quiet: true }); await editLoadCode(b, { quiet: true }); await p; return EDIT.track.parts.length; }, big, small);
    const want = (await load(small)).parts;
    if (n !== want) issue(`the track shown has ${n} parts, the last code ${want}`);
    await settle(120000);
    await checkErrors();
  }

  step = 'editor: everything removed';
  {
    await tool.evaluate(() => { while (EDIT.items.length) editRemoveItem(0); });
    await settle(60000);
    const n = (await load(small)).parts;
    await settle(60000);
    await checkCode({ starts: 1, parts: n });
    await checkErrors();
  }

  step = 'editor: items with no track';
  await tool.evaluate(() => { EDIT.track = null; editAddScenery(); editAddModel(); editRefresh(); });
  await settle(60000);
  await checkErrors();
}

// ── Test Tracks ────────────────────────────────────────────────────────────
async function testsTabTests() {
  await tool.evaluate(() => switchMode('tests'));
  const list = await tool.evaluate(() => testTracks().map(t => ({ name: t.name, parts: t.parts })));
  for (let i = 0; i < list.length; i++) {
    step = `tests tab: ${list[i].name}`;
    await tool.evaluate(i => selectTestTrack(i), i);
    await settle(60000);
    await checkCode({ starts: 1, parts: list[i].parts });
    await checkErrors();
  }
  step = 'tests tab: copy the lines (clipboard blocked on file://)';
  for (const all of [false, true]) {
    await tool.evaluate(all => copyReplayLine(all), all);
    await sleep(500);
    const box = await tool.evaluate(() => ({ shown: !$('ttLineBox').hidden, len: $('ttLineBox').value.length, toast: $('toast').textContent }));
    if (!box.shown && !/Copied/.test(box.toast)) issue(`no line to copy (${box.toast})`);
    console.log(`  · ${step} (${all ? 'all' : 'one'}): ${box.shown ? `box with ${box.len.toLocaleString()} characters` : box.toast}`);
    await checkErrors();
  }
}

// ── Whole page ─────────────────────────────────────────────────────────────
async function pageTests() {
  step = 'page mode/theme/resize churn';
  for (let i = 0; i < 30; i++) {
    await tool.evaluate(i => { switchMode(['kml', 'build', 'pixel', 'model', 'edit', 'tests'][i % 6]); if (i % 6 === 0) $('themeBtn').click(); }, i);
    if (i % 5 === 0) await tool.setViewport({ width: [1280, 390, 1024, 800, 1920][i % 5 === 0 ? (i / 5) % 5 : 0], height: [800, 844, 600, 600, 1080][(i / 5) % 5] });
  }
  await tool.setViewport({ width: 1280, height: 800 });
  await settle(60000);
  await checkErrors();
  step = 'page copy / download with and without code';
  for (const m of ['kml', 'build', 'pixel', 'model', 'edit', 'tests']) {
    await tool.evaluate(m => switchMode(m), m);
    await tool.evaluate(() => { try { copyCode(); } catch (e) { console.error('copy threw ' + e.message); } });
    await sleep(300);
    await checkErrors();
  }
}

const sections = { pixel: pixelTests, build: builderTests, kml: kmlTests, model: modelTests, edit: editorTests, tests: testsTabTests, page: pageTests };
for (const [name, fn] of Object.entries(sections)) {
  if (only && !only.split(',').includes(name)) continue;
  console.log(`\n▶ ${name}`);
  try { await fn(); } catch (e) { issue('stress script crashed: ' + e.message.split('\n')[0]); }
}
await browser.close();
console.log(`\n══ ${issues.length} issue(s) ══`);
for (const i of issues) console.log(' - ' + i);
fs.writeFileSync(path.join(S, 'issues.json'), JSON.stringify(issues, null, 1));
