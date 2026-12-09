// Pictures of fitted test models in the editor's 3D preview (to look at the fit by eye).
//   node model-shot.mjs [name filter] [fit|blocks] [scale]   → out/shots/<model>-<mode>-<view>.png
import fs from 'node:fs';
import path from 'node:path';
import { launch, openTool, OUT } from './lib.mjs';
import { testModels } from './fit-lib.mjs';

const args = process.argv.slice(2);
const modes = args.filter(a => a === 'fit' || a === 'blocks');
const scale = +(args.find(a => /^[\d.]+$/.test(a)) || 1);
const filt = args.filter(a => !modes.includes(a) && !/^[\d.]+$/.test(a));
const D = path.join(OUT, 'shots');
fs.mkdirSync(D, { recursive: true });
const stl = (file, tris) => {
  const n = tris.length / 9, buf = Buffer.alloc(84 + n * 50);
  buf.writeUInt32LE(n, 80);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) buf.writeFloatLE(tris[t * 9 + k], 84 + t * 50 + 12 + k * 4);
  fs.writeFileSync(file, buf);
};
const browser = await launch();
const tool = await openTool(browser);
await tool.setViewport({ width: 1280, height: 900 });
await tool.evaluate(() => switchMode('model'));
for (const [name, tris] of Object.entries(testModels(scale))) {
  if (filt.length && !filt.some(f => name.includes(f))) continue;
  const slug = name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const file = path.join(D, slug + '.stl');
  stl(file, tris);
  let lo = [Infinity, Infinity, Infinity], hi = lo.map(() => -Infinity);
  for (let i = 0; i < tris.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], tris[i + a]); hi[a] = Math.max(hi[a], tris[i + a]); }
  const side = Math.ceil(Math.max(...hi.map((h, a) => h - lo[a])) / 4);
  await (await tool.$('#modelUpload')).uploadFile(file);
  await tool.waitForFunction(() => !!modelState.mesh && !/Reading/.test($('modelBadge').textContent), { timeout: 60000 });
  await tool.evaluate(side => { $('modelUp').value = 'y'; $('modelUp').dispatchEvent(new Event('change')); $('modelSizeValue').value = side; $('modelSizeValue').dispatchEvent(new Event('change')); }, side);
  for (const mode of modes.length ? modes : ['fit', 'blocks']) {
    await tool.evaluate(mode => { $('modelShapes').value = mode; $('modelShapes').dispatchEvent(new Event('change')); }, mode);
    await new Promise(r => setTimeout(r, 400));
    await tool.waitForFunction(() => !modelState.workerBusy && !modelState.pending && modelState.vox && !$('modelBadge').textContent.startsWith('Building'), { timeout: 300000, polling: 200 });
    const n = await tool.evaluate(() => modelState.vox.n);
    const canvas = await tool.$('#modelCanvas');
    for (const [view, az, el] of [['front', 0.6, 0.42], ['back', 3.7, 0.3], ['top', 1.2, 1.2]]) {
      await tool.evaluate((az, el) => {
        const L = modelView.layout, r = Math.hypot(4 * L.nx, L.ny, 4 * L.nz) / 2;
        Object.assign(modelView.cam, { az, el, dist: r * 2.6 });
        modelView.draw();
        return new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
      }, az, el);
      await canvas.screenshot({ path: path.join(D, `${slug}-${mode}-${view}.png`) });
    }
    console.log(`${name}, ${mode}: ${n} parts`);
  }
}
await browser.close();
