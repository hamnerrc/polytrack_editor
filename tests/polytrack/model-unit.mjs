// Unit checks for the 3D-model mode (no browser): the file readers (js/model-files.js) on generated
// files in every supported format, and the voxeliser (makeModelVoxelLib in js/model.js).
//   node model-unit.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ctx = vm.createContext({ console, TextDecoder, TextEncoder, DecompressionStream, Blob, URL, CODE_MAKERS: {} });
for (const f of ['js/model-files.js', 'js/model.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
const M = vm.runInContext('({ parseSTL, parseOBJ, parsePLY, parse3MF, lib: makeModelVoxelLib() })', ctx);

let fails = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails++; };

// ── a unit cube, each face its own colour ──
const FACES = [   // [normal axis, side, colour]
  ['x', 1, [220, 40, 40]], ['x', 0, [40, 200, 60]], ['y', 1, [240, 230, 60]], ['y', 0, [40, 60, 220]], ['z', 1, [240, 240, 240]], ['z', 0, [30, 30, 30]],
];
function cubeTris() {   // [{ v: [9 numbers], rgb }]
  const out = [];
  for (const [ax, side, rgb] of FACES) {
    const a = 'xyz'.indexOf(ax), u = (a + 1) % 3, w = (a + 2) % 3;
    const P = (pu, pw) => { const p = [0, 0, 0]; p[a] = side; p[u] = pu; p[w] = pw; return p; };
    out.push({ v: [...P(0, 0), ...P(1, 0), ...P(1, 1)], rgb }, { v: [...P(0, 0), ...P(1, 1), ...P(0, 1)], rgb });
  }
  return out;
}
const tris = cubeTris();

function binarySTL(list, style) {   // style: 'viscam' | 'magics' | null
  const buf = Buffer.alloc(84 + list.length * 50);
  if (style === 'magics') buf.write('COLOR=', 0, 'latin1'), buf[6] = 10, buf[7] = 20, buf[8] = 30, buf[9] = 255;
  buf.writeUInt32LE(list.length, 80);
  list.forEach((t, i) => {
    const o = 84 + i * 50;
    t.v.forEach((x, k) => buf.writeFloatLE(x, o + 12 + k * 4));
    const c = t.rgb.map(v => Math.round(v * 31 / 255));
    const attr = style === 'viscam' ? 0x8000 | c[0] << 10 | c[1] << 5 | c[2] : style === 'magics' ? c[2] << 10 | c[1] << 5 | c[0] : 0;
    buf.writeUInt16LE(attr, o + 48);
  });
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
}
const close = (a, b, tol = 9) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

// ── readers ──
{
  const m = M.parseSTL(binarySTL(tris, 'viscam'));
  check(m.tris.length === 12 * 9 && m.cols && close([...m.cols.subarray(0, 3)], FACES[0][2]), 'binary STL, VisCAM colours: 12 triangles, first face red');
  const g = M.parseSTL(binarySTL(tris, 'magics'));
  check(g.cols && close([...g.cols.subarray(0, 3)], FACES[0][2]) && /Magics/.test(g.colourInfo), 'binary STL, Magics colours');
  const p = M.parseSTL(binarySTL(tris, null));
  check(p.tris.length === 12 * 9 && !p.cols, 'binary STL without colours');
  const ascii = 'solid cube\n' + tris.map(t => `facet normal 0 0 0\n outer loop\n${[0, 3, 6].map(k => `  vertex ${t.v[k]} ${t.v[k + 1]} ${t.v[k + 2]}`).join('\n')}\n endloop\nendfacet`).join('\n') + '\nendsolid cube\n';
  const a = M.parseSTL(new TextEncoder().encode(ascii).buffer);
  check(a.tris.length === 12 * 9 && !a.cols, 'ASCII STL');
}
// OBJ: shared vertices, quads, materials
const cubeV = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
const cubeQ = [[1, 2, 6, 5, 'r'], [0, 4, 7, 3, 'g'], [3, 7, 6, 2, 'y'], [0, 1, 5, 4, 'b'], [4, 5, 6, 7, 'w'], [0, 3, 2, 1, 'k']];
{
  const obj = 'mtllib cube.mtl\n' + cubeV.map(v => `v ${v.join(' ')}`).join('\n') + '\n' + cubeQ.map(q => `usemtl ${q[4]}\nf ${q.slice(0, 4).map(i => i + 1).join(' ')}`).join('\n');
  const mtl = 'newmtl r\nKd 0.86 0.16 0.16\nnewmtl g\nKd 0.16 0.78 0.24\nnewmtl y\nKd 0.94 0.9 0.24\nnewmtl b\nKd 0.16 0.24 0.86\nnewmtl w\nKd 0.94 0.94 0.94\nnewmtl k\nKd 0.12 0.12 0.12\n';
  const m = M.parseOBJ(obj, [mtl]);
  check(m.tris.length === 12 * 9 && m.cols && close([...m.cols.subarray(0, 3)], FACES[0][2]), 'OBJ + MTL: quads split, material colours');
  const n = M.parseOBJ(obj, []);
  check(!n.cols && /\.mtl/.test(n.note || ''), 'OBJ without its MTL: no colours, a note to add the .mtl');
  const vc = cubeV.map((v, i) => `v ${v.join(' ')} ${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`).join('\n') + '\n' + cubeQ.map(q => `f ${q.slice(0, 4).map(i => -(8 - i)).join(' ')}`).join('\n');
  const c = M.parseOBJ(vc, []);
  check(c.cols && c.tris.length === 12 * 9 && /vertex/.test(c.colourInfo), 'OBJ vertex colours, negative indices');
}
// PLY ascii + binary
{
  const head = (fmt, nv, nf) => `ply\nformat ${fmt} 1.0\nelement vertex ${nv}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face ${nf}\nproperty list uchar int vertex_indices\nend_header\n`;
  const cols = cubeV.map((v, i) => [i * 30, 255 - i * 30, 100]);
  const ascii = head('ascii', 8, 6) + cubeV.map((v, i) => `${v.join(' ')} ${cols[i].join(' ')}`).join('\n') + '\n' + cubeQ.map(q => `4 ${q.slice(0, 4).join(' ')}`).join('\n') + '\n';
  const a = M.parsePLY(new TextEncoder().encode(ascii).buffer);
  check(a.tris.length === 12 * 9 && a.cols && a.cols[0] === cols[1][0], 'PLY ASCII with vertex colours');
  const h = Buffer.from(head('binary_little_endian', 8, 6), 'latin1');
  const body = Buffer.alloc(8 * 15 + 6 * 17);
  let o = 0;
  cubeV.forEach((v, i) => { v.forEach(x => { body.writeFloatLE(x, o); o += 4; }); cols[i].forEach(c => { body[o++] = c; }); });
  cubeQ.forEach(q => { body[o++] = 4; q.slice(0, 4).forEach(i => { body.writeInt32LE(i, o); o += 4; }); });
  const all = Buffer.concat([h, body]);
  const b = M.parsePLY(all.buffer.slice(all.byteOffset, all.byteOffset + all.length));
  check(b.tris.length === 12 * 9 && b.cols && b.cols[0] === cols[1][0], 'PLY binary with vertex colours');
}
// 3MF: a zip (one deflated, one stored entry) with basematerials + a colorgroup, a component and a build transform
function zip(entries) {
  const locals = [], central = [];
  let off = 0;
  for (const [name, text, deflate] of entries) {
    const raw = Buffer.from(text), data = deflate ? zlib.deflateRawSync(raw) : raw, nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(deflate ? 8 : 0, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); central.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  const all = Buffer.concat([...locals, cd, end]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.length);
}
{
  const verts = cubeV.map(v => `<vertex x="${v[0] * 10}" y="${v[1] * 10}" z="${v[2] * 10}"/>`).join('');
  const trisXml = cubeQ.flatMap((q, f) => [[q[0], q[1], q[2]], [q[0], q[2], q[3]]].map(t => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"${f === 0 ? ' pid="5" p1="0"' : ''}/>`)).join('');
  const model = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
<resources><basematerials id="1"><base name="grey" displaycolor="#808080FF"/></basematerials><m:colorgroup id="5"><m:color color="#DC2828"/></m:colorgroup>
<object id="2" type="model" pid="1" pindex="0"><mesh><vertices>${verts}</vertices><triangles>${trisXml}</triangles></mesh></object>
<object id="3" type="model"><components><component objectid="2" transform="1 0 0 0 1 0 0 0 1 100 0 0"/></components></object></resources>
<build><item objectid="3" transform="2 0 0 0 2 0 0 0 2 0 0 0"/></build></model>`;
  const m = await M.parse3MF(zip([['[Content_Types].xml', '<Types/>', false], ['3D/3dmodel.model', model, true]]));
  const xs = [...m.tris].filter((_, i) => i % 3 === 0);
  check(m.tris.length === 12 * 9 && Math.min(...xs) === 200 && Math.max(...xs) === 220, '3MF: component + build transforms (x 200..220)');
  check(m.cols && close([...m.cols.subarray(0, 3)], [220, 40, 40], 1) && close([...m.cols.subarray(9 * 2, 9 * 2 + 3)], [128, 128, 128], 1), '3MF: per-triangle colour group, object base material');
}

// ── voxeliser ──
const flat = Float32Array.from(tris.flatMap(t => t.v)), flatCols = Uint8Array.from(tris.flatMap(t => [...t.rgb, ...t.rgb, ...t.rgb])), has = new Uint8Array(12).fill(1);
const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
{
  const N = 10, v = M.lib.voxelize({ tris: flat, cols: flatCols, has, R: I3, s: N, off: [0, 0, 0], nx: N, ny: 4 * N, nz: N });
  const expect = N * 4 * N * N - (N - 2) * (4 * N - 1) * (N - 2);   // walls + top; the bottom rests on the ground
  check(v.n === expect, `unit cube at 10 blocks: ${v.n} shell blocks (expected ${expect}: walls and top, the bottom is hidden by the ground)`);
  const top = [...Array(v.n).keys()].find(i => v.ijk[i * 3] === 5 && v.ijk[i * 3 + 1] === 39 && v.ijk[i * 3 + 2] === 5);
  check(top !== undefined && close([...v.rgb.subarray(top * 3, top * 3 + 3)], [240, 230, 60]) && v.faces[top] === 4, 'top-centre block: the top face colour, only its top visible');
  const side = [...Array(v.n).keys()].find(i => v.ijk[i * 3] === 9 && v.ijk[i * 3 + 1] === 20 && v.ijk[i * 3 + 2] === 5);
  check(side !== undefined && close([...v.rgb.subarray(side * 3, side * 3 + 3)], [220, 40, 40]), '+x side block: red');
  check(v.ijk.every((x, i) => i % 3 === 1 ? x < 4 * N : x < N), 'all blocks inside the box');
  const edge = [...Array(v.n).keys()].find(i => v.ijk[i * 3] === 5 && v.ijk[i * 3 + 1] === 39 && v.ijk[i * 3 + 2] === 9);
  const ec = edge === undefined ? [] : [...v.rgb.subarray(edge * 3, edge * 3 + 3)];
  check(edge !== undefined && (close(ec, [240, 230, 60]) || close(ec, [240, 240, 240])), `top-front edge block: one of its two faces' colours, not a mix (${ec})`);
}
{
  // turned 45° about the vertical: no holes (every column of the outline is closed), more blocks
  const c = Math.SQRT1_2, R = [c, 0, c, 0, 1, 0, -c, 0, c], N = 10, s = N / Math.SQRT2;
  const v = M.lib.voxelize({ tris: flat, cols: null, has: null, R, s, off: [0, 0, c * s], nx: N, ny: Math.ceil(4 * s), nz: N });
  check(v.n > 0 && v.share.every(x => x === 0), `cube turned 45°: ${v.n} blocks, no file colour (all from the chosen colour)`);
}
{
  // an open shape (a single square, like a sheet of paper): built as a one-block-thick sheet
  const sq = Float32Array.from([0, 0.5, 0, 1, 0.5, 0, 1, 0.5, 1, 0, 0.5, 0, 1, 0.5, 1, 0, 0.5, 1]);
  const v = M.lib.voxelize({ tris: sq, cols: null, has: null, R: I3, s: 8, off: [0, -15.5, 0], nx: 8, ny: 1, nz: 8 });
  check(v.n === 64, `a flat sheet 8 × 8 blocks: ${v.n} blocks (expected 64)`);
}
console.log(fails ? `${fails} check(s) failed` : 'all model checks passed');
process.exit(fails ? 1 : 0);
