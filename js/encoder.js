'use strict';
// ══════════════════════════════════════════════════
// TRACK ENCODING (PolyTrack1 format)
// ══════════════════════════════════════════════════

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

async function zlibCompress(data) {
  // Written into the compressor and read back chunk by chunk. (Reading it with
  // new Response(stream).arrayBuffer() can stall for ~45 s in Chrome after the page has made a few
  // hundred fetches, e.g. elevation lookups for a long KML path - measured.)
  const cs = new CompressionStream('deflate'), writer = cs.writable.getWriter();
  writer.write(data); writer.close();
  const reader = cs.readable.getReader(), parts = [];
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

/** PolyTrack's variable-width base-62 bit packing. */
function encode62(buf) {
  let b = 0, r = '';
  while (b < buf.length * 8) {
    const bi = b >>> 3, off = b & 7;
    if (bi >= buf.length) break;
    let v = off <= 2 || bi >= buf.length - 1
      ? (buf[bi] >>> off) & 63
      : ((buf[bi] >>> off) & 63) | ((buf[bi + 1] & (63 >>> (8 - off))) << (8 - off));
    if ((v & 30) === 30) { v &= 31; b += 5; } else b += 6;
    r += BASE62[v];
  }
  return r;
}

/** Bytes needed to store coordinate values up to `max`. */
const byteWidth = max => max < 128 ? 1 : max < 32768 ? 2 : max < 8388608 ? 3 : 4;

/** Extra per-block payload bytes required by certain block IDs. */
const CHECKPOINT_IDS = new Set([52, 65, 75, 77]);  // followed by a 16-bit checkpoint order
const START_IDS = new Set([5, 91, 92, 93]);        // followed by a 32-bit start order

/**
 * Serialize lines into the PolyTrack binary block list. A line is
 *   { id, rot, axis?, color?, cpIndex?, points: [{ x, y, z, cpIndex? }] }  or, for big pictures,
 *   { id, rot, axis?, color?, packed: [x, y, z, x, y, z, ...], unique?: true }
 * (unique: the line's positions are known to be distinct and not shared with other lines of the same
 * block ID, so the duplicate check - and its memory - is skipped). Millions of blocks are fine: blocks
 * are kept in typed arrays and written straight into one pre-sized buffer.
 * Coordinates are shifted so all are non-negative; exact duplicate blocks are dropped.
 */
function buildBinary(lines, environment = 0, sun = 0) {
  const each = (l, fn) => {
    if (l.packed) { const q = l.packed; for (let i = 0; i < q.length; i += 3) fn(q[i], q[i + 1], q[i + 2], l.cpIndex ?? 0, l.startIndex ?? 0); }
    else for (const p of l.points) fn(p.x, p.y, p.z, p.cpIndex ?? l.cpIndex ?? 0, p.startIndex ?? l.startIndex ?? 0);
  };
  const size = l => l.packed ? l.packed.length / 3 : l.points.length;
  let mnX = Infinity, mnY = Infinity, mnZ = Infinity, count = 0;
  for (const l of lines) {
    each(l, (x, y, z) => { if (x < mnX) mnX = x; if (y < mnY) mnY = y; if (z < mnZ) mnZ = z; });
    count += size(l);
  }
  if (!count) return new Uint8Array(0);
  // Shift so every coordinate is non-negative. X / Z shift by whole blocks (multiples of 4), so a
  // picture's alignment to the map preview's 4 × 4-unit pixel grid survives.
  const up4 = v => v < 0 ? Math.ceil(-v / 4) * 4 : 0;
  const sx = up4(mnX), sy = mnY < 0 ? -mnY : 0, sz = up4(mnZ);

  // group by block ID (kept in first-seen order inside a group, IDs written in ascending order)
  const byId = new Map();
  for (const l of lines) {
    if (!isValidBlockId(l.id)) throw new Error(`Block ID ${l.id} does not exist in PolyTrack - the game would reject the whole track.`);
    if (!byId.has(l.id)) byId.set(l.id, []);
    byId.get(l.id).push(l);
  }
  const groups = new Map();
  let mxX = 0, mxY = 0, mxZ = 0, dupes = 0;
  for (const [id, ls] of byId) {
    const cap = ls.reduce((n, l) => n + size(l), 0);
    const g = { n: 0, x: new Int32Array(cap), y: new Int32Array(cap), z: new Int32Array(cap), rot: new Uint8Array(cap), axis: new Uint8Array(cap), color: new Uint8Array(cap), cp: new Uint32Array(cap), st: START_IDS.has(id) ? new Uint32Array(cap) : null };
    const check = !ls.every(l => l.unique);
    const seen = check ? new Set() : null;
    for (const l of ls) {
      const rot = l.rot || 0, axis = l.axis || 0, color = l.color || 0;
      each(l, (px, py, pz, cp, st) => {
        const x = Math.round(px + sx), y = Math.round(py + sy), z = Math.round(pz + sz);
        if (check) {
          const key = x < 131072 && z < 131072 && y < 21845 ? ((x * 131072 + z) * 524288 + y * 24 + rot * 6 + axis) : `${x},${y},${z},${rot},${axis}`;
          if (seen.has(key)) { dupes++; return; }
          seen.add(key);
        }
        const i = g.n++;
        g.x[i] = x; g.y[i] = y; g.z[i] = z; g.rot[i] = rot; g.axis[i] = axis; g.color[i] = color; g.cp[i] = cp;
        if (g.st) g.st[i] = st;
        if (x > mxX) mxX = x; if (y > mxY) mxY = y; if (z > mxZ) mxZ = z;
      });
    }
    groups.set(id, g);
  }

  const xB = byteWidth(mxX), yB = byteWidth(mxY), zB = byteWidth(mxZ);
  // the format has 2 bits per axis for the byte count: 4-byte coordinates can't be written
  if (Math.max(xB, yB, zB) > 3)
    throw new Error(`Too far apart: the track spans ${Math.max(mxX, mxY, mxZ).toLocaleString('en-US')} units, PolyTrack codes hold up to 8,388,607.`);
  const ids = [...groups.keys()].sort((a, b) => a - b);
  const extra = id => (CHECKPOINT_IDS.has(id) ? 2 : 0) + (START_IDS.has(id) ? 4 : 0);
  let total = 2 + 12 + 1;
  for (const id of ids) total += 5 + groups.get(id).n * (xB + yB + zB + 3 + extra(id));
  const bin = new Uint8Array(total);
  let o = 0;
  const put = (v, n) => { for (let k = 0; k < n; k++) bin[o++] = (v >>> (k * 8)) & 255; };
  bin[o++] = environment; bin[o++] = sun; o += 12;   // three zero 32-bit fields
  bin[o++] = (zB << 4) | (yB << 2) | xB;
  dbg(`Binary: max=(${mxX},${mxY},${mxZ}) bw=(${xB},${yB},${zB}) shift=(${sx},${sy},${sz})`);
  for (const id of ids) {
    const g = groups.get(id), cpId = CHECKPOINT_IDS.has(id), startId = START_IDS.has(id);
    bin[o++] = id; put(g.n, 4);
    for (let i = 0; i < g.n; i++) {
      put(g.x[i], xB); put(g.y[i], yB); put(g.z[i], zB);
      bin[o++] = g.rot[i]; bin[o++] = g.axis[i]; bin[o++] = g.color[i];
      if (cpId) put(g.cp[i], 2);   // 16-bit checkpoint order
      if (startId) put(g.st[i], 4);   // 32-bit start order (several starts: where each player spawns)
    }
  }
  dbg(`Binary: ${bin.length} bytes - IDs: ${ids.map(id => `${id}×${groups.get(id).n}`).join(', ')}` +
      (dupes ? ` (${dupes} duplicate blocks skipped)` : ''), 'ok');
  return bin;
}

/** Encode a UTF-8 string, truncated so its byte length fits in one length byte. */
function encodeLabel(str) {
  const bytes = new TextEncoder().encode(str);
  return bytes.length <= 255 ? bytes : bytes.slice(0, 255);
}

/**
 * environment: 0 = Summer, 1 = Winter, 2 = Desert (ground colour and scenery).
 * sun: 0-179 - the sun stands at compass angle 2 × sun degrees (0 = +X, 45 = +Z), always about 38° high
 * (the game's light direction is normalize(cos a, 0.78, sin a)).
 */
async function encodeTrack(lines, name, author, environment = 0, sun = 0) {
  const bin = buildBinary(lines, environment, ((Math.round(sun) % 180) + 180) % 180);
  const nb = encodeLabel(name), ab = encodeLabel(author);
  const full = new Uint8Array(2 + nb.length + ab.length + bin.length);
  let o = 0;
  full[o++] = nb.length; full.set(nb, o); o += nb.length;
  full[o++] = ab.length; full.set(ab, o); o += ab.length;
  full.set(bin, o);
  const inner = encode62(await zlibCompress(full));
  const outer = encode62(await zlibCompress(new TextEncoder().encode(inner)));
  return 'PolyTrack1' + outer;
}

// ── Output panel ───────────────────────────────────
function emitCode(code, lines = []) {
  state.code = code;
  $('outputCode').textContent = code;
  setStat('E', (code.length / 1024).toFixed(1) + ' KB');
  // Without a start block the game has nowhere to put the car
  const hasStart = lines.some(l => START_IDS.has(l.id) && (l.packed ? l.packed.length : l.points.length));
  const parts = lines.reduce((n, l) => n + (l.packed ? l.packed.length / 3 : l.points.length), 0);
  const ready = `Code ready - ${code.length.toLocaleString()} characters`;
  if (parts > BIG_TRACK_PARTS) log(`${ready}. ${parts.toLocaleString()} parts: may load slowly in the game, or never.`, 'warn');
  else if (hasStart || state.mode === 'pixel') log(ready, 'ok');
  else log(`${ready}, but no start block: the track can't be driven.`, 'warn');
  dbg(`Encoded: ${code.length} chars`, 'ok');
}

async function copyCode() {
  if (!state.code) { toast('Nothing to copy yet'); return; }
  try {
    await navigator.clipboard.writeText(state.code);
    toast('Copied!');
  } catch {
    // Clipboard API can be blocked (e.g. file:// or no permission) - fall back to selecting the text
    const range = document.createRange();
    range.selectNodeContents($('outputCode'));
    const sel = getSelection();
    sel.removeAllRanges(); sel.addRange(range);
    toast('Copy blocked by browser - text selected, press Ctrl/Cmd+C');
  }
}

function downloadCode() {
  if (!state.code) { toast('Nothing to download yet'); return; }
  const name = ((state.mode === 'tests' ? testTracks()[testsState.sel]?.name : $(state.mode + 'TrackName')?.value) || 'polytrack').replace(/\W+/g, '_') || 'polytrack';
  downloadBlob(state.code, 'text/plain', name + '.txt');
}
