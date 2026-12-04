'use strict';
// ══════════════════════════════════════════════════
// MAP-PREVIEW PIXEL ART WITH AS FEW PARTS AS POSSIBLE
// ══════════════════════════════════════════════════
//
// The game draws a track's map preview by painting the pixel under every footprint tile of every part
// (4 × 4 tiles per pixel, height ignored). One large part - or one tipped onto its side - therefore
// paints a whole patch of pixels: a TurnLong3 tipped onto its side paints a solid 2 × 6 rectangle.
// PREVIEW_SHAPES (js/preview-shapes.js, generated from and verified against the game) lists every patch
// a single part can paint.
//
// Colours stack: every part paints its pixels in the base colour, then checkpoint parts paint theirs
// yellow, then start parts blue, then finish parts red. So with ranks base 1 < checkpoint 2 < start 3
// < finish 4, a pixel shows the highest rank of the parts over it, and the picture is reproduced
// exactly when, for every rank r, the rank-r parts
//   - only touch pixels whose wanted rank is >= r (a higher colour painted later hides them), and
//   - together touch every pixel whose wanted rank is exactly r.
// Each rank is an independent set-cover problem: solved greedily, then improved by local search.

const PREVIEW_RANK = { base: 1, checkpoint: 2, start: 3, finish: 4 };

/** Shapes of one kind, with their bounding size, cell count and supersets (`sup`, indices into this list). */
function previewShapeSet(kind, shapes = PREVIEW_SHAPES) {
  const local = new Map();
  shapes.forEach((s, i) => { if (s.kind === kind) local.set(i, local.size); });
  return [...local.keys()].map(i => {
    const s = shapes[i];
    let W = 0, H = 0;
    for (let k = 0; k < s.c.length; k += 2) { W = Math.max(W, s.c[k] + 1); H = Math.max(H, s.c[k + 1] + 1); }
    const sup = [];
    for (let k = 0; k < (s.d || []).length; k += 3) if (local.has(s.d[k])) sup.push(local.get(s.d[k]), s.d[k + 1], s.d[k + 2]);
    return { ...s, W, H, n: s.c.length / 2, sup };
  });
}

/** Small seeded random generator (xorshift32) for the local search's random choices. */
function coverRng(seed) {
  const st = new Uint32Array([seed || 1]);   // typed-array state: no number boxing in the hot loop
  return () => {
    let x = st[0];
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    st[0] = x;
    return st[0] / 4294967296;
  };
}

/**
 * Cover all pixels of rank r using shapes of that rank that stay inside pixels of rank >= r.
 * Starts from a greedy cover (largest new coverage first); improve(ms) then runs "ruin and recreate":
 * clear every part touching a random window, re-cover the gap greedily with random tie-breaks, drop
 * parts that became redundant, and keep the change if it did not cost parts.
 * Returns { size(), improve(ms), parts() → [{ shape, px, pz }] } (px / pz = the shape's top-left pixel).
 */
function rankCover(w, h, rank, r, shapes, rand) {
  const area = w * h, targets = [];
  for (let i = 0; i < area; i++) if (rank[i] === r) targets.push(i);
  if (!targets.length) return { size: () => 0, improve: () => 0, parts: () => [] };
  // Cell offsets in the flat pixel array, per shape. A placement is packed as shapeIndex * area + topLeft.
  const offs = shapes.map(s => { const o = new Int32Array(s.n); for (let k = 0; k < s.n; k++) o[k] = s.c[2 * k + 1] * w + s.c[2 * k]; return o; });
  const maxN = Math.max(...shapes.map(s => s.n)), maxW = Math.max(...shapes.map(s => s.W)), maxH = Math.max(...shapes.map(s => s.H));
  const need = new Uint8Array(area);   // pixels still to cover in the current (re)covering step
  const cnt = new Uint16Array(area);   // how many chosen parts paint each pixel
  const byAnchor = new Map();          // top-left pixel → chosen placements anchored there
  let size = 0;
  const add = p => {
    const si = (p / area) | 0, base = p - si * area;
    for (const d of offs[si]) cnt[base + d]++;
    let l = byAnchor.get(base); if (!l) byAnchor.set(base, l = []);
    l.push(p); size++;
  };
  const remove = p => {
    const si = (p / area) | 0, base = p - si * area;
    for (const d of offs[si]) cnt[base + d]--;
    const l = byAnchor.get(base); l.splice(l.indexOf(p), 1); size--;
  };
  /** Chosen placements whose bounding box overlaps [x0, x1] × [z0, z1]. */
  const touching = (x0, z0, x1, z1) => {
    const out = [];
    for (let az = Math.max(0, z0 - maxH + 1); az <= z1; az++) for (let ax = Math.max(0, x0 - maxW + 1); ax <= x1; ax++) {
      const l = byAnchor.get(az * w + ax); if (!l) continue;
      for (const p of l) { const s = shapes[(p / area) | 0]; if (ax + s.W > x0 && az + s.H > z0) out.push(p); }
    }
    return out;
  };
  // Which placements are worth considering: the shape fits (only pixels of rank >= r) and no larger
  // shape that paints a superset of its pixels fits there too (that one would always do at least as well).
  const fits = shapes.map((s, si) => {
    const f = new Uint8Array(area), o = offs[si];
    for (let pz = 0; pz + s.H <= h; pz++) for (let px = 0; px + s.W <= w; px++) {
      const base = pz * w + px;
      let ok = 1;
      for (let k = 0; k < o.length; k++) if (rank[base + o[k]] < r) { ok = 0; break; }
      f[base] = ok;
    }
    return f;
  });
  const useful = shapes.map((s, si) => {
    const u = fits[si].slice(), sup = s.sup;
    for (let base = 0; base < area; base++) {
      if (!u[base]) continue;
      const px = base % w, pz = (base / w) | 0;
      for (let k = 0; k < sup.length; k += 3) {
        const B = shapes[sup[k]], bx = px - sup[k + 1], bz = pz - sup[k + 2];
        if (bx >= 0 && bz >= 0 && bx + B.W <= w && bz + B.H <= h && fits[sup[k]][bz * w + bx]) { u[base] = 0; break; }
      }
    }
    return u;
  });
  const cxs = shapes.map(s => s.c.filter((_, k) => k % 2 === 0)), czs = shapes.map(s => s.c.filter((_, k) => k % 2 === 1));
  const buckets = Array.from({ length: maxN + 1 }, () => []);
  /** Bucket a useful placement by its gain (number of `need` pixels it paints). */
  const consider = (si, base) => {
    if (!useful[si][base]) return;
    const o = offs[si];
    let g = 0;
    for (let k = 0; k < o.length; k++) g += need[base + o[k]];
    if (g) buckets[g].push(si * area + base);
  };
  /**
   * Lazy greedy over the bucketed placements: gains only shrink, so a popped placement whose
   * recomputed gain still matches its bucket is a best choice. shuffle = random tie-breaks, otherwise
   * nearest the top-left first (filling in reading order leaves fewer awkward leftovers).
   */
  const pick = (left, shuffle) => {
    const chosen = [];
    for (let g = maxN; g > 0; g--) {
      const b = buckets[g];
      if (left && !shuffle) b.reverse();
      while (b.length && left) {
        if (shuffle) { const j = (rand() * b.length) | 0, t = b[j]; b[j] = b[b.length - 1]; b[b.length - 1] = t; }
        const p = b.pop(), si = (p / area) | 0, base = p - si * area, o = offs[si];
        let cur = 0;
        for (let k = 0; k < o.length; k++) cur += need[base + o[k]];
        if (cur === g) {
          for (let k = 0; k < o.length; k++) need[base + o[k]] = 0;
          left -= g;
          chosen.push(p);
        } else if (cur) buckets[cur].push(p);
      }
      b.length = 0;
    }
    return chosen;
  };
  /** Greedy cover of every target pixel: all placements everywhere. */
  const greedyAll = () => {
    for (let si = 0; si < shapes.length; si++)
      for (let pz = 0; pz + shapes[si].H <= h; pz++) for (let px = 0; px + shapes[si].W <= w; px++) consider(si, pz * w + px);
    return pick(targets.length, false);
  };
  /** Greedy cover of the pixels in gap (all marked in `need`): only placements that touch one of them. */
  let stamp = new Uint32Array(0), stampId = 0;
  const greedyGap = gap => {
    let x0 = w, z0 = h, x1 = -1, z1 = -1;
    for (const i of gap) { const x = i % w, z = (i / w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; }
    const LW = x1 - x0 + maxW, LH = z1 - z0 + maxH;
    if (stamp.length < LW * LH) stamp = new Uint32Array(LW * LH * 2);
    for (let si = 0; si < shapes.length; si++) {
      const s = shapes[si], cx = cxs[si], cz = czs[si], id = ++stampId;
      for (const i of gap) {
        const nx = i % w, nz = (i / w) | 0;
        for (let k = 0; k < cx.length; k++) {
          const ax = nx - cx[k], az = nz - cz[k];
          if (ax < 0 || az < 0 || ax + s.W > w || az + s.H > h) continue;
          const li = (az - z0 + maxH - 1) * LW + (ax - x0 + maxW - 1);
          if (stamp[li] === id) continue;
          stamp[li] = id;
          consider(si, az * w + ax);
        }
      }
    }
    return pick(gap.length, true);
  };
  /** Remove placements (smallest first, random among equals) whose rank-r pixels are all covered twice. */
  const pruneRedundant = list => {
    const dropped = [];
    list = list.map(p => [shapes[(p / area) | 0].n + rand(), p]).sort((a, b) => a[0] - b[0]).map(a => a[1]);
    for (const p of list) {
      const si = (p / area) | 0, base = p - si * area;
      let redundant = true;
      for (const d of offs[si]) { const i = base + d; if (rank[i] === r && cnt[i] < 2) { redundant = false; break; } }
      if (redundant) { remove(p); dropped.push(p); }
    }
    return dropped;
  };

  // 1. Greedy over the whole picture
  for (const i of targets) need[i] = 1;
  const first = greedyAll();
  first.forEach(add);
  pruneRedundant(first);

  // 2. Ruin and recreate
  const improve = ms => {
    const t0 = performance.now();
    let iter = 0;
    for (; performance.now() - t0 < ms; iter++) {
      const t = targets[(rand() * targets.length) | 0], tx = t % w, tz = (t / w) | 0;
      const rx = 1 + ((rand() * 5) | 0), rz = 1 + ((rand() * 5) | 0);
      const removed = touching(tx - rx, tz - rz, tx + rx, tz + rz);
      removed.forEach(remove);
      // the gap: target pixels nobody paints any more
      const gap = [];
      let x0 = w, z0 = h, x1 = -1, z1 = -1;
      for (const p of removed) {
        const si = (p / area) | 0, base = p - si * area;
        for (const d of offs[si]) {
          const i = base + d;
          if (rank[i] === r && !cnt[i] && !need[i]) {
            need[i] = 1; gap.push(i);
            const x = i % w, z = (i / w) | 0;
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z;
          }
        }
      }
      const added = gap.length ? greedyGap(gap) : [];
      added.forEach(add);
      const dropped = gap.length ? pruneRedundant(touching(x0 - 1, z0 - 1, x1 + 1, z1 + 1)) : [];
      if (added.length - dropped.length > removed.length) {
        // worse: undo
        for (const p of dropped) add(p);
        for (const p of added) remove(p);
        for (const p of removed) add(p);
      }
    }
    return iter;
  };
  const parts = () => {
    const out = [];
    for (const l of byAnchor.values()) for (const p of l) { const si = (p / area) | 0, base = p - si * area; out.push({ shape: shapes[si], px: base % w, pz: (base / w) | 0 }); }
    return out;
  };
  return { size: () => size, improve, parts };
}

/**
 * Planner for a map-preview picture.
 * rank: per pixel 0 = empty, 1 = base colour, 2 = checkpoint, 3 = start, 4 = finish (row-major, w × h).
 * Builds a greedy plan straight away; improve(ms) spends more time looking for a plan with fewer
 * parts (it never gets worse), shared between the colours by how many parts each one needs.
 * plan() → [{ shape, px, pz }] - see previewPartsToLines for turning them into placed parts.
 */
function previewPlanner(w, h, rank, shapes = PREVIEW_SHAPES) {
  const rand = coverRng(12345);
  const covers = Object.entries(PREVIEW_RANK).map(([kind, r]) => rankCover(w, h, rank, r, previewShapeSet(kind, shapes), rand));
  const size = () => covers.reduce((n, c) => n + c.size(), 0);
  return {
    size,
    improve(ms) {
      const total = size();
      for (const c of covers) if (c.size()) c.improve(ms * c.size() / total);
      return size();
    },
    plan: () => covers.flatMap(c => c.parts()),
  };
}

/** One-shot: plan with a time budget for improvements. */
function coverPreview(w, h, rank, budgetMs = 1000, shapes = PREVIEW_SHAPES) {
  const planner = previewPlanner(w, h, rank, shapes);
  if (budgetMs > 0) planner.improve(budgetMs);
  return planner.plan();
}

/**
 * Turn planned patches into track lines. Parts are stacked in height layers so no two of them share a
 * tile (patches that share no pixel cannot share a tile; overlapping ones go on different layers) -
 * the preview ignores height, so the picture is unaffected.
 * ox / oz: picture origin in units (multiple of 4 keeps the pixel grid aligned), oy: lowest height.
 */
function previewPartsToLines(plan, ox, oy, oz) {
  const H = Math.max(1, ...plan.map(p => p.shape.h));
  const layers = [];   // per layer: Set of occupied pixel keys
  const groups = new Map();
  for (const { shape: s, px, pz } of plan) {
    const keys = [];
    for (let k = 0; k < s.c.length; k += 2) keys.push((px + s.c[k]) + ',' + (pz + s.c[k + 1]));
    let L = 0;
    while (layers[L] && keys.some(k => layers[L].has(k))) L++;
    (layers[L] ||= new Set());
    for (const k of keys) layers[L].add(k);
    const gk = s.id + ',' + s.a + ',' + s.r;
    if (!groups.has(gk)) groups.set(gk, { id: s.id, rot: s.r, axis: s.a, points: [] });
    groups.get(gk).points.push({ x: ox + 4 * px + s.bx, y: oy + L * H + s.y0, z: oz + 4 * pz + s.bz });
  }
  return [...groups.values()];
}
