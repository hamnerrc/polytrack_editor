// Every file type through the page's own file inputs, in a browser (no game; a few minutes):
//  · KML tab: .kml (Google Earth / My Maps paths), .xml, Google Earth GPS tracks (<gx:Track>), .kmz (zipped);
//    damaged, empty and not-KML files get a plain message
//  · Pixel Art: PNG, JPEG, WebP, GIF, BMP, SVG; a damaged image and a text file get a plain message
//  · 3D Model: STL (ascii, binary, VisCAM colours), 3MF, GLB, glTF + .bin + image, embedded glTF, OBJ + MTL + PNG,
//    OBJ + MTL + TGA, PLY (with its texture), a .zip of an OBJ with its files, a dropped folder; damaged,
//    empty, wrong and lone-texture files get a plain message
//  · Track Editor: this site's codes and the game's own exports (out/game-export-*.txt, saved by run.mjs),
//    damaged codes; pictures added in PNG / JPEG, a damaged picture
// For every good file: a track code comes out, with no JS errors; for every bad one: a message in the log
// (or the editor's error line) and no JS errors.
//   node files-sweep.mjs [filter]
import fs from 'node:fs';
import path from 'node:path';
import { launch, openTool, OUT, sleep, kml } from './lib.mjs';
import { png, tga, zip, texturedBox, gltfBox, objBox, plyBox, threeMFBox } from './model-gen.mjs';

const filter = (process.argv[2] || '').toLowerCase();
const DIR = path.join(OUT, 'files');
fs.mkdirSync(DIR, { recursive: true });
const write = (name, buf) => { const f = path.join(DIR, name); fs.writeFileSync(f, buf); return f; };
const results = [];
let failed = 0;
const report = (name, ok, info) => { results.push({ name, ok, info }); if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${info}${process.env.SWEEP_DEBUG ? ` (${at()})` : ''}`); };

// ── generated files ──
const box = texturedBox([2, 1.2, 1], { '+x': [54, 140, 85], '-x': [113, 59, 156], '+y': [231, 213, 159], '-y': [25, 29, 34], '+z': [45, 148, 173], '-z': [41, 54, 132] });
function stlAscii() {
  const t = [];
  for (let i = 0; i < box.idx.length; i += 3) {
    const v = [0, 1, 2].map(k => [...box.pos.slice(box.idx[i + k] * 3, box.idx[i + k] * 3 + 3)]);
    t.push(`facet normal 0 0 0\n outer loop\n${v.map(p => `  vertex ${p.join(' ')}`).join('\n')}\n endloop\nendfacet`);
  }
  return Buffer.from(`solid box\n${t.join('\n')}\nendsolid box\n`);
}
function stlBinary(colours) {
  const n = box.idx.length / 3, buf = Buffer.alloc(84 + n * 50);
  buf.writeUInt32LE(n, 80);
  for (let i = 0; i < n; i++) {
    const o = 84 + i * 50;
    for (let k = 0; k < 3; k++) for (let a = 0; a < 3; a++) buf.writeFloatLE(box.pos[box.idx[i * 3 + k] * 3 + a], o + 12 + k * 12 + a * 4);
    if (colours) { const [r, g, b] = [[54, 140, 85], [113, 59, 156], [45, 148, 173]][i % 3]; buf.writeUInt16LE(0x8000 | (r >> 3) << 10 | (g >> 3) << 5 | (b >> 3), o + 48); }
  }
  if (colours) buf.write('COLOR=', 0);
  return buf;
}
function bmp(w, h, rgb) {
  const row = Math.ceil(w * 3 / 4) * 4, buf = Buffer.alloc(54 + row * h);
  buf.write('BM', 0); buf.writeUInt32LE(buf.length, 2); buf.writeUInt32LE(54, 10); buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18); buf.writeInt32LE(h, 22); buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28); buf.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = rgb(x, h - 1 - y), o = 54 + y * row + x * 3; buf[o] = b; buf[o + 1] = g; buf[o + 2] = r; }
  return buf;
}
const picture = (x, y) => y < 12 ? [60 + x * 4, 120, 230] : x < 16 ? [40, 160, 70] : [200, 60, 50];
const rgba = (w, h) => { const a = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { a.set([...picture(x, y), 255], (y * w + x) * 4); } return a; };
// a 4 × 4 GIF (two colours), made by hand: LZW codes with a 2-bit minimum
const GIF = Buffer.from('R0lGODlhBAAEAPEAAP8AAAAA/wAAAAAAACH5BAAAAAAALAAAAAAEAAQAAAIGhI8Gu+0FADs=', 'base64');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="#3a6ee8"/><circle cx="28" cy="10" r="6" fill="#f2e9a0"/><rect y="20" width="40" height="10" fill="#2f9a4a"/></svg>');
const PATH = [[0, 0], [300, 0], [300, 300], [0, 300], [0, 60]];
const KML = kml(PATH);
const gxTrack = () => {
  const coords = KML.match(/<LineString><coordinates>([^<]+)</)[1].trim().split(/\s+/).map(c => c.split(',').slice(0, 2).join(' ') + ' 0');
  return `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><Placemark><name>GPS</name><gx:Track>${coords.map((c, i) => `<when>2026-12-08T10:00:${String(i).padStart(2, '0')}Z</when>`).join('')}${coords.map(c => `<gx:coord>${c}</gx:coord>`).join('')}</gx:Track></Placemark></Document></kml>`;
};

const browser = await launch();
const tool = await openTool(browser);
await tool.setViewport({ width: 1300, height: 850 });
const T0 = Date.now(), at = () => `${((Date.now() - T0) / 1000).toFixed(0)} s`;
tool.on('framenavigated', f => { if (f === tool.mainFrame()) console.log(`!!! ${at()} the page navigated to ${f.url()}`); });
tool.on('error', e => console.log(`!!! ${at()} the page crashed: ${e.message}`));
tool.on('console', m => { if (process.env.SWEEP_DEBUG) console.log(`    [console ${m.type()}] ${m.text().slice(0, 200)}`); });
const errs = () => tool.toolErrors.splice(0);
// the message for a refused file: the status line in red, or the 3D Model tab's note ("… Still using …")
const pageErr = () => document.querySelector('#logBox .err')?.textContent || (!document.getElementById('modelFileError').hidden && document.getElementById('modelFileError').textContent) || '';
await tool.evaluate(`window.__pageErr = ${pageErr}`);
const clearLog = () => tool.evaluate(() => { document.getElementById('logBox').textContent = ''; document.getElementById('modelFileError').hidden = true; document.getElementById('toast').textContent = ''; });
const logErr = () => tool.evaluate(() => window.__pageErr());
async function upload(input, files) { await (await tool.$(input)).uploadFile(...files); }
async function settle(fn, arg, timeout = 120000) {
  try { await tool.waitForFunction(fn, { timeout, polling: 150 }, arg); return true; } catch { return false; }
}
const want = s => !filter || s.toLowerCase().includes(filter);

try {
  // ── KML ──
  await tool.evaluate(() => switchMode('kml'));
  const kmlCases = [
    ['KML: Google Earth path (.kml)', 'path.kml', Buffer.from(KML), true],
    ['KML: the same as .xml', 'path.xml', Buffer.from(KML), true],
    ['KML: Google Earth GPS track (gx:Track)', 'gps.kml', Buffer.from(gxTrack()), true],
    ['KML: zipped (.kmz)', 'path.kmz', zip([['doc.kml', Buffer.from(KML)]]), true],
    ['KML: damaged (cut short)', 'cut.kml', Buffer.from(KML.slice(0, 200)), false],
    ['KML: empty file', 'empty.kml', Buffer.alloc(0), false],
    ['KML: an XML file that is not KML', 'other.xml', Buffer.from('<?xml version="1.0"?><note><to>you</to></note>'), false],
    ['KML: a picture renamed .kml', 'pic.kml', png(8, 8, rgba(8, 8)), false],
  ];
  for (const [name, file, buf, good] of kmlCases) {
    if (!want(name)) continue;
    await tool.evaluate(() => { $('kmlInput').value = ''; state.code = ''; });
    await clearLog();
    await upload('#fileInput', [write(file, buf)]);
    const done = await settle(() => window.__pageErr() || (codeIsCurrent() && state.code && state.mode === 'kml'));
    const e = await logErr(), code = await tool.evaluate(() => codeIsCurrent() ? state.code : ''), js = errs();
    if (good) report(name, done && !e && code.startsWith('PolyTrack') && !js.length, e || js.join('; ') || `${code.length} characters of code`);
    else report(name, done && !!e && !js.length, e ? `says "${e}"` : js.length ? 'JS errors: ' + js.join('; ') : 'no message');
  }

  // ── Pixel Art ──
  await tool.evaluate(() => switchMode('pixel'));
  const browserImage = type => tool.evaluate(async t => {
    const c = document.createElement('canvas'); c.width = 32; c.height = 24;
    const g = c.getContext('2d'); g.fillStyle = '#3a6ee8'; g.fillRect(0, 0, 32, 12); g.fillStyle = '#2f9a4a'; g.fillRect(0, 12, 16, 12); g.fillStyle = '#c83c32'; g.fillRect(16, 12, 16, 12);
    const b = await new Promise(r => c.toBlob(r, t, 0.92));
    return [...new Uint8Array(await b.arrayBuffer())];
  }, type).then(a => Buffer.from(a));
  const imgCases = [
    ['Pixel Art: PNG', 'pic.png', png(32, 24, rgba(32, 24)), true],
    ['Pixel Art: JPEG', 'pic.jpg', await browserImage('image/jpeg'), true],
    ['Pixel Art: WebP', 'pic.webp', await browserImage('image/webp'), true],
    ['Pixel Art: GIF', 'pic.gif', GIF, true],
    ['Pixel Art: BMP', 'pic.bmp', bmp(32, 24, picture), true],
    ['Pixel Art: SVG', 'pic.svg', SVG, true],
    ['Pixel Art: damaged PNG', 'cut.png', png(32, 24, rgba(32, 24)).subarray(0, 60), false],
    ['Pixel Art: damaged WebP', 'cut.webp', (await browserImage('image/webp')).subarray(0, 80), false],
    ['Pixel Art: a text file', 'notes.png', Buffer.from('not a picture'), false],
  ];
  for (const [name, file, buf, good] of imgCases) {
    if (!want(name)) continue;
    await clearLog();
    await tool.evaluate(() => { state.pixelImageName = null; });
    await upload('#imgUpload', [write(file, buf)]);
    const done = await settle(f => window.__pageErr() || (state.pixelImageName === f && codeIsCurrent() && state.code), file);
    const e = await logErr(), r = await tool.evaluate(() => ({ code: codeIsCurrent() ? state.code : '', px: state.pixels && `${state.pixels.w} × ${state.pixels.h} blocks` })), js = errs();
    if (good) report(name, done && !e && r.code.startsWith('PolyTrack') && !js.length, e || js.join('; ') || `${r.px}, ${r.code.length} characters`);
    else report(name, done && !!e && !js.length, e ? `says "${e}"` : js.length ? 'JS errors: ' + js.join('; ') : 'no message');
  }

  // a JPEG without its end: it shows (maybe without its bottom), with a warning
  if (want('Pixel Art: JPEG cut short')) {
    await clearLog();
    const jpg = await browserImage('image/jpeg'), file = 'cutend.jpg';
    await tool.evaluate(() => { state.pixelImageName = null; });
    await upload('#imgUpload', [write(file, jpg.subarray(0, jpg.length - 2))]);
    const done = await settle(f => window.__pageErr() || (state.pixelImageName === f && codeIsCurrent() && state.code), file);
    const r = await tool.evaluate(() => ({ code: codeIsCurrent() ? state.code : '', toast: document.getElementById('toast').textContent })), e = await logErr(), js = errs();
    report('Pixel Art: JPEG cut short', done && !e && r.code.startsWith('PolyTrack') && /cut short/.test(r.toast) && !js.length, e || js.join('; ') || `builds, and warns: "${r.toast}"`);
  }

  // ── 3D Model ──
  await tool.evaluate(() => switchMode('model'));
  await tool.evaluate(() => { $('modelSizeValue').value = 8; $('modelSizeValue').dispatchEvent(new Event('change')); });
  const files = obj => Object.entries(obj).map(([n, b]) => write(n, b));
  const atlasPng = png(box.atlas.w, box.atlas.h, box.atlas.rgba);
  const modelCases = [
    ['3D Model: STL, ascii', files({ 'box-ascii.stl': stlAscii() }), 'box-ascii', true],
    ['3D Model: STL, binary', files({ 'box-bin.stl': stlBinary(false) }), 'box-bin', true],
    ['3D Model: STL, binary with VisCAM colours', files({ 'box-viscam.stl': stlBinary(true) }), 'box-viscam', true],
    ['3D Model: 3MF', files(threeMFBox(box, { name: 'box3mf' })), 'box3mf', true],
    ['3D Model: GLB', files(gltfBox(box, { name: 'boxglb' })), 'boxglb', true],
    ['3D Model: glTF with .bin and image', files(gltfBox(box, { name: 'boxgltf', format: 'gltf' })), 'boxgltf', true],
    ['3D Model: glTF, embedded', files(gltfBox(box, { name: 'boxemb', format: 'embedded' })), 'boxemb', true],
    ['3D Model: OBJ + MTL + PNG', files(objBox(box, { name: 'boxobj' })), 'boxobj', true],
    ['3D Model: OBJ + MTL + TGA', files({ ...objBox(box, { name: 'boxtga', imageName: 'atlas.tga', image: 'none' }), 'atlas.tga': tga(box.atlas.w, box.atlas.h, box.atlas.rgba) }), 'boxtga', true],
    ['3D Model: PLY with its texture', files(plyBox(box, { name: 'boxply' })), 'boxply', true],
    ['3D Model: .zip of an OBJ with its files', files({ 'bundle.zip': zip(Object.entries(objBox(box, { name: 'boxzip' }))) }), 'boxzip', true],
    ['3D Model: damaged binary STL', files({ 'cut.stl': stlBinary(false).subarray(0, 300) }), null, false],
    ['3D Model: empty file', files({ 'empty.stl': Buffer.alloc(0) }), null, false],
    ['3D Model: a text file renamed .stl', files({ 'notes.stl': Buffer.from('hello, this is not a model\n') }), null, false],
    ['3D Model: only a texture image', files({ 'lonely.png': atlasPng }), null, false],
    ['3D Model: glTF without its .bin', files({ 'nobin.gltf': gltfBox(box, { name: 'nobin', format: 'gltf' })['nobin.gltf'] }), null, false],
  ];
  for (const [name, paths, meshName, good] of modelCases) {
    if (!want(name)) continue;
    await clearLog();
    await upload('#modelUpload', paths);
    const done = await settle(n => window.__pageErr()
      || (n && modelState.mesh?.name?.startsWith(n) && modelState.vox && !modelState.pending && !modelState.workerBusy && modelState.voxKey === modelKey(modelState.layout) && codeIsCurrent() && state.code), meshName);
    const e = await logErr(), js = errs();
    const r = await tool.evaluate(() => ({ code: codeIsCurrent() ? state.code : '', n: modelState.vox?.n, tris: modelState.mesh && modelState.mesh.tris.length / 9, info: modelState.mesh?.colourInfo || (modelState.mesh?.textures?.length ? 'texture' : '') }));
    if (good) report(name, done && !e && r.code.startsWith('PolyTrack') && r.n > 0 && !js.length, e || js.join('; ') || `${r.tris} triangles${r.info ? ', ' + r.info : ''} → ${r.n} parts`);
    else report(name, done && !!e && !js.length, (e ? `says "${e}"` : 'no message') + (js.length ? '; JS errors: ' + js.join('; ') : '') + (done ? '' : '; (no message within the time limit)'));
  }
  // a dropped folder (OBJ + MTL + PNG in a folder): the page's folder reader, with stand-in entries
  if (want('3D Model: dropped folder')) {
    await clearLog();
    const obj = objBox(box, { name: 'boxdir' });
    const ok = await tool.evaluate(async entries => {
      const file = ([n, b64]) => ({ isFile: true, isDirectory: false, name: n, fullPath: '/model/' + n,
        file(res) { res(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], n)); } });
      const dir = { isFile: false, isDirectory: true, name: 'model', fullPath: '/model', createReader() { let done = false; return { readEntries(res) { res(done ? [] : (done = true, entries.map(file))); } }; } };
      const got = await readDroppedEntries([dir]);
      await loadModelFiles(got);
      return got.map(f => f.relPath).join(', ');
    }, Object.entries(obj).map(([n, b]) => [n, b.toString('base64')]));
    const done = await settle(() => window.__pageErr() || (modelState.mesh?.name?.startsWith('boxdir') && modelState.vox && !modelState.pending && !modelState.workerBusy && modelState.voxKey === modelKey(modelState.layout) && codeIsCurrent()));
    const e = await logErr(), js = errs(), r = await tool.evaluate(() => ({ n: modelState.vox?.n, tex: modelState.mesh?.textures?.length || 0 }));
    report('3D Model: dropped folder', done && !e && r.n > 0 && r.tex > 0 && !js.length, e || js.join('; ') || `read ${ok}; ${r.tex} texture, ${r.n} parts`);
  }

  // ── Track Editor ──
  const hasEditor = await tool.evaluate(() => typeof editLoadCode === 'function' && !!document.getElementById('editCode'));
  if (hasEditor && want('Track Editor')) {
    await tool.evaluate(() => switchMode('edit'));
    const exports = fs.existsSync(OUT) ? fs.readdirSync(OUT).filter(f => f.startsWith('game-export-') && f.endsWith('.txt')) : [];
    const codes = [['Track Editor: this site\'s code (PolyTrack1)', fs.readFileSync(path.join(OUT, fs.readdirSync(OUT).find(f => f.startsWith('builder-road-straight') && f.endsWith('.txt'))), 'utf8').trim(), true]];
    for (const f of exports) codes.push([`Track Editor: the game's export ${f}`, fs.readFileSync(path.join(OUT, f), 'utf8').split('\n')[0], true]);
    codes.push(['Track Editor: damaged code', codes[0][1].slice(0, codes[0][1].length - 30), false], ['Track Editor: not a track code', 'hello there', false]);
    for (const [name, code, good] of codes) {
      const r = await tool.evaluate(async c => { EDIT.track = null; await editLoadCode(c, { quiet: true }); return { parts: EDIT.track?.parts.length, err: $('editError').hidden ? '' : $('editError').textContent }; }, code);
      const js = errs();
      if (good) report(name, r.parts > 0 && !r.err && !js.length, r.err || js.join('; ') || `${r.parts} parts`);
      else report(name, !!r.err && !js.length, r.err ? `says "${r.err}"` : 'no message');
    }
    await tool.evaluate(c => editLoadCode(c, { quiet: true }), codes[0][1]);
    for (const [name, input, file, buf, good] of [
      ['Track Editor: map-preview picture, PNG', '#editAddPreview', 'sky.png', png(32, 24, rgba(32, 24)), true],
      ['Track Editor: painting, JPEG', '#editAddPainting', 'paint.jpg', await browserImage('image/jpeg'), true],
      ['Track Editor: damaged picture', '#editAddPreview', 'cut.png', png(32, 24, rgba(32, 24)).subarray(0, 60), false],
    ]) {
      await clearLog();
      const before = await tool.evaluate(() => EDIT.items.length);
      await upload(input, [write(file, buf)]);
      const done = await settle(n => EDIT.items.length > n || document.getElementById('logBox').querySelector('.err'), before, 60000);
      const e = await logErr(), js = errs(), n = await tool.evaluate(() => EDIT.items.length);
      if (good) report(name, done && n > before && !e && !js.length, e || js.join('; ') || `item added (${n} now)`);
      else report(name, done && !!e && n === before && !js.length, e ? `says "${e}"` : 'no message');
    }
  }
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} of ${results.length} file checks FAILED` : `\nall ${results.length} file checks passed`);
process.exit(failed ? 1 : 0);
