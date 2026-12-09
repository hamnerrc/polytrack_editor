// Unit checks for the 3D-model part fitter (js/model-fit.js), no browser: the game's part turns, the
// hitboxes' volumes, and fits of simple shapes in both modes (Blocks only, All shapes). Every fit is also
// checked for its shape: the parts make the same solid as the model (no holes, same pieces and tunnels).
//   node fit-unit.mjs            (shapes from js/part-shapes.js, or else from the captured Init message)
//   node topo.mjs                (the shape check on bigger test models)
import { F, SHAPES, QUATS, CATALOG, nameOf, orients, fitMesh, aboveGround, shapeCheck, box, quad, sphere, shapesFromFile, BLOCKS_ONLY } from './fit-lib.mjs';

let fails = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails++; };
console.log(`${SHAPES.length} part shapes${shapesFromFile ? ' (js/part-shapes.js)' : ' (captured Init message)'}`);

// ── the part turns: the quaternion matrices move every footprint tile where the game's tile turn does ──
{
  let bad = 0, n = 0;
  for (const s of SHAPES) for (let axis = 0; axis < 6; axis++) for (let rot = 0; rot < 4; rot++) {
    const M = F.quatMat(QUATS[axis][rot]);
    for (let t = 0; t < s.tiles.length; t += 3) {
      const c = [s.tiles[t] + 0.5, s.tiles[t + 1] + 0.5, s.tiles[t + 2] + 0.5];
      const m = [0, 1, 2].map(a => M[a * 3] * c[0] + M[a * 3 + 1] * c[1] + M[a * 3 + 2] * c[2] - 0.5);
      const g = F.rotTile(s.tiles[t], s.tiles[t + 1], s.tiles[t + 2], rot, axis);
      n++;
      if (m.some((x, a) => Math.abs(x - g[a]) > 1e-9)) bad++;
    }
  }
  check(bad === 0, `part turns match the game's tile turns (${n.toLocaleString()} tiles × turns, ${bad} off)`);
}

// ── hitbox volumes (unit³; 1 unit = 5 m) ──
const vol = (id, Q = 4) => {
  const s = SHAPES.find(s => s.id === id);
  const v = Float64Array.from(s.tris, x => x / 5), r = F.rasterize(v, Q);
  let t = 0; for (const f of r.f) t += f; return t / 8 / Q ** 3;
};
for (const [id, want, tol] of [[29, 16, 0.01], [53, 8, 0.15], [54, 4, 0.15], [68, 16, 0.25], [70, 32 / 3, 0.25], [130, 1.57, 0.1]]) {
  const got = vol(id);
  check(Math.abs(got - want) <= tol, `${nameOf.get(id)} (${id}) fills ${got.toFixed(3)} unit³ (expected ${want})`);
}

// ── orientations ──
{
  const t0 = Date.now(), o = orients(4);
  check(o.length > 100 && Date.now() - t0 < 6000, `prepared ${o.length} distinct part orientations at Q 4 in ${Date.now() - t0} ms`);
  check(o.filter(x => x.id === 29).length === 3, `Block: 3 distinct orientations (flat, on its side two ways): ${o.filter(x => x.id === 29).length}`);
}

/** Fit in both modes; check each is the model's shape, nothing below the ground. */
function both(name, tris, { Qc } = {}) {
  const out = {};
  for (const mode of ['blocks', 'fit']) {
    const r = fitMesh(tris, { mode }), c = shapeCheck(r, Qc || r.Q);
    console.log(`     ${name}, ${mode === 'fit' ? 'all shapes' : 'Blocks only'}: ${r.desc}\n       ${c.desc}`);
    check(c.same, `${name}, ${mode === 'fit' ? 'all shapes' : 'Blocks only'}: the model's shape (no holes, same pieces and tunnels)`);
    check(aboveGround(r), `${name}, ${mode === 'fit' ? 'all shapes' : 'Blocks only'}: no part below the ground`);
    out[mode] = { r, c };
  }
  // (all shapes starts from the same base and only adds what fills notches without sticking out)
  check(out.fit.c.missing + out.fit.c.extra <= out.blocks.c.missing + out.blocks.c.extra + 0.002, `${name}: all shapes follows it at least as closely as Blocks only`);
  return out;
}

{
  const { blocks, fit } = both('box 8 × 2 × 8', box(0, 0, 0, 8, 2, 8));
  check(blocks.r.n === 8 && blocks.r.spill < 0.01, `a box on the grid: 8 Blocks, nothing outside (${blocks.r.n})`);
  check(fit.r.n === 8, `a box on the grid, all shapes: the same 8 Blocks (${fit.r.n})`);
}
{
  const r = fitMesh(box(0, 0, 0, 1, 6, 4), { mode: 'blocks' });   // a wall 1 unit thick, 6 high, 4 long
  const turned = r.or.filter((o, i) => o.id === 29 && o.axis !== 0 && [...r.parts].some((p, j) => j % 4 === 0 && p === i));
  check(turned.length > 0 && r.spill < 0.05, `a thin wall: Blocks stood on their side (${r.desc})`);
}
{
  const r = fitMesh(box(0, 0, 0, 5, 1, 4), { mode: 'blocks' });   // 5 units long: a Block at a 1-unit offset
  check(r.n === 2 && r.spill < 0.01, `5 units long: two Blocks overlapping by 3 units, nothing outside (${r.desc})`);
}
{
  const W = 8, L = 8, H = 4;   // a ramp 8 long (z), rising 4, 8 wide: the slope is 1 in 2, like the 4 × 2 wedges
  const ramp = [...quad([0, 0, 0], [W, 0, 0], [W, 0, L], [0, 0, L]), ...quad([0, 0, L], [W, 0, L], [W, H, L], [0, H, L]),
    ...quad([0, 0, 0], [0, H, L], [W, H, L], [W, 0, 0]), 0, 0, 0, 0, 0, L, 0, H, L, W, 0, 0, W, H, L, W, 0, L];
  both('ramp 1 in 2', ramp);
}
both('2 m slab in the air', [...box(0, 2, 0, 12, 2.4, 12), ...box(5.5, 0, 5.5, 6.5, 2, 6.5)], { Qc: 4 });
both('5 m post', box(0, 0, 0, 1, 6, 1));
both('sphere r 10', sphere(10, [10, 10, 10], 24));

console.log(fails ? `\n${fails} check(s) failed` : '\nall fit checks passed');
process.exit(fails ? 1 : 0);
