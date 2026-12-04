'use strict';
// ══════════════════════════════════════════════════
// TRACK PIECES - a "recipe" of pieces → positioned game parts
// ══════════════════════════════════════════════════
//
// A track is described as a list of pieces laid end to end, like a toy train set:
//   S5  straight, 5 blocks          L2 / R2  left / right turn, size 1 (sharp) … 5 (very wide)
//   U2  climb 2 levels              D1       descend 1 level   (1 level = 4 units = 20 m)
//   ZL / ZR  S-bend one lane left / right     C  checkpoint     J2  gap of 2 blocks
//   ( … )x4  repeat the pieces in brackets
// The layout below knows how every piece connects (all geometry is checked against the real game by
// tests/polytrack), so the user never deals with block IDs, coordinates or rotations.

const PART_BY_ID = new Map(PART_CATALOG.map(p => [p.id, p]));

/** "PlaneSlopeUpLong" → "Plane Slope Up Long" */
const partLabel = name => name.replace(/([a-z])([A-Z0-9])/g, '$1 $2');

/** World tiles [x, y, z, …] of part `id` placed at (x, y, z) with rotation `rot` (the game's own rule). */
function partTiles(id, rot, x, y, z) {
  const t = PART_BY_ID.get(id).t, out = new Array(t.length);
  for (let i = 0; i < t.length; i += 3) {
    let tx = t[i], tz = t[i + 2];
    for (let r = 0; r < rot; r++) { const nx = tz; tz = -tx - 1; tx = nx; }
    out[i] = x + tx; out[i + 1] = y + t[i + 1]; out[i + 2] = z + tz;
  }
  return out;
}

/**
 * The two road families the builder can lay.
 *   road  - the game's race-track pieces with barriers and real curves
 *   plane - open flat platform blocks, any width, square corners
 * rampLow / rampHigh are the two halves of a ramp (together 16 units long, 4 units up).
 */
const TRACK_STYLES = {
  road:  { straight: 0,  start: 5,  finish: 6,  checkpoint: 52, rampLow: 38,  rampHigh: 39,
           turn: { 1: 1, 2: 36, 3: 37, 4: 82, 5: 83 }, zigLeft: 41, zigRight: 42 },
  plane: { straight: 25, start: 92, finish: 76, checkpoint: 75, rampLow: 145, rampHigh: 146 },
};

const TURN_SIZES = { 1: 'Sharp', 2: 'Tight', 3: 'Medium', 4: 'Wide', 5: 'Very wide' };
const MAX_PIECES = 20000;
/** Two different pieces in the same column closer than this (in units) vertically collide. */
const VERTICAL_CLEARANCE = 3;

const PIECE_INFO = {
  S:  { name: 'Straight',    max: 2000, def: 1 },
  L:  { name: 'Left turn',   max: 5,    def: 2 },
  R:  { name: 'Right turn',  max: 5,    def: 2 },
  U:  { name: 'Hill up',     max: 100,  def: 1 },
  D:  { name: 'Hill down',   max: 100,  def: 1 },
  ZL: { name: 'S-bend left', max: 50,   def: 1 },
  ZR: { name: 'S-bend right', max: 50,  def: 1 },
  C:  { name: 'Checkpoint',  max: 1,    def: 1 },
  J:  { name: 'Gap',         max: 50,   def: 1 },
};

// ── Recipe text ⇄ piece list ───────────────────────
/** Parse recipe text into a flat list of pieces [{ t, n }]. Throws a readable Error on bad input. */
function parseRecipe(text) {
  const src = text.toUpperCase();
  let pos = 0;
  const skip = () => { while (pos < src.length && /[\s,;]/.test(src[pos])) pos++; };
  const number = () => { const m = /^\d+/.exec(src.slice(pos)); if (m) pos += m[0].length; return m ? +m[0] : null; };

  function group(depth) {
    const out = [];
    for (;;) {
      skip();
      if (pos >= src.length) { if (depth) throw new Error('Recipe: a "(" is never closed with ")".'); return out; }
      const ch = src[pos];
      if (ch === ')') { if (!depth) throw new Error('Recipe: ")" without a matching "(".'); pos++; return out; }
      if (ch === '(') {
        pos++;
        const inner = group(depth + 1);
        skip();
        let times = 1;
        if (src[pos] === 'X' || src[pos] === '*') {
          pos++; skip();
          times = number();
          if (times === null) throw new Error('Recipe: "x" after ")" needs how many times to repeat, e.g. (S2 L1)x3.');
        }
        if (inner.length * times + out.length > MAX_PIECES) throw new Error(`Recipe is too long (more than ${MAX_PIECES.toLocaleString()} pieces).`);
        for (let i = 0; i < times; i++) out.push(...inner);
        continue;
      }
      const m = /^(ZL|ZR|[SLRUDCJ])/.exec(src.slice(pos));
      if (!m) throw new Error(`Recipe: "${/^[^\s,;()]{1,12}/.exec(text.slice(pos))[0]}" is not a piece. Pieces are S, L, R, U, D, ZL, ZR, C and J.`);
      pos += m[0].length;
      const t = m[0], info = PIECE_INFO[t];
      const back = pos;
      while (src[pos] === ' ') pos++;                 // "S 3" means S3
      let n = number();
      if (n === null) { pos = back; n = info.def; }
      if (n < 1 || n > info.max) {
        throw new Error(t === 'L' || t === 'R' ? `Recipe: ${t}${n} - turn sizes go from 1 (sharp) to 5 (very wide).`
          : `Recipe: ${t}${n} - the number must be between 1 and ${info.max}.`);
      }
      out.push({ t, n });
      if (out.length > MAX_PIECES) throw new Error(`Recipe is too long (more than ${MAX_PIECES.toLocaleString()} pieces).`);
    }
  }
  return group(0);
}

const pieceToken = p => p.t + (p.t === 'C' || (p.n === 1 && p.t !== 'L' && p.t !== 'R') ? '' : p.n);

/** Piece list → recipe text (neighbouring straights are merged). */
function formatRecipe(pieces) {
  const out = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (p.t === 'S' && last?.t === 'S') last.n += p.n; else out.push({ ...p });
  }
  return out.map(pieceToken).join(' ');
}

// ── Layout ─────────────────────────────────────────
/**
 * Lays pieces one after another, like a turtle: it keeps the position of the next block, the
 * road height and the heading (index into CARDINALS; 0 = north / -Z).
 *
 *   const lay = new TrackLayout({ style: 'road', width: 1, cpEvery: 30 });
 *   lay.start(); pieces.forEach(p => lay.add(p)); lay.finish();
 *   lay.parts       [{ id, rot, x, y, z, kind, piece, cp?, tiles }]
 *   lay.path        centre line [{ x, y, z, gap? }] in units
 *   lay.collisions  [{ piece, other }] - pieces that run into earlier ones
 */
class TrackLayout {
  constructor({ style = 'road', width = 1, cpEvery = 0 } = {}) {
    this.style = style;
    this.S = TRACK_STYLES[style];
    this.plane = style === 'plane';
    this.w = this.plane ? clamp(width, 1, 12) : 1;
    this.cpEvery = cpEvery;
    this.x = 0; this.y = 0; this.z = 0; this.h = 0;
    this.parts = [];
    this.path = [];
    this.occ = new Map();      // column → [y, partIndex, y, partIndex, …]
    this.cells = new Map();    // plane style: "x,y,z" → index of the flat part there
    this.collisions = [];
    this.hit = new Set();      // part indexes involved in a collision
    this.cpCount = 0;
    this.sinceCp = 0;
    this.blocks = 0;           // driving distance in blocks
    this.pieceIdx = -1;        // -1 = start, then index into the piece list
  }

  get fwd() { return CARDINALS[this.h]; }
  static left(h) { return (h + 1) % 4; }
  static right(h) { return (h + 3) % 4; }

  // ── Low level ────────────────────────────────────
  _addPart(id, rot, x, y, z, kind, cp) {
    const index = this.parts.length;
    const tiles = partTiles(id, rot, x, y, z);
    const part = { id, rot, x, y, z, kind, piece: this.pieceIdx, tiles };
    if (cp !== undefined) part.cp = cp;
    let clash = -1;
    for (let i = 0; i < tiles.length; i += 3) {
      const key = (tiles[i] + 32768) * 65536 + tiles[i + 2] + 32768, ty = tiles[i + 1];
      let col = this.occ.get(key);
      if (!col) this.occ.set(key, col = []);
      for (let j = 0; j < col.length; j += 2) {
        if (col[j + 1] !== index && Math.abs(col[j] - ty) < VERTICAL_CLEARANCE) clash = col[j + 1];
      }
      col.push(ty, index);
    }
    this.parts.push(part);
    if (clash >= 0) {
      this.collisions.push({ piece: this.pieceIdx, other: this.parts[clash].piece, part: index });
      this.hit.add(index); this.hit.add(clash);
    }
    return part;
  }

  /** A flat block. Plane-style blocks may be laid twice (wide corners, level crossings) - they merge. */
  _flat(x, y, z, kind = 'road', cp) {
    const id = this.S[kind === 'road' ? 'straight' : kind];
    if (!this.plane) return this._addPart(id, this.h, x, y, z, kind, cp);
    const key = `${x},${y},${z}`, at = this.cells.get(key);
    if (at === undefined) {
      this.cells.set(key, this.parts.length);
      return this._addPart(id, kind === 'road' ? 0 : this.h, x, y, z, kind, cp);
    }
    const old = this.parts[at];
    if (old.kind === 'road' && kind !== 'road') { old.id = id; old.rot = this.h; old.kind = kind; if (cp !== undefined) old.cp = cp; }
    return old;
  }

  /** Offsets across the road (perpendicular to heading h), in units. */
  _across(h = this.h) {
    const r = CARDINALS[TrackLayout.right(h)], half = Math.floor(this.w / 2), out = [];
    for (let i = 0; i < this.w; i++) out.push([r.dx * (i - half) * CS, r.dz * (i - half) * CS]);
    return out;
  }

  /** One block of road across the full width at (x, z). Gates span the width; a start sits in the middle. */
  _slab(x, z, kind = 'road', h = this.h) {
    const cp = kind === 'checkpoint' ? this.cpCount++ : undefined;
    const keep = this.h; this.h = h;
    for (const [ox, oz] of this._across(h)) {
      const centre = ox === 0 && oz === 0;
      this._flat(x + ox, this.y, z + oz, kind === 'start' && !centre ? 'road' : kind, cp);
    }
    this.h = keep;
  }

  /** Plane style: a width × width square (the inside of a corner). */
  _square(x, z) {
    const half = Math.floor(this.w / 2);
    for (let i = 0; i < this.w; i++) for (let j = 0; j < this.w; j++) {
      this._flat(x + (i - half) * CS, this.y, z + (j - half) * CS);
    }
  }

  _point(x, z, y = this.y, gap = false) { this.path.push(gap ? { x, y, z, gap } : { x, y, z }); }
  _advance(units) { this.x += this.fwd.dx * units; this.z += this.fwd.dz * units; }

  /** One straight block (road, checkpoint, start or finish) and step forward. */
  _unit(kind = 'road') {
    if (this.plane) this._slab(this.x, this.z, kind);
    else this._flat(this.x, this.y, this.z, kind, kind === 'checkpoint' ? this.cpCount++ : undefined);
    this._point(this.x, this.z);
    this._advance(CS);
    this.blocks++;
    this.sinceCp = kind === 'checkpoint' ? 0 : this.sinceCp + 1;
  }

  // ── Pieces ───────────────────────────────────────
  start() { this.pieceIdx = -1; this._unit('start'); this.sinceCp = 0; }
  finish() { this.pieceIdx = Infinity; this._unit('finish'); }

  add(piece, index = this.pieceIdx + 1) {
    this.pieceIdx = index;
    const { t, n } = piece;
    if (t === 'S') {
      for (let i = 0; i < n; i++) {
        // automatic checkpoints replace a straight block (not the first one after a bend)
        const auto = this.cpEvery > 0 && this.sinceCp >= this.cpEvery && (i > 0 || n === 1);
        this._unit(auto ? 'checkpoint' : 'road');
      }
    } else if (t === 'C') this._unit('checkpoint');
    else if (t === 'L' || t === 'R') this._turn(t === 'L', n);
    else if (t === 'U') for (let i = 0; i < n; i++) this._ramp(true);
    else if (t === 'D') for (let i = 0; i < n; i++) this._ramp(false);
    else if (t === 'ZL' || t === 'ZR') for (let i = 0; i < n; i++) this._zig(t === 'ZL');
    else if (t === 'J') { this._advance(n * CS); this._point(this.x - this.fwd.dx * CS, this.z - this.fwd.dz * CS, this.y, true); this.blocks += n; }
  }

  /**
   * Quarter turn of size k. Road style uses the game's curve parts: a k×k-block quadrant whose
   * centre line is an arc of radius 4k - 2 units. At rotation 0 the part is entered heading north
   * and left heading east, so right turns use rotation = heading; left turns drive the same part
   * the other way round. Plane style lays the same corner as a square "L".
   */
  _turn(left, k) {
    const f = this.fwd, h2 = left ? TrackLayout.left(this.h) : TrackLayout.right(this.h), s = CARDINALS[h2];
    const { x, z } = this, r = 4 * k - 2;
    if (this.plane) {
      // legs of m blocks either side of the corner square; wide roads need legs at least half the
      // width long so the square never reaches into the neighbouring pieces
      const m = Math.max(k - 1, Math.floor(this.w / 2));
      for (let i = 0; i < m; i++) { this._slab(x + f.dx * CS * i, z + f.dz * CS * i); this._point(x + f.dx * CS * i, z + f.dz * CS * i); }
      const cx = x + f.dx * CS * m, cz = z + f.dz * CS * m;
      this._square(cx, cz); this._point(cx, cz);
      for (let j = 1; j <= m; j++) { this._slab(cx + s.dx * CS * j, cz + s.dz * CS * j, 'road', h2); this._point(cx + s.dx * CS * j, cz + s.dz * CS * j); }
      this.blocks += 2 * m + 1;
      this.sinceCp += 2 * m + 1;
      this.x = cx + s.dx * CS * (m + 1);
      this.z = cz + s.dz * CS * (m + 1);
      this.h = h2;
      return;
    }
    const back = 4 * k - 4;
    if (left) this._addPart(this.S.turn[k], TrackLayout.right(this.h), x + (f.dx + s.dx) * back, this.y, z + (f.dz + s.dz) * back, 'turn');
    else this._addPart(this.S.turn[k], this.h, x, this.y, z, 'turn');
    // centre line: arc around the inside corner
    const ex = x - f.dx * 2, ez = z - f.dz * 2, ox = ex + s.dx * r, oz = ez + s.dz * r;
    const steps = Math.max(2, Math.ceil(r * Math.PI / 2 / 3));
    for (let i = 0; i <= steps; i++) {
      const a = Math.PI / 2 * i / steps, c = Math.cos(a), sn = Math.sin(a);
      this._point(ox - s.dx * r * c + f.dx * r * sn, oz - s.dz * r * c + f.dz * r * sn);
    }
    const len = r * Math.PI / 2 / CS;
    this.blocks += len; this.sinceCp += len;
    this.x = x + f.dx * (4 * k - 4) + s.dx * 4 * k;
    this.z = z + f.dz * (4 * k - 4) + s.dz * 4 * k;
    this.h = h2;
  }

  /**
   * One ramp, 16 units long, 4 units up or down, made of the game's two "long slope" halves.
   * Positions and rotations as measured in the game (see CARDINALS in state.js):
   *   up:   low half at +0 (y), high half at +8 (y + 2)       down: high half at +4 (y - 2), low half at +12 (y - 4)
   */
  _ramp(up) {
    const f = this.fwd, c = CARDINALS[this.h], { x, z, y } = this;
    const lanes = this.plane ? this._across() : [[0, 0]];
    for (const [ox, oz] of lanes) {
      if (up) {
        this._addPart(this.S.rampLow, c.asc145, x + ox, y, z + oz, 'ramp');
        this._addPart(this.S.rampHigh, c.asc146, x + ox + f.dx * 8, y + 2, z + oz + f.dz * 8, 'ramp');
      } else {
        this._addPart(this.S.rampHigh, c.dsc146, x + ox + f.dx * 4, y - 2, z + oz + f.dz * 4, 'ramp');
        this._addPart(this.S.rampLow, c.dsc145, x + ox + f.dx * 12, y - 4, z + oz + f.dz * 12, 'ramp');
      }
    }
    const y2 = y + (up ? 4 : -4);
    this._point(x - f.dx * 2, z - f.dz * 2, y);
    this._point(x + f.dx * 6, z + f.dz * 6, (y + y2) / 2);
    this._point(x + f.dx * 14, z + f.dz * 14, y2);
    this.y = y2;
    this._advance(16);
    this.blocks += 4; this.sinceCp += 4;
  }

  /** S-bend: 3 blocks forward, one block sideways. */
  _zig(left) {
    const f = this.fwd, s = CARDINALS[left ? TrackLayout.left(this.h) : TrackLayout.right(this.h)], { x, z } = this;
    if (this.plane) {
      const m = Math.max(1, Math.floor(this.w / 2));
      for (let i = 0; i < m; i++) { this._slab(x + f.dx * CS * i, z + f.dz * CS * i); this._point(x + f.dx * CS * i, z + f.dz * CS * i); }
      const ax = x + f.dx * CS * m, az = z + f.dz * CS * m, bx = ax + s.dx * CS, bz = az + s.dz * CS;
      this._square(ax, az); this._square(bx, bz);
      this._point(ax + s.dx * 2, az + s.dz * 2);
      for (let j = 1; j <= m; j++) { this._slab(bx + f.dx * CS * j, bz + f.dz * CS * j); this._point(bx + f.dx * CS * j, bz + f.dz * CS * j); }
      this.x = bx + f.dx * CS * (m + 1);
      this.z = bz + f.dz * CS * (m + 1);
      this.blocks += 2 * m + 1; this.sinceCp += 2 * m + 1;
      return;
    }
    this._addPart(left ? this.S.zigLeft : this.S.zigRight, this.h, x, this.y, z, 'turn');
    // centre line: 3 units straight, the sideways shift over the middle 6 units, 3 units straight
    this._point(x - f.dx * 2, z - f.dz * 2);
    for (let i = 0; i <= 6; i++) {
      const t = i / 6, along = 1 + 6 * t, side = 4 * t * t * (3 - 2 * t);
      this._point(x + f.dx * along + s.dx * side, z + f.dz * along + s.dz * side);
    }
    this._point(x + f.dx * 10 + s.dx * 4, z + f.dz * 10 + s.dz * 4);
    this.x = x + f.dx * 12 + s.dx * CS;
    this.z = z + f.dz * 12 + s.dz * CS;
    this.blocks += 3; this.sinceCp += 3;
  }

  // ── Undo (used by the random generator to back out of dead ends) ──
  mark() {
    return { parts: this.parts.length, path: this.path.length, coll: this.collisions.length,
             x: this.x, y: this.y, z: this.z, h: this.h, cpCount: this.cpCount, sinceCp: this.sinceCp,
             blocks: this.blocks, pieceIdx: this.pieceIdx };
  }
  undo(m) {
    while (this.parts.length > m.parts) {
      const index = this.parts.length - 1, part = this.parts.pop();
      for (let i = 0; i < part.tiles.length; i += 3) {
        const key = (part.tiles[i] + 32768) * 65536 + part.tiles[i + 2] + 32768, col = this.occ.get(key);
        if (!col) continue;   // column already emptied by an earlier tile of this part
        for (let j = col.length - 2; j >= 0; j -= 2) if (col[j + 1] === index) col.splice(j, 2);
        if (!col.length) this.occ.delete(key);
      }
      if (this.plane) { const key = `${part.x},${part.y},${part.z}`; if (this.cells.get(key) === index) this.cells.delete(key); }
      this.hit.delete(index);
    }
    this.path.length = m.path;
    this.collisions.length = m.coll;
    Object.assign(this, { x: m.x, y: m.y, z: m.z, h: m.h, cpCount: m.cpCount, sinceCp: m.sinceCp, blocks: m.blocks, pieceIdx: m.pieceIdx });
  }

  /** True when `piece` can be laid from here without running into anything (nothing is changed). */
  fits(piece) {
    const m = this.mark(), cp = this.cpEvery;
    this.cpEvery = 0;
    this.add(piece);
    const ok = this.collisions.length === m.coll;
    this.undo(m);
    this.cpEvery = cp;
    return ok;
  }

  /** Parts grouped the way the encoder wants them. */
  toLines() {
    const groups = new Map();
    for (const p of this.parts) {
      const key = p.id + ',' + p.rot;
      if (!groups.has(key)) groups.set(key, { id: p.id, rot: p.rot, points: [] });
      const pt = { x: p.x, y: p.y, z: p.z };
      if (p.cp !== undefined) pt.cpIndex = p.cp;
      groups.get(key).points.push(pt);
    }
    return [...groups.values()];
  }
}

/** Lay a complete track: start, the pieces, and (optionally) a finish gate. */
function layoutTrack(pieces, { style, width, cpEvery, finish = true } = {}) {
  const lay = new TrackLayout({ style, width, cpEvery });
  lay.start();
  pieces.forEach((p, i) => lay.add(p, i));
  lay.end = { x: lay.x, y: lay.y, z: lay.z, h: lay.h };
  if (finish) lay.finish();
  return lay;
}

// ── Random tracks ──────────────────────────────────
function seededRandom(seed) {   // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Invent a track of about `length` blocks that never runs into itself (it may cross over or under
 * itself where a hill gives enough clearance). `curves` and `hills` are 0 … 1.
 * `prefix` = pieces already on the track; the new pieces continue from their end.
 * Returns the new pieces only.
 */
function randomPieces({ length = 300, curves = 0.5, hills = 0.3, seed = 1, style = 'road', width = 1, prefix = [] } = {}) {
  const rnd = seededRandom(seed);
  const lay = new TrackLayout({ style, width });
  lay.start();
  prefix.forEach(p => lay.add(p));
  const baseY = lay.y, plane = style === 'plane';
  const pick = weights => {   // [[value, weight], …]
    let r = rnd() * weights.reduce((s, w) => s + w[1], 0);
    for (const [v, w] of weights) { if ((r -= w) < 0) return v; }
    return weights[0][0];
  };
  const turnSize = () => plane ? pick([[1, 1], [2, 3], [3, 2]]) : pick([[1, 1], [2, 4], [3, 4], [4, 2], [5, 1]]);
  const candidate = () => {
    const kind = pick([['S', 1.1 - curves * 0.7], ['T', 0.15 + curves * 0.75], ['H', hills * 0.5], ['Z', curves * 0.12]]);
    if (kind === 'S') return { t: 'S', n: 1 + Math.floor(rnd() * (2 + Math.round((1 - curves) * 8))) };
    if (kind === 'T') return { t: rnd() < 0.5 ? 'L' : 'R', n: turnSize() };
    if (kind === 'Z') return { t: rnd() < 0.5 ? 'ZL' : 'ZR', n: 1 };
    const level = (lay.y - baseY) / 4;
    const up = level <= 0 ? true : level >= 6 ? false : rnd() < 0.5;
    return { t: up ? 'U' : 'D', n: up ? pick([[1, 3], [2, 1]]) : Math.min(level, pick([[1, 3], [2, 1]])) };
  };

  const placed = [];   // { piece, mark }
  const startBlocks = lay.blocks;
  let budget = Math.max(2000, length * 30);
  while (lay.blocks - startBlocks < length && budget > 0) {
    let ok = false;
    for (let attempt = 0; attempt < 6 && !ok; attempt++, budget--) {
      const piece = candidate(), m = lay.mark();
      lay.add(piece);
      // must not hit anything, and must leave room to keep going straight for a while
      if (lay.collisions.length === m.coll && lay.fits({ t: 'S', n: 4 })) { placed.push({ piece, mark: m }); ok = true; }
      else lay.undo(m);
    }
    if (!ok) {   // boxed in: take back a few pieces and try another way
      const back = 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < back && placed.length; i++) lay.undo(placed.pop().mark);
    }
  }
  const pieces = placed.map(p => p.piece);
  // end on a short straight so the finish gate is approached head-on
  if (pieces.length && pieces[pieces.length - 1].t !== 'S') pieces.push({ t: 'S', n: 2 });
  return pieces;
}
