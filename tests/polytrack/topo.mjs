// Shape check of the 3D-model fitter on test models: the placed parts' hitboxes must make the same solid as
// the model - the same number of pieces and tunnels, nothing open into it, little missing or added.
//   node topo.mjs                 (all models, both modes)
//   node topo.mjs torus blocks    (models whose name contains "torus", Blocks only)
import { fitMesh, shapeCheck, testModels, aboveGround } from './fit-lib.mjs';

const args = process.argv.slice(2);
const modes = args.filter(a => a === 'fit' || a === 'blocks');
const filt = args.filter(a => !modes.includes(a) && !/^[\d.]+$/.test(a));
const scale = +(args.find(a => /^[\d.]+$/.test(a)) || 1);
let fails = 0;
for (const [name, tris] of Object.entries(testModels(scale))) {
  if (filt.length && !filt.some(f => name.includes(f))) continue;
  for (const mode of modes.length ? modes : ['fit', 'blocks']) {
    const r = fitMesh(tris, { mode });
    const c = shapeCheck(r, name.includes('(thin)') ? 4 : r.Q);   // (thin parts: compared on a finer grid)
    const ok = c.same && c.missing < 0.08 && aboveGround(r);
    if (!ok) fails++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}, ${mode === 'fit' ? 'all shapes' : 'Blocks only'}: ${r.desc}; base ${r.base} (${r.times.base} ms), sealing added ${r.sealed} (${r.times.seal} ms), ${r.stillOpen} cells left open\n       ${c.desc}`);
  }
}
console.log(fails ? `\n${fails} shape check(s) failed` : '\nall shape checks passed');
process.exit(fails ? 1 : 0);
