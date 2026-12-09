'use strict';
// ══════════════════════════════════════════════════
// TRACK DECODING: PolyTrack1 (this site's codes) and PolyTrack2 (the game's own exports)
// ══════════════════════════════════════════════════
// Both: "PolyTrackN" + base62(deflate(base62(deflate(header + parts)))).
//   header: name length, name, author length, author; PolyTrack2 then has a flag byte (1: 4 bytes of
//           last-modified time follow).
//   parts:  environment, sun, x / y / z offsets (int32, added to every coordinate), byte widths (x bits
//           0-1, y 2-3, z 4-5), then per part ID: id, count (uint32), and per part x, y, z, then
//           PolyTrack1: rotation, axis, colour bytes - PolyTrack2: one byte rotation | axis << 2, colour;
//           then a 16-bit checkpoint order (checkpoint IDs) and a 32-bit start order (start IDs).
// (CHECKPOINT_IDS, START_IDS, BASE62: encoder.js)

async function zlibInflate(data) {
  const ds = new DecompressionStream('deflate'), writer = ds.writable.getWriter();
  writer.write(data).catch(() => {}); writer.close().catch(() => {});
  const reader = ds.readable.getReader(), parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); size += value.length;
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** The inverse of encode62: base-62 text → bytes (null on a character outside the alphabet). */
function decode62(str) {
  const out = new Uint8Array(Math.ceil(str.length * 6 / 8) + 1);
  let bit = 0;
  for (let i = 0; i < str.length; i++) {
    const v = BASE62.indexOf(str[i]);
    if (v < 0) return null;
    // values 30 / 31 stand for 5 bits (their 6th bit was the next character's)
    const n = (v & 30) === 30 ? 5 : 6;
    for (let k = 0; k < n; k++) {
      if ((v >> k) & 1) out[(bit + k) >> 3] |= 1 << ((bit + k) & 7);
    }
    bit += n;
  }
  return out.subarray(0, bit >> 3);
}

/**
 * Decode a track code → { name, author, environment, sun, parts: [{ id, x, y, z, rot, axis, color, cp, start }] }
 * (coordinates as the game places them, offsets applied). Throws an Error with a plain message.
 */
async function decodeTrack(code) {
  const text = String(code).replace(/\s+/g, '');
  const m = /^PolyTrack([12])(.*)$/.exec(text);
  if (!m) throw new Error('This is not a PolyTrack track code (it should start with "PolyTrack").');
  const version = +m[1];
  const fail = () => { throw new Error('The track code is damaged or cut short - copy it again from the game.'); };
  let bytes;
  try {
    const outer = decode62(m[2]);
    if (!outer) fail();
    const inner = new TextDecoder().decode(await zlibInflate(outer));
    const raw = decode62(inner);
    if (!raw) fail();
    bytes = await zlibInflate(raw);
  } catch (e) { if (e.message.startsWith('The track code')) throw e; fail(); }
  let o = 0;
  const need = n => { if (o + n > bytes.length) fail(); };
  const u8 = () => { need(1); return bytes[o++]; };
  const uint = n => { need(n); let v = 0; for (let k = 0; k < n; k++) v += bytes[o++] * 2 ** (8 * k); return v; };
  const int32 = () => uint(4) | 0;
  const str = () => { const n = u8(); need(n); const s = new TextDecoder().decode(bytes.subarray(o, o + n)); o += n; return s; };
  const name = str(), author = str();
  if (version === 2 && u8() === 1) uint(4);   // (last modified)
  const environment = u8(), sun = u8();
  const ox = int32(), oy = int32(), oz = int32();
  const w = u8(), xB = w & 3, yB = (w >> 2) & 3, zB = (w >> 4) & 3;
  if (!xB || !yB || !zB) fail();
  const parts = [];
  while (o < bytes.length) {
    const id = u8(), count = uint(4);
    const cpId = CHECKPOINT_IDS.has(id), startId = START_IDS.has(id);
    if (count > (bytes.length - o) / (xB + yB + zB + 2)) fail();
    for (let i = 0; i < count; i++) {
      const x = uint(xB) + ox, y = uint(yB) + oy, z = uint(zB) + oz;
      let rot, axis;
      if (version === 1) { rot = u8(); axis = u8(); } else { const b = u8(); rot = b & 3; axis = (b >> 2) & 7; }
      const color = u8();
      const cp = cpId ? uint(2) : null, start = startId ? uint(4) : null;
      parts.push({ id, x, y, z, rot, axis, color, cp, start });
    }
  }
  return { name, author, environment, sun, parts, version };
}
