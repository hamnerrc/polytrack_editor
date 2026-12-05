'use strict';
// ══════════════════════════════════════════════════
// 3D MODEL FILES: STL, 3MF, GLB / glTF, OBJ (+ MTL), PLY - with colours and textures
// ══════════════════════════════════════════════════
// Every reader returns a mesh { tris, cols, has, colourInfo }:
//   tris: Float32Array, 9 numbers per triangle (x y z of its three corners, in the file's own units)
//   cols: Uint8Array, 9 per triangle (r g b of each corner) - or null when the file has no colours
//   has:  Uint8Array, 1 per triangle: 1 = coloured by the file (others get the colour the user picks)
//   colourInfo: how the colours were found (shown to the user), or null
// Textured models also have
//   uvs: Float32Array, 6 per triangle (u v of each corner; 0,0 = the image's top left, 1,1 its bottom right)
//   tex: Int16Array, 1 per triangle: which texture (-1: none) - cols then holds the colour the texture is
//        multiplied by (white: the texture as it is)
//   textureRefs: what each texture is (a file to find, or bytes from inside the model), turned by
//        readModelFiles into textures: [{ w, h, data (RGBA), wrapS, wrapT ('repeat' | 'clamp' | 'mirror'),
//        alpha (transparent texels give no colour), useTint, name } | null]

const MODEL_FILE_RE = /\.(glb|gltf|3mf|obj|ply|stl)$/i;
const MODEL_FILE_ORDER = ['glb', 'gltf', '3mf', 'obj', 'ply', 'stl'];   // which to use when a zip / folder has several
// what a zip / folder can usefully hold (the rest is not even unpacked)
const MODEL_AUX_RE = /\.(glb|gltf|3mf|obj|ply|stl|mtl|bin|png|jpe?g|webp|gif|bmp|tga|dds|ktx2?|tiff?|psd)$/i;
const MODEL_IMAGE_OK = /\.(png|jpe?g|webp|gif|bmp|tga)$/i;   // images the editor can read

const fileExt = name => name.split('.').pop().toLowerCase();
const baseName = name => name.split(/[\\/]/).pop();
const dirOf = name => { const i = name.replace(/\\/g, '/').lastIndexOf('/'); return i < 0 ? '' : name.slice(0, i); };

/** What to call the chosen files in messages: "a.obj + a.mtl", or "scene.gltf + 12 more files". */
function modelFilesLabel(files) {
  const names = [...files].map(f => baseName(f.relPath || f.name));
  if (names.length <= 3) return names.join(' + ');
  const main = names.find(n => MODEL_FILE_RE.test(n) || /\.zip$/i.test(n)) || names[0];
  return `${main} + ${names.length - 1} more files`;
}

/**
 * Read the chosen files into a mesh: one model, plus what it needs (.mtl, .bin, texture images) - chosen
 * with it, inside a .zip, or from a dropped folder (Files with .relPath).
 */
async function readModelFiles(fileList) {
  const files = await gatherModelFiles(fileList);
  const models = files.filter(f => MODEL_FILE_RE.test(f.name))
    .sort((a, b) => MODEL_FILE_ORDER.indexOf(fileExt(a.name)) - MODEL_FILE_ORDER.indexOf(fileExt(b.name)));
  if (!models.length) {
    const zipped = [...fileList].some(f => /\.zip$/i.test(f.name));
    throw new Error(zipped ? 'There is no STL, 3MF, GLB / glTF, OBJ or PLY model in this .zip file.' : 'Choose an STL, 3MF, GLB / glTF, OBJ or PLY file (or a .zip with one inside).');
  }
  const model = models[0], ext = fileExt(model.name), name = baseName(model.name);
  const buf = toArrayBuffer(await fileBytes(model));
  let mesh;
  if (ext === 'stl') mesh = parseSTL(buf);
  else if (ext === '3mf') mesh = await parse3MF(buf);
  else if (ext === 'ply') mesh = parsePLY(buf, model.name);
  else if (ext === 'glb' || ext === 'gltf') mesh = await parseGLTF(buf, model.name, files);
  else {
    const mtl = [];
    for (const f of files) if (/\.mtl$/i.test(f.name)) mtl.push({ name: f.name, text: new TextDecoder().decode(await fileBytes(f)) });
    mesh = parseOBJ(new TextDecoder().decode(buf), mtl, model.name);
  }
  if (!mesh.tris.length) throw new Error(`${name} has no triangles.`);
  for (let i = 0; i < mesh.tris.length; i++) if (!Number.isFinite(mesh.tris[i])) throw new Error(`${name} has broken coordinates (not numbers).`);
  if (mesh.textureRefs) await attachTextures(mesh, files);
  mesh.name = name;
  const others = models.slice(1).map(f => baseName(f.name));
  if (others.length) mesh.note = [mesh.note, `Using ${name}; also found ${others.slice(0, 3).join(', ')}${others.length > 3 ? '…' : ''}.`].filter(Boolean).join(' ');
  return mesh;
}

/** The chosen files as [{ name (path, / separated), file | bytes }], with the insides of any .zip. */
async function gatherModelFiles(fileList) {
  const out = [];
  for (const f of fileList) {
    const name = (f.relPath || f.webkitRelativePath || f.name).replace(/\\/g, '/');
    if (/\.zip$/i.test(f.name)) {
      const entries = await unzip(await f.arrayBuffer(), n => MODEL_AUX_RE.test(n) && !/(^|\/)(__MACOSX\/|\.)/.test(n), 'This .zip file');
      for (const [n, bytes] of entries) out.push({ name: n, bytes });
    } else out.push({ name, file: f });
  }
  return out;
}
const fileBytes = async f => f.bytes ?? new Uint8Array(await f.file.arrayBuffer());
const toArrayBuffer = u8 => u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;

/**
 * The file a model refers to (a texture, a .bin): by its path relative to the referring file, then as
 * written, then by name alone (paths in models are often absolute paths on the maker's computer).
 */
function findModelFile(files, ref, baseDir = '', isUri = false) {
  let r = ref.replace(/\\/g, '/').trim().replace(/^file:\/+/i, '');
  if (isUri) try { r = decodeURIComponent(r); } catch { /* keep it as written */ }
  const norm = p => { const out = []; for (const s of p.split('/')) { if (s === '..') out.pop(); else if (s && s !== '.') out.push(s); } return out.join('/').toLowerCase(); };
  for (const want of [norm(baseDir + '/' + r), norm(r)]) {
    const f = files.find(f => norm(f.name) === want);
    if (f) return f;
  }
  const base = baseName(r).toLowerCase(), stem = base.replace(/\.[^.]*$/, '');
  const byName = files.find(f => baseName(f.name).toLowerCase() === base);
  // an image the browser can't read (.dds, .tif …) often comes with a .png / .jpg of the same name
  if (byName && (MODEL_IMAGE_OK.test(base) || !MODEL_IMAGE_OK.test(r) && !/\.(dds|ktx2?|basis|tiff?|psd)$/i.test(base))) return byName;
  const alt = MODEL_IMAGE_OK.test(base) ? null : files.find(f => MODEL_IMAGE_OK.test(f.name) && baseName(f.name).toLowerCase().replace(/\.[^.]*$/, '') === stem);
  return alt || byName || null;
}

/** Copy growing plain arrays into the typed mesh (cols / has only when some triangle has a colour). */
function finishMesh(pos, col, has, colourInfo, texture = null) {
  const n = pos.length / 9, coloured = has.reduce((a, b) => a + b, 0);
  const mesh = {
    tris: Float32Array.from(pos),
    cols: coloured ? Uint8Array.from(col, v => Math.max(0, Math.min(255, Math.round(v)))) : null,
    has: coloured ? Uint8Array.from(has) : null,
    colourInfo: coloured ? colourInfo + (coloured < n ? ` (${Math.round(100 * coloured / n)} % of the triangles)` : '') : null,
  };
  if (texture && texture.refs.length && texture.ti.some(k => k >= 0)) {
    mesh.uvs = Float32Array.from(texture.uv, v => Number.isFinite(v) ? v : 0);
    mesh.tex = Int16Array.from(texture.ti);
    mesh.textureRefs = texture.refs;
  }
  return mesh;
}

// ── Textures ───────────────────────────────────────
/** How big textures are kept (pixels across): plenty for blocks, and memory stays sane with many. */
const modelTextureMax = count => count <= 4 ? 2048 : count <= 16 ? 1024 : 512;

/**
 * Find and decode the mesh's texture images (textureRefs → textures). Triangles whose image is missing or
 * unreadable fall back to the reader's choice (ref.missing: 'tint' keeps cols, an rgb, or null: no colour)
 * and a note says which images to add.
 */
async function attachTextures(mesh, files) {
  const refs = mesh.textureRefs, max = modelTextureMax(refs.length);
  const images = new Map(), missing = new Set(), broken = new Set();
  const textures = [];
  for (const ref of refs) {
    let bytes = ref.bytes, label = ref.name, key = ref.imageKey;
    if (!bytes) {
      const f = findModelFile(files, ref.name, ref.base || '', ref.uri);
      if (f) { bytes = await fileBytes(f); label = baseName(f.name); key = 'file:' + f.name; }
    }
    if (!bytes) { textures.push(null); missing.add(baseName(ref.name)); continue; }
    key ??= label;
    if (!images.has(key)) {
      try { images.set(key, await decodeModelImage(bytes, label, ref.mime, max)); }
      catch (e) { images.set(key, null); broken.add(baseName(label) + (e.unsupported ? ` (${e.message})` : '')); }
    }
    const img = images.get(key);
    textures.push(img && { ...img, wrapS: ref.wrapS || 'repeat', wrapT: ref.wrapT || 'repeat', alpha: !!ref.alpha, useTint: ref.useTint !== false, name: baseName(label) });
  }
  let used = 0;
  for (let t = 0; t < mesh.tex.length; t++) {
    const k = mesh.tex[t];
    if (k < 0) continue;
    if (textures[k]) { used++; continue; }
    mesh.tex[t] = -1;
    const fb = refs[k].missing;
    if (fb === 'tint') continue;
    if (fb) for (let c = 0; c < 9; c++) mesh.cols[t * 9 + c] = fb[c % 3];
    else mesh.has[t] = 0;
  }
  delete mesh.textureRefs;
  const notes = [];
  if (missing.size) notes.push(`Texture image${missing.size > 1 ? 's' : ''} ${[...missing].slice(0, 4).join(', ')}${missing.size > 4 ? '…' : ''} ${missing.size > 1 ? 'were' : 'was'} not chosen: choose ${missing.size > 1 ? 'them' : 'it'} together with the model (or drop its whole folder, or a .zip) to get the colours.`);
  if (broken.size) notes.push(`Could not read the texture image${broken.size > 1 ? 's' : ''} ${[...broken].slice(0, 4).join(', ')}.`);
  if (notes.length) mesh.note = [mesh.note, ...notes].filter(Boolean).join(' ');
  if (!used) { mesh.uvs = mesh.tex = null; mesh.textures = null; }
  else {
    mesh.textures = textures;
    const n = new Set(textures.filter(Boolean).map(t => t.name)).size;
    mesh.colourInfo = `${mesh.colourInfo ? mesh.colourInfo.replace(/ \(\d+ % of the triangles\)$/, '') : 'colours'}, with ${n} texture image${n > 1 ? 's' : ''}`;
  }
  if (mesh.has && !mesh.has.some(Boolean)) { mesh.cols = mesh.has = null; mesh.colourInfo = null; }
}

/** Formats a browser can't decode: said by name rather than "damaged". */
function unsupportedImage(what) { const e = new Error(what); e.unsupported = true; return e; }

/**
 * An image file → { w, h, data: RGBA, top row first }, scaled to at most `max` across with sides that are
 * powers of two (so the WebGL 1 preview can repeat and smooth it too). TGA is decoded here; PNG, JPEG,
 * WebP, GIF and BMP by the browser. (Node, for the unit tests: globalThis.modelImageDecoder.)
 */
async function decodeModelImage(bytes, name, mime, max = 2048) {
  if (/\.(dds|ktx2?|basis)$/i.test(name) || /ktx|dds/i.test(mime || '')) throw unsupportedImage('a GPU texture format the browser can\'t read');
  const isTGA = /\.tga$/i.test(name) || /tga/i.test(mime || '');
  const tga = isTGA ? decodeTGA(bytes) : null;
  if (typeof createImageBitmap !== 'function') return tga || globalThis.modelImageDecoder(bytes, name, mime);
  const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };
  const src = tga ? new ImageData(new Uint8ClampedArray(tga.data.buffer, tga.data.byteOffset, tga.data.length), tga.w, tga.h)
    : new Blob([bytes], { type: mime || types[fileExt(name)] || '' });
  const bmp = await createImageBitmap(src);
  const pot = n => 2 ** Math.round(Math.log2(Math.max(1, n)));
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.min(max, pot(bmp.width * k)), h = Math.min(max, pot(bmp.height * k));
  const c = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const d = g.getImageData(0, 0, w, h).data;
  return { w, h, data: new Uint8Array(d.buffer, d.byteOffset, d.length) };
}

/** TGA (true colour, grey or colour-mapped; plain or run-length encoded) → { w, h, data: RGBA, top row first }. */
function decodeTGA(b) {
  const bad = () => new Error('This TGA image is damaged.');
  if (b.length < 18) throw bad();
  const idLen = b[0], cmapType = b[1], type = b[2], kind = type & 7, rle = type & 8;
  const cmapFirst = b[3] | b[4] << 8, cmapLen = b[5] | b[6] << 8, cmapBits = b[7];
  const w = b[12] | b[13] << 8, h = b[14] | b[15] << 8, bpp = b[16], desc = b[17];
  if (![1, 2, 3].includes(kind) || !w || !h || ![8, 15, 16, 24, 32].includes(bpp)) throw unsupportedImage('a kind of TGA the editor can\'t read');
  if (w * h > 64e6) throw bad();
  let p = 18 + idLen;
  const cmapStart = p, cmapBytes = cmapType === 1 ? Math.ceil(cmapBits / 8) : 0;
  if (cmapType === 1) p += cmapLen * cmapBytes;
  const px = Math.ceil(bpp / 8), out = new Uint8Array(w * h * 4);
  const hasAlpha = (desc & 15) > 0;
  const colour = (q, bits, o) => {   // a true-colour value at b[q] → out[o..o+3]
    if (bits <= 16) { const v = b[q] | b[q + 1] << 8; out[o] = (v >> 10 & 31) * 255 / 31; out[o + 1] = (v >> 5 & 31) * 255 / 31; out[o + 2] = (v & 31) * 255 / 31; out[o + 3] = bits === 16 && hasAlpha && !(v & 0x8000) ? 0 : 255; }
    else { out[o] = b[q + 2]; out[o + 1] = b[q + 1]; out[o + 2] = b[q]; out[o + 3] = bits === 32 && hasAlpha ? b[q + 3] : 255; }
  };
  const pixel = (q, o) => {
    if (q + px > b.length) throw bad();
    if (kind === 3) { out[o] = out[o + 1] = out[o + 2] = b[q]; out[o + 3] = px === 2 ? b[q + 1] : 255; }
    else if (kind === 2) colour(q, bpp, o);
    else {
      const i = (px === 2 ? b[q] | b[q + 1] << 8 : b[q]) - cmapFirst;
      if (cmapType !== 1 || i < 0 || i >= cmapLen) throw bad();
      colour(cmapStart + i * cmapBytes, cmapBits, o);
    }
  };
  const n = w * h;
  if (!rle) for (let i = 0; i < n; i++, p += px) pixel(p, i * 4);
  else for (let i = 0; i < n;) {
    if (p >= b.length) throw bad();
    const c = b[p++], count = Math.min((c & 127) + 1, n - i);
    if (c & 128) { for (let k = 0; k < count; k++) pixel(p, (i + k) * 4); p += px; }
    else for (let k = 0; k < count; k++, p += px) pixel(p, (i + k) * 4);
    i += count;
  }
  if (!(desc & 0x20)) {   // stored bottom row first: turn it the right way up
    const row = w * 4, tmp = new Uint8Array(row);
    for (let y = 0; y < h >> 1; y++) {
      const a = y * row, z = (h - 1 - y) * row;
      tmp.set(out.subarray(a, a + row)); out.copyWithin(a, z, z + row); out.set(tmp, z);
    }
  }
  return { w, h, data: out };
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
// Colours from materials (Kd in the .mtl file, chosen with usemtl; map_Kd: a texture image, read with the
// face's vt coordinates) or per-vertex colours ("v x y z r g b", 0-1).
/** .mtl texts ([{ name, text }] or plain strings) → Map(material → { kd: rgb 0-255 | null, map | null }). */
function parseMTL(texts) {
  const mats = new Map();
  for (const t of texts) {
    const text = typeof t === 'string' ? t : t.text, base = typeof t === 'string' ? '' : dirOf(t.name);
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim(), p = line.split(/\s+/);
      if (p[0] === 'newmtl') { cur = { kd: null, map: null }; mats.set(p.slice(1).join(' '), cur); }
      else if (!cur) continue;
      else if (p[0] === 'Kd' && p.length >= 4) cur.kd = [+p[1], +p[2], +p[3]].map(v => Math.max(0, Math.min(255, v * 255)));
      else if (p[0] === 'map_Kd') cur.map = parseMapLine(line.slice(6).trim(), base);
    }
  }
  return mats;
}

/** "map_Kd -o 0.5 0 -s 2 2 -clamp on textures\wood.png" → { name, base, s: [u, v], o: [u, v], clamp }. */
function parseMapLine(rest, base) {
  const p = rest.split(/\s+/), map = { name: '', base, s: [1, 1], o: [0, 0], clamp: false };
  const ARGS = { '-blendu': 1, '-blendv': 1, '-bm': 1, '-boost': 1, '-cc': 1, '-clamp': 1, '-imfchan': 1, '-mm': 2, '-texres': 1, '-type': 1 };
  let i = 0;
  while (i < p.length - 1 && p[i].startsWith('-')) {
    const opt = p[i++].toLowerCase();
    if (opt === '-o' || opt === '-s' || opt === '-t') {   // up to 3 numbers
      const v = [];
      while (v.length < 3 && i < p.length - 1 && Number.isFinite(+p[i]) && p[i] !== '') v.push(+p[i++]);
      if (opt === '-o') map.o = [v[0] ?? 0, v[1] ?? 0];
      if (opt === '-s') map.s = [v[0] ?? 1, v[1] ?? 1];
    } else {
      if (opt === '-clamp') map.clamp = /^on$/i.test(p[i] || '');
      i += ARGS[opt] ?? 0;
    }
  }
  map.name = p.slice(i).join(' ').replace(/^"(.*)"$/, '$1');
  return map.name ? map : null;
}

function parseOBJ(text, mtlTexts = [], fileName = '') {
  const mats = parseMTL(mtlTexts);
  const v = [], vc = [], vt = [];
  const pos = [], col = [], has = [], uv = [], ti = [], refs = [], refIndex = new Map();
  let mat = null, usedVC = false, usedMat = false, usedTex = false;
  const missingMats = new Set();
  const idx = (s, n) => { const i = parseInt(s, 10); return i < 0 ? n + i : i - 1; };
  // a texture's Kd: the colour it is multiplied by, unless it is plain grey (exporters write Kd 0.8 0.8 0.8
  // next to a texture without meaning to darken it)
  const tinted = kd => kd && Math.max(...kd) - Math.min(...kd) > 12;
  const texRef = m => {
    const key = m.map.name + '|' + m.map.clamp + '|' + (tinted(m.kd) ? m.kd.join() : '');
    if (!refIndex.has(key)) {
      refs.push({ name: m.map.name, base: m.map.base, wrapS: m.map.clamp ? 'clamp' : 'repeat', wrapT: m.map.clamp ? 'clamp' : 'repeat', missing: tinted(m.kd) ? m.kd : null });
      refIndex.set(key, refs.length - 1);
    }
    return refIndex.get(key);
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      v.push(+p[1], +p[2], +p[3]);
      if (p.length >= 7) { const c = [+p[4], +p[5], +p[6]]; const k = c.some(x => x > 1) ? 1 : 255; vc.push(c.map(x => x * k)); }
      else vc.push(null);
    } else if (line.startsWith('vt ')) {
      const p = line.split(/\s+/);
      vt.push(+p[1] || 0, +p[2] || 0);
    } else if (line.startsWith('usemtl')) {
      const name = line.slice(6).trim();
      mat = mats.get(name) ?? null;
      if (!mats.has(name)) missingMats.add(name);
    } else if (line.startsWith('f ')) {
      const corners = line.split(/\s+/).slice(1).map(t => { const q = t.split('/'); return [idx(q[0], v.length / 3), q[1] ? idx(q[1], vt.length / 2) : -1]; });
      for (let i = 1; i + 1 < corners.length; i++) {
        const tri = [corners[0], corners[i], corners[i + 1]];
        if (tri.some(([a]) => !(a >= 0 && a < v.length / 3))) continue;
        const vcs = tri.map(([a]) => vc[a]);
        for (const [a] of tri) pos.push(v[a * 3], v[a * 3 + 1], v[a * 3 + 2]);
        if (mat && mat.map && tri.every(([, b]) => b >= 0 && b < vt.length / 2)) {
          const { s, o } = mat.map, tint = tinted(mat.kd) ? mat.kd : [255, 255, 255];
          for (const [, b] of tri) uv.push(vt[b * 2] * s[0] + o[0], 1 - (vt[b * 2 + 1] * s[1] + o[1]));
          for (let k = 0; k < 3; k++) col.push(...tint);
          has.push(1); ti.push(texRef(mat)); usedTex = true;
          continue;
        }
        uv.push(0, 0, 0, 0, 0, 0); ti.push(-1);
        if (vcs.every(Boolean)) { for (const c of vcs) col.push(...c); has.push(1); usedVC = true; }
        else if (mat && mat.kd) { for (let k = 0; k < 3; k++) col.push(...mat.kd); has.push(1); usedMat = true; }
        else { col.push(0, 0, 0, 0, 0, 0, 0, 0, 0); has.push(0); }
      }
    }
  }
  const kinds = [usedVC && 'vertex colours', (usedMat || usedTex) && 'materials (.mtl)'].filter(Boolean);
  const mesh = finishMesh(pos, col, has, 'OBJ ' + (kinds.join(' and ') || 'materials (.mtl)'), { uv, ti, refs });
  if (mesh.textureRefs) for (const r of mesh.textureRefs) r.base ||= dirOf(fileName);
  if (!mesh.cols && !mesh.textureRefs && missingMats.size) mesh.note = `The OBJ uses materials (${[...missingMats].slice(0, 3).join(', ')}) - choose its .mtl file together with it to get their colours.`;
  return mesh;
}

// ── PLY ────────────────────────────────────────────
// ASCII or binary; vertex colours (red green blue, 0-255 or 0-1) and face colours; textures as MeshLab
// writes them ("comment TextureFile name.png", texture coordinates per face corner or per vertex).
function parsePLY(buf, fileName = '') {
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
  const elements = [], texFiles = [];
  for (const l of lines) {
    const p = l.trim().split(/\s+/);
    if (p[0] === 'format') format = p[1];
    else if ((p[0] === 'comment' || p[0] === 'obj_info') && /^texturefile$/i.test(p[1] || '')) texFiles.push(l.trim().split(/\s+/).slice(2).join(' '));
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
  let verts = null, vcol = null, vuv = null;
  const pos = [], col = [], has = [], uv = [], ti = [];
  let colourInfo = null;
  // textures: white unless the file has colours too, which then stand in while the image is missing
  const refs = texFiles.map(name => ({ name, base: dirOf(fileName), wrapS: 'repeat', wrapT: 'repeat', missing: null, useTint: true }));
  for (const el of elements) {
    const names = el.props.map(p => p.name);
    const colIdx = ['red', 'green', 'blue'].map(c => names.indexOf(c)), rgbIdx = ['r', 'g', 'b'].map(c => names.indexOf(c));
    const ci = colIdx.every(i => i >= 0) ? colIdx : rgbIdx.every(i => i >= 0) ? rgbIdx : ['diffuse_red', 'diffuse_green', 'diffuse_blue'].map(c => names.indexOf(c));
    const hasCol = ci.every(i => i >= 0), colFloat = hasCol && /float|double/.test(el.props[ci[0]].type);
    if (el.name === 'vertex') {
      const xi = names.indexOf('x'), yi = names.indexOf('y'), zi = names.indexOf('z');
      verts = new Float32Array(el.count * 3);
      if (hasCol) vcol = new Uint8Array(el.count * 3);
      const uvi = [['s', 't'], ['u', 'v'], ['texture_u', 'texture_v'], ['texture_s', 'texture_t']].map(q => q.map(c => names.indexOf(c))).find(q => q.every(i => i >= 0));
      if (uvi && refs.length) vuv = new Float32Array(el.count * 2);
      const vals = new Float64Array(el.props.length);
      for (let i = 0; i < el.count; i++) {
        el.props.forEach((p, k) => { if (p.list) { const n = read(p.countType); for (let j = 0; j < n; j++) read(p.type); vals[k] = 0; } else vals[k] = read(p.type); });
        verts[i * 3] = vals[xi]; verts[i * 3 + 1] = vals[yi]; verts[i * 3 + 2] = vals[zi];
        if (hasCol) for (let c = 0; c < 3; c++) vcol[i * 3 + c] = Math.max(0, Math.min(255, Math.round(colFloat ? vals[ci[c]] * 255 : vals[ci[c]])));
        if (vuv) { vuv[i * 2] = vals[uvi[0]]; vuv[i * 2 + 1] = 1 - vals[uvi[1]]; }
      }
    } else if (el.name === 'face') {
      const li = el.props.findIndex(p => p.list && /vertex_ind(ex|ices)/.test(p.name));
      const tci = refs.length ? el.props.findIndex(p => p.list && p.name === 'texcoord') : -1, tni = names.indexOf('texnumber');
      for (let i = 0; i < el.count; i++) {
        let ids = [], tc = null;
        const vals = [];
        el.props.forEach((p, k) => {
          if (p.list) { const n = read(p.countType), a = []; for (let j = 0; j < n; j++) a.push(read(p.type)); if (k === li) ids = a; if (k === tci) tc = a; vals.push(0); }
          else vals.push(read(p.type));
        });
        const fc = hasCol ? ci.map(c => colFloat ? vals[c] * 255 : vals[c]) : null;
        const tn = tni >= 0 ? vals[tni] : 0, ref = refs[tn] ? tn : -1;
        for (let j = 1; j + 1 < ids.length; j++) {
          const tri = [ids[0], ids[j], ids[j + 1]];
          if (!verts || tri.some(a => !(a >= 0 && a < verts.length / 3))) continue;
          for (const a of tri) pos.push(verts[a * 3], verts[a * 3 + 1], verts[a * 3 + 2]);
          // texture coordinates: per corner of this face, else per vertex
          const corner = [0, j, j + 1];
          const tuv = ref < 0 ? null : tc && tc.length >= ids.length * 2 ? corner.flatMap(c => [tc[c * 2], 1 - tc[c * 2 + 1]]) : vuv ? tri.flatMap(a => [vuv[a * 2], vuv[a * 2 + 1]]) : null;
          if (tuv) { uv.push(...tuv); ti.push(ref); } else { uv.push(0, 0, 0, 0, 0, 0); ti.push(-1); }
          if (tuv && !fc && !vcol) { for (let k = 0; k < 9; k++) col.push(255); has.push(1); colourInfo = 'PLY texture'; }
          else if (fc) { for (let k = 0; k < 3; k++) col.push(...fc); has.push(1); colourInfo = 'PLY face colours'; }
          else if (vcol) { for (const a of tri) col.push(vcol[a * 3], vcol[a * 3 + 1], vcol[a * 3 + 2]); has.push(1); colourInfo = 'PLY vertex colours'; }
          else { col.push(0, 0, 0, 0, 0, 0, 0, 0, 0); has.push(0); }
        }
      }
    } else {
      for (let i = 0; i < el.count; i++) for (const p of el.props) { if (p.list) { const n = read(p.countType); for (let j = 0; j < n; j++) read(p.type); } else read(p.type); }
    }
  }
  // (with colours as well as a texture, the colours stand in for the texture only while its image is missing)
  if ((vcol || colourInfo === 'PLY face colours') && refs.length) for (const r of refs) { r.missing = 'tint'; r.useTint = false; }
  return finishMesh(pos, col, has, colourInfo || '', { uv, ti, refs });
}

// ── glTF / GLB ─────────────────────────────────────
// glTF 2.0: .glb (one binary file) or .gltf (JSON, with its .bin data and images as separate files or
// embedded as data: URIs). Every mesh of the scene is placed by its node transforms. Colour: the
// material's base colour (factor × texture; metallic-roughness, or the older specular-glossiness)
// × vertex colours (COLOR_0); texture transforms (KHR_texture_transform) and wrap modes are followed.
// glTF has Y up.
const SRGB8 = l => Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.max(0, l) ** (1 / 2.4) - 0.055));

/** "data:[mime][;base64],..." → { mime, bytes } (null when it is not a data: URI). */
function dataURI(uri) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),/i.exec(uri);
  if (!m) return null;
  const body = uri.slice(m[0].length);
  if (/;base64/i.test(m[2])) { const bin = atob(body.replace(/\s+/g, '')); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return { mime: m[1], bytes: out }; }
  return { mime: m[1], bytes: new TextEncoder().encode(decodeURIComponent(body)) };
}

async function parseGLTF(buf, fileName, files) {
  const name = baseName(fileName), bytes = new Uint8Array(buf), dv = new DataView(buf);
  let json, bin = null;
  const parseJSON = (b, what) => { try { return JSON.parse(new TextDecoder().decode(b)); } catch { throw new Error(`${what} is damaged (its glTF description is not valid JSON).`); } };
  if (bytes.length >= 4 && dv.getUint32(0, true) === 0x46546C67) {   // "glTF": binary
    if (bytes.length < 20) throw new Error('This GLB file is cut short.');
    const version = dv.getUint32(4, true);
    if (version !== 2) throw new Error(`This GLB file is glTF version ${version}; only version 2 can be read (export it again from a current program).`);
    for (let p = 12; p + 8 <= bytes.length;) {
      const len = dv.getUint32(p, true), type = dv.getUint32(p + 4, true);
      if (p + 8 + len > bytes.length) throw new Error('This GLB file is cut short.');
      if (type === 0x4E4F534A && !json) json = parseJSON(bytes.subarray(p + 8, p + 8 + len), 'This GLB file');
      else if (type === 0x004E4942 && !bin) bin = bytes.subarray(p + 8, p + 8 + len);
      p += 8 + len;
    }
    if (!json) throw new Error('This GLB file has no glTF data inside.');
  } else if (/\.glb$/i.test(fileName)) throw new Error('This does not look like a GLB file.');
  else json = parseJSON(bytes, 'This .gltf file');
  if (!json || typeof json !== 'object') throw new Error('This .gltf file is damaged.');
  if (json.asset && !/^2\./.test(String(json.asset.version))) throw new Error(`This is glTF version ${json.asset.version}; only version 2 can be read (export it again from a current program).`);
  const compressed = ext => /draco/i.test(ext) ? 'Draco' : /meshopt/i.test(ext) ? 'meshoptimizer' : null;
  for (const e of json.extensionsRequired || []) {
    const c = compressed(e);
    if (c) throw new Error(`${name} is compressed with ${c}, which the editor can't unpack: export it again without compression (Blender: File > Export > glTF, untick Compression).`);
  }
  // the data
  const buffers = [];
  for (const b of json.buffers || []) {
    if (b.uri == null) { buffers.push(bin); continue; }
    const d = dataURI(b.uri);
    if (d) { buffers.push(d.bytes); continue; }
    const f = findModelFile(files, b.uri, dirOf(fileName), true);
    if (!f) throw new Error(`${baseName(b.uri)}, the data of ${name}, was not chosen: choose it (and the texture images) together with the .gltf file, or drop its whole folder or a .zip of it.`);
    buffers.push(await fileBytes(f));
  }
  const damaged = () => new Error(`${name} is damaged (its data does not fit together).`);
  const COMP = { 5120: [1, 'getInt8', 127], 5121: [1, 'getUint8', 255], 5122: [2, 'getInt16', 32767], 5123: [2, 'getUint16', 65535], 5125: [4, 'getUint32', 0], 5126: [4, 'getFloat32', 0] };
  const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
  const view = i => {
    const bv = json.bufferViews?.[i], b = bv && buffers[bv.buffer];
    if (!bv || !b || (bv.byteOffset || 0) + bv.byteLength > b.length) throw damaged();
    return { bv, b };
  };
  /** n numbers per element (normalised integers scaled to 0..1 / -1..1), sparse substitutions applied. */
  const readRaw = (bufferView, byteOffset, componentType, n, count, normalized) => {
    const [size, get, norm] = COMP[componentType] || [];
    if (!size) throw damaged();
    const { bv, b } = view(bufferView);
    const stride = bv.byteStride || size * n, base = (bv.byteOffset || 0) + (byteOffset || 0);
    if (count > 0 && base + stride * (count - 1) + size * n > (bv.byteOffset || 0) + bv.byteLength) throw damaged();
    const out = new Float64Array(count * n), d = new DataView(b.buffer, b.byteOffset, b.length);
    const k = normalized && norm ? 1 / norm : 1;
    if (componentType === 5126 && stride === 4 * n && (b.byteOffset + base) % 4 === 0) out.set(new Float32Array(b.buffer, b.byteOffset + base, count * n));
    else for (let e = 0; e < count; e++) for (let c = 0; c < n; c++) out[e * n + c] = d[get](base + e * stride + c * size, true) * k;
    if (normalized && norm) for (let i = 0; i < out.length; i++) if (out[i] < -1) out[i] = -1;
    return out;
  };
  const accessors = new Map();
  const accessor = i => {
    if (accessors.has(i)) return accessors.get(i);
    const a = json.accessors?.[i], n = a && NCOMP[a.type];
    if (!a || !n || !(a.count >= 0)) throw damaged();
    const out = a.bufferView != null ? readRaw(a.bufferView, a.byteOffset, a.componentType, n, a.count, a.normalized) : new Float64Array(a.count * n);
    if (a.sparse) {
      const s = a.sparse, idx = readRaw(s.indices.bufferView, s.indices.byteOffset, s.indices.componentType, 1, s.count, false);
      const val = readRaw(s.values.bufferView, s.values.byteOffset, a.componentType, n, s.count, a.normalized);
      for (let e = 0; e < s.count; e++) if (idx[e] < a.count) for (let c = 0; c < n; c++) out[idx[e] * n + c] = val[e * n + c];
    }
    const r = { data: out, n, count: a.count };
    accessors.set(i, r);
    return r;
  };
  // materials and textures
  const pos = [], col = [], has = [], uv = [], ti = [], refs = [], refIndex = new Map();
  let usedMat = false, usedVC = false, noUV = false;
  const wrap = m => m === 33071 ? 'clamp' : m === 33648 ? 'mirror' : 'repeat';
  const textureRef = (info, alpha, plain) => {
    const t = json.textures?.[info.index];
    const src = t && (t.source ?? t.extensions?.EXT_texture_webp?.source ?? t.extensions?.KHR_texture_basisu?.source ?? t.extensions?.MSFT_texture_dds?.source);
    const img = src != null ? json.images?.[src] : null;
    if (!img) return -1;
    const smp = json.samplers?.[t.sampler] || {};
    const key = [src, smp.wrapS, smp.wrapT, alpha, plain].join('|');
    if (refIndex.has(key)) return refIndex.get(key);
    // without its image: the material's own colour - or no colour, when that is just the default white
    const ref = { wrapS: wrap(smp.wrapS), wrapT: wrap(smp.wrapT), alpha, missing: plain ? null : 'tint', mime: img.mimeType, imageKey: 'image ' + src, name: img.name || img.uri || `image ${src}` };
    if (img.bufferView != null) {
      const { bv, b } = view(img.bufferView);
      ref.bytes = b.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
      if (!img.name) ref.name = `${name} (image ${src})`;
    } else if (img.uri) {
      const d = dataURI(img.uri);
      if (d) { ref.bytes = d.bytes; ref.mime ||= d.mime; if (!img.name) ref.name = `${name} (image ${src})`; }
      else { ref.name = img.uri; ref.base = dirOf(fileName); ref.uri = true; }
    } else return -1;
    refs.push(ref);
    refIndex.set(key, refs.length - 1);
    return refs.length - 1;
  };
  const material = i => {
    const m = i != null ? json.materials?.[i] : null;
    if (!m) return null;
    const sg = m.extensions?.KHR_materials_pbrSpecularGlossiness, pbr = m.pbrMetallicRoughness || {};
    return {
      factor: (sg ? sg.diffuseFactor : pbr.baseColorFactor) || [1, 1, 1, 1],
      tex: (sg ? sg.diffuseTexture : pbr.baseColorTexture) || null,
      alpha: m.alphaMode === 'MASK' || m.alphaMode === 'BLEND',
    };
  };
  // node transforms (4 × 4, column-major)
  const mul4 = (a, b) => { const r = new Array(16); for (let c = 0; c < 4; c++) for (let q = 0; q < 4; q++) { let v = 0; for (let k = 0; k < 4; k++) v += a[k * 4 + q] * b[c * 4 + k]; r[c * 4 + q] = v; } return r; };
  const local = nd => {
    if (Array.isArray(nd.matrix) && nd.matrix.length === 16) return nd.matrix.map(Number);
    const [tx, ty, tz] = nd.translation || [0, 0, 0], [x, y, z, w] = nd.rotation || [0, 0, 0, 1], [sx, sy, sz] = nd.scale || [1, 1, 1];
    return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
      2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
      2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
  };
  const emitPrimitive = (prim, M) => {
    const mode = prim.mode ?? 4;
    if (mode < 4 || prim.attributes?.POSITION == null) return;   // points and lines: nothing to build
    if (prim.extensions && Object.keys(prim.extensions).some(compressed) && json.accessors?.[prim.attributes.POSITION]?.bufferView == null)
      throw new Error(`${name} is compressed with ${compressed(Object.keys(prim.extensions).find(compressed))}, which the editor can't unpack: export it again without compression.`);
    const P = accessor(prim.attributes.POSITION), nv = P.count;
    const I = prim.indices != null ? accessor(prim.indices).data : null, ni = I ? I.length : nv;
    const at = k => I ? I[k] : k;
    const tri = [];
    if (mode === 4) for (let k = 0; k + 2 < ni; k += 3) tri.push(at(k), at(k + 1), at(k + 2));
    else if (mode === 5) for (let k = 0; k + 2 < ni; k++) tri.push(...(k & 1 ? [at(k + 1), at(k), at(k + 2)] : [at(k), at(k + 1), at(k + 2)]));
    else if (mode === 6) for (let k = 1; k + 1 < ni; k++) tri.push(at(0), at(k), at(k + 1));
    const mat = material(prim.material);
    const C = prim.attributes.COLOR_0 != null ? accessor(prim.attributes.COLOR_0) : null;
    const factor = mat ? mat.factor : [1, 1, 1, 1];
    const plain = factor.slice(0, 3).every(v => v === 1) && !C;
    let ref = -1, U = null, T = null;
    if (mat && mat.tex) {
      const tt = mat.tex.extensions?.KHR_texture_transform, set = tt?.texCoord ?? mat.tex.texCoord ?? 0;
      const ua = prim.attributes['TEXCOORD_' + set];
      if (ua != null) { U = accessor(ua); ref = textureRef(mat.tex, mat.alpha, plain); }
      else noUV = true;
      if (tt) {
        const [ox, oy] = tt.offset || [0, 0], r = tt.rotation || 0, [sx, sy] = tt.scale || [1, 1], c = Math.cos(r), s = Math.sin(r);
        T = [c * sx, s * sy, ox, -s * sx, c * sy, oy];
      }
    }
    const coloured = !!mat || !!C;
    if (mat) usedMat = true;
    if (C) usedVC = true;
    // a mirrored node turns the triangles inside out: keep their corners in the usual order
    const det = M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]);
    for (let k = 0; k + 2 < tri.length; k += 3) {
      const cs = det < 0 ? [tri[k], tri[k + 2], tri[k + 1]] : [tri[k], tri[k + 1], tri[k + 2]];
      if (cs.some(a => !(a >= 0 && a < nv))) continue;
      for (const a of cs) {
        const x = P.data[a * 3], y = P.data[a * 3 + 1], z = P.data[a * 3 + 2];
        pos.push(M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]);
        for (let c = 0; c < 3; c++) col.push(SRGB8(factor[c] * (C ? C.data[a * C.n + c] : 1)));   // (both linear)
        if (ref >= 0) {
          let u = U.data[a * 2], v = U.data[a * 2 + 1];
          if (T) [u, v] = [T[0] * u + T[1] * v + T[2], T[3] * u + T[4] * v + T[5]];
          uv.push(u, v);
        } else uv.push(0, 0);
      }
      has.push(coloured ? 1 : 0);
      ti.push(ref);
    }
  };
  const meshes = json.meshes || [];
  const visit = (i, parent, depth, seen) => {
    const nd = json.nodes?.[i];
    if (!nd || depth > 64 || seen.has(i)) return;
    const M = mul4(parent, local(nd));
    if (nd.mesh != null) for (const prim of meshes[nd.mesh]?.primitives || []) emitPrimitive(prim, M);
    seen.add(i);
    for (const c of nd.children || []) visit(c, M, depth + 1, seen);
    seen.delete(i);
  };
  const ID4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scene = json.scenes?.[json.scene ?? 0];
  let roots = scene?.nodes;
  if (!roots) {   // no scene: every node that is nobody's child
    const child = new Set((json.nodes || []).flatMap(n => n.children || []));
    roots = (json.nodes || []).map((_, i) => i).filter(i => !child.has(i));
  }
  for (const r of roots) visit(r, ID4, 0, new Set());
  if (!pos.length && !(json.nodes || []).length) for (const m of meshes) for (const prim of m.primitives || []) emitPrimitive(prim, ID4);
  const mesh = finishMesh(pos, col, has, 'glTF ' + ([usedMat && 'materials', usedVC && 'vertex colours'].filter(Boolean).join(' and ') || 'materials'), { uv, ti, refs });
  mesh.up = 'y';
  if (noUV) mesh.note = 'Some textured parts have no texture coordinates, so they show their material\'s plain colour.';
  return mesh;
}

// ── 3MF ────────────────────────────────────────────
// A zip of XML. Colours: <basematerials> (displaycolor) and the materials extension's <colorgroup>,
// per object (pid / pindex) or per triangle (pid, p1 p2 p3); textures: <texture2d> images in the zip,
// with <texture2dgroup> coordinates. Objects made of components and the production extension's
// separate model files are followed; build items' transforms are applied.

/** The files of a zip archive whose names pass `want` (deflate or stored; zip64 sizes understood). */
async function unzip(buf, want, what = 'This 3MF file') {
  const dv = new DataView(buf), bytes = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error(`${what} is not a valid zip archive.`);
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
    if (lho + 30 > buf.byteLength || dv.getUint32(lho, true) !== 0x04034b50) throw new Error(`${what} is damaged.`);
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    if (start + csize > buf.byteLength) throw new Error(`${what} is cut short.`);
    const data = bytes.subarray(start, start + csize);
    if (method === 0) out.set(name, data);
    else if (method === 8) out.set(name, await inflateRaw(data));
    else throw new Error(`${what} uses a zip compression the browser can't read (method ${method}${dv.getUint16(p - 46 - nl - xl - cl + 8, true) & 1 ? ', encrypted' : ''}).`);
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
  const files = await unzip(buf, n => /\.model$/i.test(n) || /\.(png|jpe?g)$/i.test(n));
  if (![...files.keys()].some(n => /\.model$/i.test(n))) throw new Error('This 3MF file has no 3D model inside.');
  const dec = new TextDecoder();
  const models = new Map();   // path → { objects: Map(id → object), props: Map(id → [rgb]), textures, texGroups, build: [...] }
  for (const [name, data] of files) if (/\.model$/i.test(name)) models.set('/' + name.replace(/^\/+/, ''), parse3MFModel(dec.decode(data)));
  const images = new Map([...files].map(([n, d]) => [n.replace(/^\/+/, '').toLowerCase(), d]));
  const uv = [], ti = [], refs = [], refIndex = new Map();
  const texRef = (path, model, texid) => {
    const t = model.textures.get(texid);
    if (!t) return -1;
    const key = path + '#' + texid;
    if (!refIndex.has(key)) {
      const name = (t.path || '').replace(/^\/+/, '');
      refs.push({ name: name || `texture ${texid}`, bytes: images.get(name.toLowerCase()), mime: t.mime, wrapS: t.wrapS, wrapT: t.wrapT, missing: null });
      refIndex.set(key, refs.length - 1);
    }
    return refIndex.get(key);
  };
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
        // a texture: coordinates p1 p2 p3 of a texture2dgroup (3MF's v runs upwards)
        const tg = tr.pid != null ? model.texGroups.get(tr.pid) : tr.p1 == null && obj.pid != null ? model.texGroups.get(obj.pid) : null;
        if (tg) {
          const ids = tr.pid != null && tr.p1 != null ? [tr.p1, tr.p2 ?? tr.p1, tr.p3 ?? tr.p1] : [obj.pindex ?? 0, obj.pindex ?? 0, obj.pindex ?? 0];
          const k = texRef(path, model, tg.texid);
          if (k >= 0 && ids.every(i => i >= 0 && i * 2 + 1 < tg.uv.length)) {
            for (const i of ids) uv.push(tg.uv[i * 2], 1 - tg.uv[i * 2 + 1]);
            ti.push(k); for (let c = 0; c < 9; c++) col.push(255); has.push(1); usedColour = true;
            continue;
          }
        }
        uv.push(0, 0, 0, 0, 0, 0); ti.push(-1);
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
  return finishMesh(pos, col, has, usedColour ? '3MF colours / materials' : '', { uv, ti, refs });
}

/** One .model XML file: objects (mesh or components), colour groups, build items. A small tag scanner (fast on big meshes). */
function parse3MFModel(xml) {
  const objects = new Map(), props = new Map(), build = [], textures = new Map(), texGroups = new Map();
  const tile = s => /mirror/i.test(s || '') ? 'mirror' : /clamp|none/i.test(s || '') ? 'clamp' : 'repeat';
  const attrs = s => { const o = {}; for (const m of s.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) o[m[1].split(':').pop()] = m[3] ?? m[4]; return o; };
  const matrix = s => { const a = (s || '').trim().split(/\s+/).map(Number); return a.length === 12 && a.every(Number.isFinite) ? a : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; };
  const num = v => v == null ? null : +v;
  let obj = null, group = null, verts = null, tris = null, tgroup = null;
  for (const m of xml.matchAll(/<(\/?)([\w:.-]+)([^>]*?)(\/?)>/g)) {
    const close = m[1] === '/', tag = m[2].split(':').pop(), selfClose = m[4] === '/';
    if (close) {
      if (tag === 'object') { if (obj && verts) obj.mesh = { v: Float32Array.from(verts), t: tris }; obj = null; verts = null; tris = null; }
      else if (tag === 'basematerials' || tag === 'colorgroup') group = null;
      else if (tag === 'texture2dgroup') tgroup = null;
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
      case 'texture2d': textures.set(+a.id, { path: a.path, mime: a.contenttype, wrapS: tile(a.tilestyleu), wrapT: tile(a.tilestylev) }); break;
      case 'texture2dgroup': tgroup = { texid: +a.texid, uv: [] }; texGroups.set(+a.id, tgroup); if (selfClose) tgroup = null; break;
      case 'tex2coord': if (tgroup) tgroup.uv.push(+a.u || 0, +a.v || 0); break;
    }
  }
  return { objects, props, build, textures, texGroups };
}
