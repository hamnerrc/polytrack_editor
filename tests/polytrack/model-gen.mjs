// Test model files, written from scratch (no libraries): PNG and TGA images, GLB / glTF, OBJ + MTL, PLY,
// 3MF and zip. The main shape is a box whose six faces each show one cell of a texture atlas, so a test
// can tell from a block's colour which face - and which half of a face - it was built from.
import zlib from 'node:zlib';

// ── images ──
/** RGBA pixels (top row first) → PNG file. */
export function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4), crc = Buffer.alloc(4), td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    len.writeUInt32BE(data.length); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;   // 8 bits, RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** PNG → { w, h, data: RGBA } (8-bit RGB / RGBA, not interlaced: what png() and most tools write). */
export function unpng(buf) {
  buf = Buffer.from(buf);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let p = 8, w = 0, h = 0, type = 0;
  const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p), t = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); type = d[9]; if (d[8] !== 8 || d[12]) throw new Error('PNG kind not supported by the test decoder'); }
    else if (t === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (!bpp) throw new Error('PNG colour type not supported by the test decoder');
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = new Uint8Array(w * h * 4), cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x], a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      cur[x] = (v + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
    }
    for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) out[(y * w + x) * 4 + c] = c < bpp ? cur[x * bpp + c] : 255;
    prev.set(cur);
  }
  return { w, h, data: out };
}

/** RGBA pixels → TGA (32-bit, run-length encoded, rows stored bottom-up as most tools write them). */
export function tga(w, h, rgba) {
  const head = Buffer.alloc(18);
  head[2] = 10; head.writeUInt16LE(w, 12); head.writeUInt16LE(h, 14); head[16] = 32; head[17] = 8;   // 8 alpha bits, bottom-left origin
  const px = [];
  for (let y = h - 1; y >= 0; y--) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; px.push([rgba[o + 2], rgba[o + 1], rgba[o], rgba[o + 3]]); }
  const out = [];
  for (let i = 0; i < px.length;) {
    let n = 1;
    while (n < 128 && i + n < px.length && px[i + n].join() === px[i].join()) n++;
    if (n > 1) { out.push(0x80 | (n - 1), ...px[i]); i += n; continue; }
    let m = 1;
    while (m < 128 && i + m < px.length && (i + m + 1 >= px.length || px[i + m].join() !== px[i + m + 1].join())) m++;
    out.push(m - 1); for (let k = 0; k < m; k++) out.push(...px[i + k]);
    i += m;
  }
  return Buffer.concat([head, Buffer.from(out)]);
}

// ── zip ──
/** [[name, Buffer | string, deflate?]] → zip file. */
export function zip(entries) {
  const locals = [], central = [];
  let off = 0;
  for (const [name, content, deflate] of entries) {
    const raw = Buffer.from(content), data = deflate ? zlib.deflateRawSync(raw) : raw, nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(deflate ? 8 : 0, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); central.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ── the textured box ──
// Faces in this order; each is a quad seen from outside with u to the right and v downwards (as on a
// picture of that face): front / back / sides have v pointing down, the top has v towards +z.
export const FACES = ['+x', '-x', '+y', '-y', '+z', '-z'];
const FRAME = {   // [normal, u axis, v axis]
  '+x': [[1, 0, 0], [0, 0, -1], [0, -1, 0]], '-x': [[-1, 0, 0], [0, 0, 1], [0, -1, 0]],
  '+y': [[0, 1, 0], [1, 0, 0], [0, 0, 1]], '-y': [[0, -1, 0], [1, 0, 0], [0, 0, -1]],
  '+z': [[0, 0, 1], [1, 0, 0], [0, -1, 0]], '-z': [[0, 0, -1], [-1, 0, 0], [0, -1, 0]],
};
export const CELL = 16, ATLAS_W = 64, ATLAS_H = 32, INSET = 3;

/**
 * A box (corner at 0, 0, 0; size [sx, sy, sz], y up) textured from a 64 × 32 atlas of 16 × 16 cells, face
 * f in cell f (4 per row). colours: { face: rgb | [leftRgb, rightRgb] }, opts.alpha: { face: 0-255 }. The face UVs stop 3
 * texels inside their cell, so smoothing never mixes in a neighbouring cell. Unused cells are magenta.
 * Returns { pos (24 corners), uv (0,0 = top left of the image), idx (36), atlas: { w, h, rgba }, faceOf }.
 */
export function texturedBox(size, colours, { alpha = {} } = {}) {
  const rgba = new Uint8Array(ATLAS_W * ATLAS_H * 4);
  for (let i = 0; i < ATLAS_W * ATLAS_H; i++) rgba.set([255, 0, 255, 255], i * 4);
  const pos = [], uv = [], idx = [];
  FACES.forEach((f, fi) => {
    const cx = (fi % 4) * CELL, cy = (fi >> 2) * CELL, col = colours[f];
    const split = Array.isArray(col[0]);
    for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++) {
      const c = split ? col[x < CELL / 2 ? 0 : 1] : col;
      rgba.set([...c, alpha[f] ?? 255], ((cy + y) * ATLAS_W + cx + x) * 4);
    }
    const [N, U, V] = FRAME[f];
    const base = pos.length / 3;
    for (const [fu, fv] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const p = [0, 1, 2].map(a => size[a] * (0.5 + 0.5 * N[a] + (fu - 0.5) * U[a] + (fv - 0.5) * V[a]));
      pos.push(...p);
      uv.push((cx + INSET + fu * (CELL - 2 * INSET)) / ATLAS_W, (cy + INSET + fv * (CELL - 2 * INSET)) / ATLAS_H);
    }
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);   // counter-clockwise from outside
  });
  return { pos, uv, idx, atlas: { w: ATLAS_W, h: ATLAS_H, rgba } };
}

// ── glTF ──
const pad4 = b => Buffer.concat([b, Buffer.alloc((4 - b.length % 4) % 4)]);
/**
 * The box as glTF files: { 'name.glb' } or { 'name.gltf', 'name.bin', image } or one .gltf with data: URIs.
 * opts: format 'glb' | 'gltf' | 'embedded'; image 'png' | 'none'; imagePath (gltf); material (merged into
 * the default textured material); colours (COLOR_0, one rgb per face, 0-1); nodes (replaces the node list:
 * mesh 0 is the box); required (extensionsRequired).
 */
export function gltfBox(box, { name = 'box', format = 'glb', image = 'png', imagePath = 'atlas.png', binPath, material = {}, colours = null, nodes = null, required = null, extensionsUsed = null } = {}) {
  const posB = Buffer.from(Float32Array.from(box.pos).buffer), uvB = Buffer.from(Float32Array.from(box.uv).buffer), idxB = Buffer.from(Uint16Array.from(box.idx).buffer);
  const colB = colours ? Buffer.from(Float32Array.from([...Array(24).keys()].flatMap(v => colours[v >> 2])).buffer) : null;   // 4 corners per face
  const imgB = image === 'png' ? png(box.atlas.w, box.atlas.h, box.atlas.rgba) : null;
  const parts = [posB, uvB, idxB, ...(colB ? [colB] : []), ...(imgB && format === 'glb' ? [imgB] : [])];
  const views = [];
  let off = 0;
  for (const p of parts) { views.push({ buffer: 0, byteOffset: off, byteLength: p.length }); off += pad4(p).length; }
  const bin = Buffer.concat(parts.map(pad4));
  const lo = [0, 1, 2].map(a => Math.min(...box.pos.filter((_, i) => i % 3 === a))), hi = [0, 1, 2].map(a => Math.max(...box.pos.filter((_, i) => i % 3 === a)));
  const accessors = [
    { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: lo, max: hi },
    { bufferView: 1, componentType: 5126, count: 24, type: 'VEC2' },
    { bufferView: 2, componentType: 5123, count: box.idx.length, type: 'SCALAR' },
  ];
  const attributes = { POSITION: 0, TEXCOORD_0: 1 };
  if (colB) { accessors.push({ bufferView: 3, componentType: 5126, count: 24, type: 'VEC3' }); attributes.COLOR_0 = 3; }
  const json = {
    asset: { version: '2.0', generator: 'polytrack-editor tests' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: nodes || [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes, indices: 2, material: 0 }] }],
    materials: [{ ...material, pbrMetallicRoughness: { ...(image !== 'none' ? { baseColorTexture: { index: 0 } } : {}), ...(material.pbrMetallicRoughness || {}) } }],
    accessors, bufferViews: views, buffers: [{ byteLength: bin.length }],
  };
  if (image !== 'none') {
    json.textures = [{ source: 0, sampler: 0 }];
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }];
    json.images = [format === 'glb' ? { bufferView: views.length - 1, mimeType: 'image/png' } : format === 'embedded' ? { uri: 'data:image/png;base64,' + imgB.toString('base64') } : { uri: imagePath }];
  }
  if (required) json.extensionsRequired = required;
  if (required || extensionsUsed) json.extensionsUsed = [...new Set([...(required || []), ...(extensionsUsed || [])])];
  if (format === 'glb') {
    const j = Buffer.from(JSON.stringify(json));
    const jc = Buffer.concat([j, Buffer.alloc((4 - j.length % 4) % 4, 0x20)]);
    const head = Buffer.alloc(12), jh = Buffer.alloc(8), bh = Buffer.alloc(8);
    head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + jc.length + 8 + bin.length, 8);
    jh.writeUInt32LE(jc.length, 0); jh.writeUInt32LE(0x4E4F534A, 4); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004E4942, 4);
    return { [`${name}.glb`]: Buffer.concat([head, jh, jc, bh, bin]) };
  }
  if (format === 'embedded') {
    json.buffers[0].uri = 'data:application/octet-stream;base64,' + bin.toString('base64');
    return { [`${name}.gltf`]: Buffer.from(JSON.stringify(json)) };
  }
  json.buffers[0].uri = binPath || `${name}.bin`;
  return { [`${name}.gltf`]: Buffer.from(JSON.stringify(json, null, 1)), [binPath || `${name}.bin`]: bin, ...(imgB ? { [imagePath]: imgB } : {}) };
}

// ── OBJ + MTL ──
/** The box as { 'name.obj', 'name.mtl', image }: v/vt faces, map_Kd (OBJ's v runs upwards). */
export function objBox(box, { name = 'box', imageName = 'atlas.png', mapLine = null, kd = '0.8 0.8 0.8', image = 'png' } = {}) {
  const lines = [`mtllib ${name}.mtl`];
  for (let i = 0; i < 24; i++) lines.push(`v ${box.pos.slice(i * 3, i * 3 + 3).join(' ')}`);
  for (let i = 0; i < 24; i++) lines.push(`vt ${box.uv[i * 2]} ${1 - box.uv[i * 2 + 1]}`);
  lines.push('usemtl skin');
  for (let t = 0; t < box.idx.length; t += 3) lines.push('f ' + box.idx.slice(t, t + 3).map(i => `${i + 1}/${i + 1}`).join(' '));
  const mtl = `newmtl skin\nKd ${kd}\n${mapLine ?? `map_Kd ${imageName}`}\n`;
  const img = image === 'png' ? png(box.atlas.w, box.atlas.h, box.atlas.rgba) : image === 'tga' ? tga(box.atlas.w, box.atlas.h, box.atlas.rgba) : null;
  return { [`${name}.obj`]: Buffer.from(lines.join('\n') + '\n'), [`${name}.mtl`]: Buffer.from(mtl), ...(img ? { [imageName]: img } : {}) };
}

// ── PLY (as MeshLab writes textured scans) ──
export function plyBox(box, { name = 'box', imageName = 'atlas.png' } = {}) {
  const head = `ply\nformat ascii 1.0\ncomment TextureFile ${imageName}\nelement vertex 24\nproperty float x\nproperty float y\nproperty float z\nelement face ${box.idx.length / 3}\nproperty list uchar int vertex_indices\nproperty list uchar float texcoord\nend_header\n`;
  const body = [];
  for (let i = 0; i < 24; i++) body.push(box.pos.slice(i * 3, i * 3 + 3).join(' '));
  for (let t = 0; t < box.idx.length; t += 3) {
    const c = box.idx.slice(t, t + 3);
    body.push(`3 ${c.join(' ')} 6 ${c.map(i => `${box.uv[i * 2]} ${1 - box.uv[i * 2 + 1]}`).join(' ')}`);
  }
  return { [`${name}.ply`]: Buffer.from(head + body.join('\n') + '\n'), [imageName]: png(box.atlas.w, box.atlas.h, box.atlas.rgba) };
}

// ── 3MF with a texture (materials extension: texture2d + texture2dgroup) ──
export function threeMFBox(box, { name = 'box' } = {}) {
  const verts = [...Array(24).keys()].map(i => `<vertex x="${box.pos[i * 3]}" y="${box.pos[i * 3 + 1]}" z="${box.pos[i * 3 + 2]}"/>`).join('');
  const coords = [...Array(24).keys()].map(i => `<m:tex2coord u="${box.uv[i * 2]}" v="${1 - box.uv[i * 2 + 1]}"/>`).join('');
  const tris = [];
  for (let t = 0; t < box.idx.length; t += 3) { const [a, b, c] = box.idx.slice(t, t + 3); tris.push(`<triangle v1="${a}" v2="${b}" v3="${c}" pid="2" p1="${a}" p2="${b}" p3="${c}"/>`); }
  const model = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
<resources><m:texture2d id="1" path="/3D/Texture/atlas.png" contenttype="image/png" tilestyleu="clamp" tilestylev="clamp"/>
<m:texture2dgroup id="2" texid="1">${coords}</m:texture2dgroup>
<object id="3" type="model"><mesh><vertices>${verts}</vertices><triangles>${tris.join('')}</triangles></mesh></object></resources>
<build><item objectid="3"/></build></model>`;
  return { [`${name}.3mf`]: zip([['[Content_Types].xml', '<Types/>', false], ['3D/3dmodel.model', model, true], ['3D/Texture/atlas.png', png(box.atlas.w, box.atlas.h, box.atlas.rgba), false]]) };
}
