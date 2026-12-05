'use strict';
// ══════════════════════════════════════════════════
// 3D MODEL FILES: STL, 3MF, OBJ (+ MTL), PLY
// ══════════════════════════════════════════════════
// Every reader returns a mesh { tris, cols, has, colourInfo }:
//   tris: Float32Array, 9 numbers per triangle (x y z of its three corners, in the file's own units)
//   cols: Uint8Array, 9 per triangle (r g b of each corner) - or null when the file has no colours
//   has:  Uint8Array, 1 per triangle: 1 = coloured by the file (others get the colour the user picks)
//   colourInfo: how the colours were found (shown to the user), or null

/** Read the chosen files (one model, plus .mtl files for an OBJ) into a mesh. */
async function readModelFiles(files) {
  files = [...files];
  const model = files.find(f => /\.(stl|3mf|obj|ply)$/i.test(f.name));
  if (!model) throw new Error('Choose an STL, 3MF, OBJ or PLY file.');
  const ext = model.name.split('.').pop().toLowerCase();
  const buf = await model.arrayBuffer();
  let mesh;
  if (ext === 'stl') mesh = parseSTL(buf);
  else if (ext === '3mf') mesh = await parse3MF(buf);
  else if (ext === 'ply') mesh = parsePLY(buf);
  else {
    const mtl = [];
    for (const f of files) if (/\.mtl$/i.test(f.name)) mtl.push(await f.text());
    mesh = parseOBJ(new TextDecoder().decode(buf), mtl);
  }
  if (!mesh.tris.length) throw new Error(`${model.name} has no triangles.`);
  for (let i = 0; i < mesh.tris.length; i++) if (!Number.isFinite(mesh.tris[i])) throw new Error(`${model.name} has broken coordinates (not numbers).`);
  mesh.name = model.name;
  return mesh;
}

/** Copy growing plain arrays into the typed mesh (cols / has only when some triangle has a colour). */
function finishMesh(pos, col, has, colourInfo) {
  const n = pos.length / 9, coloured = has.reduce((a, b) => a + b, 0);
  return {
    tris: Float32Array.from(pos),
    cols: coloured ? Uint8Array.from(col, v => Math.max(0, Math.min(255, Math.round(v)))) : null,
    has: coloured ? Uint8Array.from(has) : null,
    colourInfo: coloured ? colourInfo + (coloured < n ? ` (${Math.round(100 * coloured / n)} % of the triangles)` : '') : null,
  };
}

// ── STL ────────────────────────────────────────────
// Binary STL can carry a colour per triangle in its 2 spare bytes, two ways:
//  VisCAM / SolidView: bit 15 set = this triangle has a colour, red in bits 10-14, blue in 0-4;
//  Materialise Magics: "COLOR=" r g b a in the header is the whole part's colour; bit 15 clear = own
//  colour, with red in bits 0-4 and blue in 10-14.
function parseSTL(buf) {
  const n = buf.byteLength >= 84 ? new DataView(buf).getUint32(80, true) : -1;
  if (n >= 0 && 84 + n * 50 === buf.byteLength) return parseBinarySTL(buf, n);
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 4096)));
  if (/^\s*solid/i.test(head) && /facet|endsolid/i.test(new TextDecoder().decode(buf))) return parseAsciiSTL(new TextDecoder().decode(buf));
  if (n > 0 && 84 + n * 50 <= buf.byteLength) return parseBinarySTL(buf, n);   // extra bytes at the end
  throw new Error('This does not look like an STL file.');
}

function parseBinarySTL(buf, n) {
  const dv = new DataView(buf), bytes = new Uint8Array(buf);
  const header = String.fromCharCode(...bytes.subarray(0, 80));
  const mi = header.indexOf('COLOR=');
  const partRGB = mi >= 0 && mi + 9 < 80 ? [bytes[mi + 6], bytes[mi + 7], bytes[mi + 8]] : null;
  const tris = new Float32Array(n * 9), attr = new Uint16Array(n);
  let flagged = 0;
  for (let t = 0; t < n; t++) {
    const o = 84 + t * 50 + 12;
    for (let k = 0; k < 9; k++) tris[t * 9 + k] = dv.getFloat32(o + k * 4, true);
    attr[t] = dv.getUint16(o + 36, true);
    if (attr[t] & 0x8000) flagged++;
  }
  if (!partRGB && !flagged) return { tris, cols: null, has: null, colourInfo: null };
  const cols = new Uint8Array(n * 9), has = new Uint8Array(n), c5 = v => Math.round(v * 255 / 31);
  let coloured = 0;
  for (let t = 0; t < n; t++) {
    const a = attr[t];
    let rgb = null;
    if (partRGB) rgb = a & 0x8000 ? partRGB : [c5(a & 31), c5((a >> 5) & 31), c5((a >> 10) & 31)];
    else if (a & 0x8000) rgb = [c5((a >> 10) & 31), c5((a >> 5) & 31), c5(a & 31)];
    if (!rgb) continue;
    for (let v = 0; v < 3; v++) cols.set(rgb, t * 9 + v * 3);
    has[t] = 1; coloured++;
  }
  return { tris, cols, has, colourInfo: (partRGB ? 'colour STL (Materialise Magics)' : 'colour STL (VisCAM / SolidView)') + (coloured < n ? ` (${Math.round(100 * coloured / n)} % of the triangles)` : '') };
}

function parseAsciiSTL(text) {
  const out = [], re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi;
  for (let m; (m = re.exec(text));) out.push(+m[1], +m[2], +m[3]);
  const n = Math.floor(out.length / 9);
  return { tris: Float32Array.from(out.slice(0, n * 9)), cols: null, has: null, colourInfo: null };
}

// ── OBJ (+ MTL) ────────────────────────────────────
// Colours from materials (Kd in the .mtl file, chosen with usemtl) or per-vertex colours
// ("v x y z r g b", 0-1). Textures (map_Kd) are not read.
function parseMTL(texts) {
  const mats = new Map();
  for (const text of texts) {
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
      const p = raw.trim().split(/\s+/);
      if (p[0] === 'newmtl') { cur = p.slice(1).join(' '); mats.set(cur, null); }
      else if (p[0] === 'Kd' && cur !== null) mats.set(cur, [+p[1], +p[2], +p[3]].map(v => v * 255));
    }
  }
  return mats;
}

function parseOBJ(text, mtlTexts = []) {
  const mats = parseMTL(mtlTexts);
  const v = [], vc = [];
  const pos = [], col = [], has = [];
  let mat = null, usedVC = false, usedMat = false, missingMats = new Set();
  const idx = (s, n) => { const i = parseInt(s, 10); return i < 0 ? n + i : i - 1; };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      v.push(+p[1], +p[2], +p[3]);
      if (p.length >= 7) { const c = [+p[4], +p[5], +p[6]]; const k = c.some(x => x > 1) ? 1 : 255; vc.push(c.map(x => x * k)); }
      else vc.push(null);
    } else if (line.startsWith('usemtl')) {
      const name = line.slice(6).trim();
      mat = mats.get(name) ?? null;
      if (!mats.has(name)) missingMats.add(name);
    } else if (line.startsWith('f ')) {
      const ids = line.split(/\s+/).slice(1).map(t => idx(t.split('/')[0], v.length / 3));
      for (let i = 1; i + 1 < ids.length; i++) {
        const tri = [ids[0], ids[i], ids[i + 1]];
        if (tri.some(a => !(a >= 0 && a < v.length / 3))) continue;
        const vcs = tri.map(a => vc[a]);
        for (const a of tri) pos.push(v[a * 3], v[a * 3 + 1], v[a * 3 + 2]);
        if (vcs.every(Boolean)) { for (const c of vcs) col.push(...c); has.push(1); usedVC = true; }
        else if (mat) { for (let k = 0; k < 3; k++) col.push(...mat); has.push(1); usedMat = true; }
        else { col.push(0, 0, 0, 0, 0, 0, 0, 0, 0); has.push(0); }
      }
    }
  }
  const mesh = finishMesh(pos, col, has, usedVC && usedMat ? 'OBJ vertex colours and materials' : usedVC ? 'OBJ vertex colours' : 'OBJ materials (.mtl)');
  if (!mesh.cols && missingMats.size) mesh.note = `The OBJ uses materials (${[...missingMats].slice(0, 3).join(', ')}) - choose its .mtl file together with it to get their colours.`;
  return mesh;
}

// ── PLY ────────────────────────────────────────────
// ASCII or binary; vertex colours (red green blue, 0-255 or 0-1) and face colours.
function parsePLY(buf) {
  const bytes = new Uint8Array(buf);
  const headEnd = (() => {
    const s = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 65536)));
    const m = /end_header\r?\n/.exec(s);
    if (!m) throw new Error('This does not look like a PLY file (no end_header).');
    return { text: s.slice(0, m.index), at: m.index + m[0].length };
  })();
  const lines = headEnd.text.split(/\r?\n/);
  if (lines[0].trim() !== 'ply') throw new Error('This does not look like a PLY file.');
  let format = 'ascii';
  const elements = [];
  for (const l of lines) {
    const p = l.trim().split(/\s+/);
    if (p[0] === 'format') format = p[1];
    else if (p[0] === 'element') elements.push({ name: p[1], count: +p[2], props: [] });
    else if (p[0] === 'property' && elements.length) {
      const props = elements[elements.length - 1].props;
      if (p[1] === 'list') props.push({ list: true, countType: p[2], type: p[3], name: p[4] });
      else props.push({ type: p[1], name: p[2] });
    }
  }
  const SIZES = { char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2, int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
  const little = format === 'binary_little_endian';
  let read;
  if (format === 'ascii') {
    const toks = new TextDecoder().decode(bytes.subarray(headEnd.at)).split(/\s+/).filter(Boolean);
    let ti = 0;
    read = () => +toks[ti++];
  } else {
    const dv = new DataView(buf);
    let o = headEnd.at;
    const R = {
      char: () => dv.getInt8(o), int8: () => dv.getInt8(o), uchar: () => dv.getUint8(o), uint8: () => dv.getUint8(o),
      short: () => dv.getInt16(o, little), int16: () => dv.getInt16(o, little), ushort: () => dv.getUint16(o, little), uint16: () => dv.getUint16(o, little),
      int: () => dv.getInt32(o, little), int32: () => dv.getInt32(o, little), uint: () => dv.getUint32(o, little), uint32: () => dv.getUint32(o, little),
      float: () => dv.getFloat32(o, little), float32: () => dv.getFloat32(o, little), double: () => dv.getFloat64(o, little), float64: () => dv.getFloat64(o, little),
    };
    read = type => { const v = R[type](); o += SIZES[type]; return v; };
  }
  let verts = null, vcol = null;
  const pos = [], col = [], has = [];
  let colourInfo = null;
  for (const el of elements) {
    const names = el.props.map(p => p.name);
    const colIdx = ['red', 'green', 'blue'].map(c => names.indexOf(c)), rgbIdx = ['r', 'g', 'b'].map(c => names.indexOf(c));
    const ci = colIdx.every(i => i >= 0) ? colIdx : rgbIdx.every(i => i >= 0) ? rgbIdx : ['diffuse_red', 'diffuse_green', 'diffuse_blue'].map(c => names.indexOf(c));
    const hasCol = ci.every(i => i >= 0), colFloat = hasCol && /float|double/.test(el.props[ci[0]].type);
    if (el.name === 'vertex') {
      const xi = names.indexOf('x'), yi = names.indexOf('y'), zi = names.indexOf('z');
      verts = new Float32Array(el.count * 3);
      if (hasCol) vcol = new Uint8Array(el.count * 3);
      const vals = new Float64Array(el.props.length);
      for (let i = 0; i < el.count; i++) {
        el.props.forEach((p, k) => { if (p.list) { const n = read(p.countType); for (let j = 0; j < n; j++) read(p.type); vals[k] = 0; } else vals[k] = read(p.type); });
        verts[i * 3] = vals[xi]; verts[i * 3 + 1] = vals[yi]; verts[i * 3 + 2] = vals[zi];
        if (hasCol) for (let c = 0; c < 3; c++) vcol[i * 3 + c] = Math.max(0, Math.min(255, Math.round(colFloat ? vals[ci[c]] * 255 : vals[ci[c]])));
      }
    } else if (el.name === 'face') {
      const li = el.props.findIndex(p => p.list && /vertex_ind(ex|ices)/.test(p.name));
      for (let i = 0; i < el.count; i++) {
        let ids = [];
        const vals = [];
        el.props.forEach((p, k) => {
          if (p.list) { const n = read(p.countType), a = []; for (let j = 0; j < n; j++) a.push(read(p.type)); if (k === li) ids = a; vals.push(0); }
          else vals.push(read(p.type));
        });
        const fc = hasCol ? ci.map(c => colFloat ? vals[c] * 255 : vals[c]) : null;
        for (let j = 1; j + 1 < ids.length; j++) {
          const tri = [ids[0], ids[j], ids[j + 1]];
          if (!verts || tri.some(a => !(a >= 0 && a < verts.length / 3))) continue;
          for (const a of tri) pos.push(verts[a * 3], verts[a * 3 + 1], verts[a * 3 + 2]);
          if (fc) { for (let k = 0; k < 3; k++) col.push(...fc); has.push(1); colourInfo = 'PLY face colours'; }
          else if (vcol) { for (const a of tri) col.push(vcol[a * 3], vcol[a * 3 + 1], vcol[a * 3 + 2]); has.push(1); colourInfo = 'PLY vertex colours'; }
          else { col.push(0, 0, 0, 0, 0, 0, 0, 0, 0); has.push(0); }
        }
      }
    } else {
      for (let i = 0; i < el.count; i++) for (const p of el.props) { if (p.list) { const n = read(p.countType); for (let j = 0; j < n; j++) read(p.type); } else read(p.type); }
    }
  }
  return finishMesh(pos, col, has, colourInfo || '');
}

// ── 3MF ────────────────────────────────────────────
// A zip of XML. Colours: <basematerials> (displaycolor) and the materials extension's <colorgroup>,
// per object (pid / pindex) or per triangle (pid, p1 p2 p3). Objects made of components and the
// production extension's separate model files are followed; build items' transforms are applied.

/** The files of a zip archive whose names pass `want` (deflate or stored; zip64 sizes understood). */
async function unzip(buf, want) {
  const dv = new DataView(buf), bytes = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('This 3MF file is not a valid zip archive.');
  let count = dv.getUint16(eocd + 10, true), cdOff = dv.getUint32(eocd + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff) {   // zip64 end of central directory
    const loc = eocd - 20;
    if (loc >= 0 && dv.getUint32(loc, true) === 0x07064b50) {
      const z = Number(dv.getBigUint64(loc + 8, true));
      count = Number(dv.getBigUint64(z + 32, true)); cdOff = Number(dv.getBigUint64(z + 48, true));
    }
  }
  const out = new Map();
  let p = cdOff;
  for (let e = 0; e < count; e++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    let csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true), lho = dv.getUint32(p + 42, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nl));
    for (let x = p + 46 + nl; x < p + 46 + nl + xl;) {   // zip64 extra field: the sizes / offset that did not fit
      const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(dv.getBigUint64(q, true)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(dv.getBigUint64(q, true)); q += 8; }
        if (lho === 0xffffffff) lho = Number(dv.getBigUint64(q, true));
      }
      x += 4 + len;
    }
    p += 46 + nl + xl + cl;
    if (!want(name)) continue;
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const data = bytes.subarray(start, start + csize);
    if (method === 0) out.set(name, data);
    else if (method === 8) out.set(name, await inflateRaw(data));
    else throw new Error(`This 3MF file uses a zip compression the browser can't read (method ${method}).`);
  }
  return out;
}

async function inflateRaw(data) {
  const ds = new DecompressionStream('deflate-raw'), writer = ds.writable.getWriter();
  // written while it is read (a big entry would otherwise wait on itself); a damaged one rejects both
  const writing = writer.write(data).then(() => writer.close());
  const reader = ds.readable.getReader(), parts = [];
  let size = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); size += value.length; }
  await writing;
  const out = new Uint8Array(size);
  let o = 0;
  for (const q of parts) { out.set(q, o); o += q.length; }
  return out;
}

/** "#RRGGBB" or "#RRGGBBAA" → [r, g, b] (null if unreadable). */
function hexColour(s) {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec((s || '').trim());
  return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null;
}

async function parse3MF(buf) {
  const files = await unzip(buf, n => /\.model$/i.test(n));
  if (!files.size) throw new Error('This 3MF file has no 3D model inside.');
  const dec = new TextDecoder();
  const models = new Map();   // path → { objects: Map(id → object), props: Map(id → [rgb]), build: [...] }
  for (const [name, data] of files) models.set('/' + name.replace(/^\/+/, ''), parse3MFModel(dec.decode(data)));
  const rootPath = [...models.keys()].find(k => /^\/3D\/3dmodel\.model$/i.test(k)) ?? [...models.keys()].find(k => models.get(k).build.length) ?? [...models.keys()][0];
  const pos = [], col = [], has = [];
  let usedColour = false;
  const apply = (m, x, y, z) => [m[0] * x + m[3] * y + m[6] * z + m[9], m[1] * x + m[4] * y + m[7] * z + m[10], m[2] * x + m[5] * y + m[8] * z + m[11]];
  const mul = (a, b) => {   // a then b (3MF matrices act on row vectors: p' = p · M)
    const r = new Array(12);
    for (let c = 0; c < 3; c++) {
      for (let k = 0; k < 3; k++) r[k * 3 + c] = a[k * 3] * b[c] + a[k * 3 + 1] * b[3 + c] + a[k * 3 + 2] * b[6 + c];
      r[9 + c] = a[9] * b[c] + a[10] * b[3 + c] + a[11] * b[6 + c] + b[9 + c];
    }
    return r;
  };
  const ID = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  const emit = (path, id, m, depth, inherit) => {
    const model = models.get(path), obj = model?.objects.get(id);
    if (!obj || depth > 20) return;
    const objColour = obj.pid != null ? model.props.get(obj.pid)?.[obj.pindex ?? 0] ?? null : inherit;
    if (obj.mesh) {
      const { v, t } = obj.mesh;
      for (const tr of t) {
        for (const a of [tr.v1, tr.v2, tr.v3]) pos.push(...apply(m, v[a * 3], v[a * 3 + 1], v[a * 3 + 2]));
        const group = tr.pid != null ? model.props.get(tr.pid) : obj.pid != null ? model.props.get(obj.pid) : null;
        let cs = null;
        if (group && tr.p1 != null) cs = [tr.p1, tr.p2 ?? tr.p1, tr.p3 ?? tr.p1].map(i => group[i] ?? null);
        else if (group && tr.pid != null) cs = [0, 0, 0].map(() => group[obj.pindex ?? 0] ?? null);
        else if (objColour) cs = [objColour, objColour, objColour];
        if (cs && cs.every(Boolean)) { for (const c of cs) col.push(...c); has.push(1); usedColour = true; }
        else { col.push(0, 0, 0, 0, 0, 0, 0, 0, 0); has.push(0); }
      }
    }
    for (const c of obj.components) emit(c.path ? '/' + c.path.replace(/^\/+/, '') : path, c.id, mul(c.m, m), depth + 1, objColour);
  };
  const root = models.get(rootPath);
  const items = root.build.length ? root.build : [...root.objects.keys()].map(id => ({ id, m: ID }));
  for (const it of items) emit(it.path ? '/' + it.path.replace(/^\/+/, '') : rootPath, it.id, it.m, 0, null);
  return finishMesh(pos, col, has, usedColour ? '3MF colours / materials' : '');
}

/** One .model XML file: objects (mesh or components), colour groups, build items. A small tag scanner (fast on big meshes). */
function parse3MFModel(xml) {
  const objects = new Map(), props = new Map(), build = [];
  const attrs = s => { const o = {}; for (const m of s.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) o[m[1].split(':').pop()] = m[3] ?? m[4]; return o; };
  const matrix = s => { const a = (s || '').trim().split(/\s+/).map(Number); return a.length === 12 && a.every(Number.isFinite) ? a : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; };
  const num = v => v == null ? null : +v;
  let obj = null, group = null, verts = null, tris = null;
  for (const m of xml.matchAll(/<(\/?)([\w:.-]+)([^>]*?)(\/?)>/g)) {
    const close = m[1] === '/', tag = m[2].split(':').pop(), selfClose = m[4] === '/';
    if (close) {
      if (tag === 'object') { if (obj && verts) obj.mesh = { v: Float32Array.from(verts), t: tris }; obj = null; verts = null; tris = null; }
      else if (tag === 'basematerials' || tag === 'colorgroup') group = null;
      continue;
    }
    const a = attrs(m[3]);
    switch (tag) {
      case 'object': obj = { pid: num(a.pid), pindex: num(a.pindex), components: [], mesh: null }; objects.set(+a.id, obj); if (selfClose) obj = null; break;
      case 'vertices': verts = []; tris = []; break;
      case 'vertex': if (verts) verts.push(+a.x, +a.y, +a.z); break;
      case 'triangle': if (tris) tris.push({ v1: +a.v1, v2: +a.v2, v3: +a.v3, pid: num(a.pid), p1: num(a.p1), p2: num(a.p2), p3: num(a.p3) }); break;
      case 'component': if (obj) obj.components.push({ id: +a.objectid, m: matrix(a.transform), path: a.path }); break;
      case 'basematerials': case 'colorgroup': group = []; props.set(+a.id, group); break;
      case 'base': if (group) group.push(hexColour(a.displaycolor)); break;
      case 'color': if (group) group.push(hexColour(a.color)); break;
      case 'item': build.push({ id: +a.objectid, m: matrix(a.transform), path: a.path }); break;
    }
  }
  return { objects, props, build };
}
