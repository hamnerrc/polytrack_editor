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
// Each rank is an independent set-cover problem ("rows" = pixels to paint, "columns" = placements).
//
// Solving one rank:
//   1. Placements: every patch at every position that fits, minus those another fitting patch paints
//      a superset of (such a placement can always be swapped for the larger one, so the minimum is
//      unchanged).
//   2. Components: pixels that no placement links are independent problems.
//   3. Small components are solved exactly (branch and bound) - their minimum is then proven.
//   4. Large components: greedy cover, then "ruin and recreate" local search - clear every part
//      touching a random window, re-cover the gap greedily with random tie-breaks, drop parts that
//      became redundant, keep the change if it did not cost parts.
//   5. Proof: a Lagrangian relaxation gives, for every component, a number of parts that NO plan can
//      go below (weak duality: for any multipliers u >= 0, Σu + Σ_placements min(0, 1 - Σ_{its pixels} u)
//      is at most the true minimum). Where the plan reaches that bound it is proven optimal, and the
//      search stops spending time there.
//
// Everything lives inside makeCoverLib() so the same code can run on the page, in a Web Worker (built
// from this source as a blob - see startCoverWorker) and in Node benchmarks.

function makeCoverLib(SHAPES) {
  const PREVIEW_RANK = { base: 1, checkpoint: 2, start: 3, finish: 4 };

  /** Shapes of one kind, with bounding size, cell count, global index and supersets (local indices). */
  function previewShapeSet(kind) {
    const local = new Map();
    SHAPES.forEach((s, i) => { if (s.kind === kind) local.set(i, local.size); });
    return [...local.keys()].map(gi => {
      const s = SHAPES[gi];
      let W = 0, H = 0;
      for (let k = 0; k < s.c.length; k += 2) { W = Math.max(W, s.c[k] + 1); H = Math.max(H, s.c[k + 1] + 1); }
      const sup = [];
      for (let k = 0; k < (s.d || []).length; k += 3) if (local.has(s.d[k])) sup.push(local.get(s.d[k]), s.d[k + 1], s.d[k + 2]);
      return { ...s, gi, W, H, n: s.c.length / 2, sup };
    });
  }

  /** Small seeded random generator (xorshift32). */
  function coverRng(seed) {
    const st = new Uint32Array([seed || 1]);   // typed-array state: no number boxing in hot loops
    return () => {
      let x = st[0];
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
      st[0] = x;
      return st[0] / 4294967296;
    };
  }

  const popcnt = v => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return (((v + (v >>> 4)) & 0xF0F0F0F) * 0x1010101) >>> 24; };
  const EXACT_MAX_ROWS = 96, EXACT_NODES = 60000;

  /**
   * One rank's set-cover problem. Returns
   *   { size(), lowerBound(), proven(), improve(ms), parts() → [{ shape, px, pz }] }.
   */
  function rankCover(w, h, rank, r, shapes, rand) {
    const area = w * h;
    const rowOf = new Int32Array(area).fill(-1), targets = [];
    for (let i = 0; i < area; i++) if (rank[i] === r) { rowOf[i] = targets.length; targets.push(i); }
    const none = { timing: {}, size: () => 0, lowerBound: () => 0, proven: () => true, improve: () => 0, parts: () => [], components: () => 0 };
    if (!targets.length) return none;
    const S = shapes.length, T = {}, lap = (k, t) => { T[k] = (T[k] || 0) + performance.now() - t; return performance.now(); };
    let tt = performance.now();
    const offs = shapes.map(s => { const o = new Int32Array(s.n); for (let k = 0; k < s.n; k++) o[k] = s.c[2 * k + 1] * w + s.c[2 * k]; return o; });
    const cxs = shapes.map(s => s.c.filter((_, k) => k % 2 === 0)), czs = shapes.map(s => s.c.filter((_, k) => k % 2 === 1));
    const maxN = Math.max(...shapes.map(s => s.n)), maxW = Math.max(...shapes.map(s => s.W)), maxH = Math.max(...shapes.map(s => s.H));

    // ── 1. Useful placements: per shape, a bitset of top-left pixels (one row of RW words per z) ──
    // Built 32 positions at a time: a shape fits where, for each of its cells (cx, cz), the pixel
    // (px + cx, pz + cz) may be painted - i.e. the AND of the "allowed" rows shifted left by cx.
    const RW = (w + 31) >>> 5;
    const allowed = new Uint32Array(h * RW);
    for (let i = 0; i < area; i++) if (rank[i] >= r) { const x = i % w, z = (i / w) | 0; allowed[z * RW + (x >>> 5)] |= 1 << (x & 31); }
    /** OR / AND / AND-NOT into dst[0..RW) the source row shifted so that bit x of src lands on bit x - d. */
    const shifted = (src, so, d, j) => {
      // word j of (src row >> d), sign of d handled; bits outside the row read as 0
      const q = d >> 5, sft = d & 31, k = j + q;   // d >= 0 here
      const lo = k >= 0 && k < RW ? src[so + k] >>> 0 : 0;
      if (!sft) return lo;
      const hi = k + 1 >= 0 && k + 1 < RW ? src[so + k + 1] : 0;
      return ((lo >>> sft) | (hi << (32 - sft))) >>> 0;
    };
    const shiftedSigned = (src, so, d, j) => {
      if (d >= 0) return shifted(src, so, d, j);
      // shift the other way: bit x of src lands on bit x + |d|
      const e = -d, q = e >> 5, sft = e & 31, k = j - q;
      const lo = k >= 0 && k < RW ? src[so + k] >>> 0 : 0;
      if (!sft) return lo;
      const hi = k - 1 >= 0 && k - 1 < RW ? src[so + k - 1] : 0;
      return ((lo << sft) | (hi >>> (32 - sft))) >>> 0;
    };
    const fits = shapes.map((sh, si) => {
      const f = new Uint32Array(h * RW), cx = cxs[si], cz = czs[si];
      for (let pz = 0; pz + sh.H <= h; pz++) for (let j = 0; j < RW; j++) {
        let v = 0xFFFFFFFF;
        for (let k = 0; k < cx.length && v; k++) v &= shifted(allowed, (pz + cz[k]) * RW, cx[k], j);
        f[pz * RW + j] = v;
      }
      return f;
    });
    // drop placements that a fitting superset placement could replace: B at (px - dx, pz - dz) ⊇ A at (px, pz)
    const useful = shapes.map((sh, si) => {
      const sup = sh.sup;
      if (!sup.length) return fits[si];
      const u = fits[si].slice();
      for (let k = 0; k < sup.length; k += 3) {
        const fb = fits[sup[k]], dx = sup[k + 1], dz = sup[k + 2];
        for (let pz = Math.max(0, dz); pz < h && pz - dz < h; pz++) {
          const so = (pz - dz) * RW;
          for (let j = 0; j < RW; j++) { const m = u[pz * RW + j]; if (m) u[pz * RW + j] = (m & ~shiftedSigned(fb, so, -dx, j)) >>> 0; }
        }
      }
      return u;
    });
    // a placement must paint at least one pixel of this colour
    const tgtRows = new Uint32Array(h * RW);
    for (const i of targets) { const x = i % w, z = (i / w) | 0; tgtRows[z * RW + (x >>> 5)] |= 1 << (x & 31); }
    useful.forEach((u, si) => {
      const cx = cxs[si], cz = czs[si], H = shapes[si].H;
      for (let pz = 0; pz + H <= h; pz++) for (let j = 0; j < RW; j++) {
        const m = u[pz * RW + j];
        if (!m) continue;
        let any = 0;
        for (let k = 0; k < cx.length && (any & m) !== m; k++) any |= shifted(tgtRows, (pz + cz[k]) * RW, cx[k], j);
        u[pz * RW + j] = (m & any) >>> 0;
      }
    });
    fits.length = 0;   // no longer needed
    const bit = (bs, base) => { const x = base % w, z = (base / w) | 0; return (bs[z * RW + (x >>> 5)] >>> (x & 31)) & 1; };
    /** Calls fn(si, base) for every useful placement, in shape order. */
    const forShape = (si, fn) => {
      const u = useful[si];
      for (let wi = 0; wi < u.length; wi++) {
        let m = u[wi];
        if (!m) continue;
        const rowBase = ((wi / RW) | 0) * w + ((wi % RW) << 5);
        while (m) { const b = 31 - Math.clz32(m); m ^= 1 << b; fn(si, rowBase + b); }
      }
    };
    tt = lap('placements', tt);

    // ── 2. Components: union-find over pixels linked by a useful placement ──
    // (also: maxCov[row] = most rows one placement over it covers - gives a first lower bound)
    const R = targets.length;
    const parent = new Int32Array(R).map((_, i) => i), maxCov = new Uint8Array(R);
    const find = a => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    for (let si = 0; si < S; si++) {
      const o = offs[si], nk = o.length;
      forShape(si, (si, base) => {
        let first = -1, nt = 0;
        for (let k = 0; k < nk; k++) {
          const row = rowOf[base + o[k]];
          if (row < 0) continue;
          nt++;
          if (first < 0) first = row;
          else if (parent[row] !== parent[first] || parent[row] !== row) { const a = find(first), c = find(row); if (a !== c) parent[a] = c; }
        }
        for (let k = 0; k < nk; k++) { const row = rowOf[base + o[k]]; if (row >= 0 && maxCov[row] < nt) maxCov[row] = nt; }
      });
    }
    const compOfRow = new Int32Array(R);
    const compIndex = new Int32Array(R).fill(-1), comps = [];
    for (let row = 0; row < R; row++) {
      const root = find(row);
      let c = compIndex[root];
      if (c < 0) { c = compIndex[root] = comps.length; comps.push({ idx: c, rows: [], lb: 0, proven: false, size: 0 }); }
      compOfRow[row] = c;
      comps[c].rows.push(row);
    }
    // first bound: u_row = 1 / maxCov is a feasible dual solution (no placement's u adds up to more than 1)
    for (const comp of comps) {
      let v = 0;
      for (const row of comp.rows) v += 1 / maxCov[row];
      comp.lb = Math.max(1, Math.ceil(v - 1e-6));
    }
    tt = lap('components', tt);

    // ── Current plan ──
    const need = new Uint8Array(area);   // pixels still to cover in the current (re)covering step
    const cnt = new Uint16Array(area);   // how many chosen parts paint each pixel
    const byAnchor = new Map();          // top-left pixel → chosen placements anchored there
    let size = 0;
    const compOfPlacement = p => {
      const si = (p / area) | 0, base = p - si * area;
      for (const d of offs[si]) { const row = rowOf[base + d]; if (row >= 0) return compOfRow[row]; }
      return -1;
    };
    const add = p => {
      const si = (p / area) | 0, base = p - si * area;
      for (const d of offs[si]) cnt[base + d]++;
      let l = byAnchor.get(base); if (!l) byAnchor.set(base, l = []);
      l.push(p); size++;
      comps[compOfPlacement(p)].size++;
    };
    const remove = p => {
      const si = (p / area) | 0, base = p - si * area;
      for (const d of offs[si]) cnt[base + d]--;
      const l = byAnchor.get(base); l.splice(l.indexOf(p), 1); size--;
      comps[compOfPlacement(p)].size--;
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

    // ── Greedy (lazy, bucketed by gain) ──
    const buckets = Array.from({ length: maxN + 1 }, () => []);
    const consider = (si, base) => {
      if (!bit(useful[si], base)) return;
      const o = offs[si];
      let g = 0;
      for (let k = 0; k < o.length; k++) g += need[base + o[k]];
      if (g) buckets[g].push(si * area + base);
    };
    /** Gains only shrink, so a popped placement whose recomputed gain matches its bucket is a best choice. */
    const pick = (left, shuffle) => {
      const chosen = [];
      for (let g = maxN; g > 0; g--) {
        const b = buckets[g];
        if (left && !shuffle) b.reverse();   // reading order: fewer awkward leftovers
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
    let stamp = new Uint32Array(0), stampId = 0;
    /** Every useful placement that paints one of the pixels in `pix`, each once: fn(si, base). */
    const around = (pix, fn) => {
      let x0 = w, z0 = h, x1 = -1, z1 = -1;
      for (const i of pix) { const x = i % w, z = (i / w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; }
      const LW = x1 - x0 + maxW, LH = z1 - z0 + maxH;
      if (stamp.length < LW * LH) stamp = new Uint32Array(LW * LH * 2);
      for (let si = 0; si < S; si++) {
        const s = shapes[si], cx = cxs[si], cz = czs[si], u = useful[si], id = ++stampId;
        for (const i of pix) {
          const nx = i % w, nz = (i / w) | 0;
          for (let k = 0; k < cx.length; k++) {
            const ax = nx - cx[k], az = nz - cz[k];
            if (ax < 0 || az < 0 || ax + s.W > w || az + s.H > h) continue;
            const li = (az - z0 + maxH - 1) * LW + (ax - x0 + maxW - 1);
            if (stamp[li] === id) continue;
            stamp[li] = id;
            if ((u[az * RW + (ax >>> 5)] >>> (ax & 31)) & 1) fn(si, az * w + ax);
          }
        }
      }
    };
    /** Greedy cover of the pixels in `gap` (all marked in `need`): only placements touching one of them. */
    const greedyGap = gap => {
      around(gap, (si, base) => {
        const o = offs[si];
        let g = 0;
        for (let k = 0; k < o.length; k++) g += need[base + o[k]];
        if (g) buckets[g].push(si * area + base);
      });
      return pick(gap.length, true);
    };
    /** Remove placements (smallest first, random among equals) whose rank-r pixels all have another painter. */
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

    // ── 3. Exact branch and bound for a small component ──
    /** Fewest placements covering all rows of comp, or null if it is too big or the node limit was hit. */
    const solveExact = (comp, nodeLimit) => {
      const G = comp.rows.length;
      if (G > EXACT_MAX_ROWS) return null;
      const WD = (G + 31) >> 5;
      const pix = comp.rows.map(row => targets[row]);
      pix.forEach((i, k) => { need[i] = k + 1; });   // need doubles as pixel → local index here
      // distinct row sets; drop those inside another's
      const byMask = new Map();
      around(pix, (si, base) => {
        const m = new Uint32Array(WD);
        let pc = 0;
        for (const d of offs[si]) { const g = need[base + d] - 1; if (g >= 0 && rowOf[base + d] >= 0) { m[g >> 5] |= 1 << (g & 31); pc++; } }
        const key = m.join();
        if (!byMask.has(key)) byMask.set(key, { m, pc, p: si * area + base });
      });
      for (const i of pix) need[i] = 0;
      let cands = [...byMask.values()].sort((a, b) => b.pc - a.pc);
      if (cands.length <= 600) cands = cands.filter((a, ai) => !cands.some((b, bi) => bi < ai && b.pc > a.pc && a.m.every((v, k) => (v & b.m[k]) === v)));
      const byRow = Array.from({ length: G }, () => []);
      for (const c of cands) for (let g = 0; g < G; g++) if (c.m[g >> 5] & (1 << (g & 31))) byRow[g].push(c);
      const maxPc = cands.length ? cands[0].pc : 1;
      let best = null, bestN = Infinity, nodes = 0;
      const covered = new Uint32Array(WD), stack = [];
      const dfs = left => {
        if (++nodes > nodeLimit) return;
        if (!left) { best = stack.slice(); bestN = stack.length; return; }
        if (stack.length + Math.max(1, Math.ceil(left / maxPc)) >= bestN) return;
        let pickRow = -1, few = Infinity;
        for (let g = 0; g < G; g++) if (!(covered[g >> 5] & (1 << (g & 31))) && byRow[g].length < few) { few = byRow[g].length; pickRow = g; }
        for (const c of byRow[pickRow]) {
          const saved = covered.slice();
          let gain = 0;
          for (let k = 0; k < WD; k++) { const nw = c.m[k] & ~covered[k]; if (nw) { gain += popcnt(nw); covered[k] |= nw; } }
          stack.push(c.p);
          dfs(left - gain);
          stack.pop();
          covered.set(saved);
          if (nodes > nodeLimit) return;
        }
      };
      dfs(G);
      return nodes > nodeLimit ? null : best;
    };

    // ── 5. Lagrangian lower bound, all components at once ──
    // Multipliers u per pixel (row). One sweep goes over every useful placement of every open component
    // and adds up, per component, L(u) = Σ_rows u + Σ_placements min(0, 1 - Σ_its rows u) - a valid lower
    // bound for that component for ANY u >= 0. Then each component's u takes a subgradient step towards
    // a larger bound. Sweeps are done in shape-sized pieces so they can be spread over improve() calls.
    const lag = {
      u: new Float64Array(R), g: new Int32Array(R), val: new Float64Array(comps.length),
      best: new Float64Array(comps.length), lambda: new Float64Array(comps.length).fill(1), stall: new Uint8Array(comps.length),
      cursor: 0, sweeps: 0,
    };
    for (let row = 0; row < R; row++) lag.u[row] = 1 / maxCov[row];
    comps.forEach((c, i) => { lag.best[i] = c.lb - 1; });
    /** Run the bound sweep until done or out of time; true when a sweep finished. */
    const lagStep = until => {
      const { u, g, val } = lag;
      while (lag.cursor < S) {
        const si = lag.cursor++, o = offs[si], nk = o.length;
        forShape(si, (si, base) => {
          let rc = 1, c = -1;
          for (let k = 0; k < nk; k++) { const row = rowOf[base + o[k]]; if (row >= 0) { rc -= u[row]; if (c < 0) c = compOfRow[row]; } }
          if (rc < 0 && !comps[c].proven) {
            val[c] += rc;
            for (let k = 0; k < nk; k++) { const row = rowOf[base + o[k]]; if (row >= 0) g[row]++; }
          }
        });
        if (performance.now() > until) return false;
      }
      // finish the sweep: bounds, then a step for every open component
      lag.cursor = 0; lag.sweeps++;
      for (const comp of comps) {
        const c = comp.idx;
        if (comp.proven) continue;
        let v = val[c], norm = 0;
        for (const row of comp.rows) {
          v += u[row];
          let sg = 1 - g[row];          // subgradient: 1 - (chosen placements over the row)
          if (u[row] <= 0 && sg < 0) sg = 0;
          norm += sg * sg;
        }
        if (v > lag.best[c] + 1e-9) { lag.best[c] = v; lag.stall[c] = 0; } else if (++lag.stall[c] >= 10) { lag.lambda[c] /= 2; lag.stall[c] = 0; }
        comp.lb = Math.max(comp.lb, Math.ceil(lag.best[c] - 1e-6));
        if (comp.lb >= comp.size) { comp.proven = true; continue; }
        if (!norm || lag.lambda[c] < 1e-5) continue;
        const step = lag.lambda[c] * Math.max(0.5, comp.size - v) / norm;
        for (const row of comp.rows) {
          let sg = 1 - g[row];
          if (u[row] <= 0 && sg < 0) sg = 0;
          u[row] = Math.max(0, u[row] + step * sg);
        }
      }
      g.fill(0); val.fill(0);
      return true;
    };

    // ── Build the first plan ──
    // Exact for small components (within a time budget); one greedy over everything else.
    const exactUntil = performance.now() + 400 + R / 200;
    for (const comp of comps) {
      if (comp.rows.length > EXACT_MAX_ROWS || performance.now() > exactUntil) continue;
      let sol = null;
      if (comp.rows.length === 1) around([targets[comp.rows[0]]], (si, base) => { if (!sol || shapes[si].n > shapes[(sol[0] / area) | 0].n) sol = [si * area + base]; });
      else sol = solveExact(comp, 3000);
      if (sol) { comp.exact = true; comp.proven = true; for (const p of sol) add(p); comp.lb = sol.length; }
    }
    tt = lap('exact', tt);
    let restRows = 0;
    for (const comp of comps) if (!comp.exact) { restRows += comp.rows.length; for (const row of comp.rows) need[targets[row]] = 1; }
    if (restRows) {
      // candidates in (roughly) reading order: row by row, 32 columns at a time
      for (let pz = 0; pz < h; pz++) for (let j = 0; j < RW; j++) for (let si = 0; si < S; si++) {
        let m = useful[si][pz * RW + j];
        if (!m) continue;
        const o = offs[si], nk = o.length;
        while (m) {
          const b = 31 - Math.clz32(m & -m); m &= m - 1;   // lowest bit first
          const base = pz * w + (j << 5) + b;
          let gsum = 0;
          for (let k = 0; k < nk; k++) gsum += need[base + o[k]];
          if (gsum) buckets[gsum].push(si * area + base);
        }
      }
      const first = pick(restRows, false);
      first.forEach(add);
      pruneRedundant(first);
      tt = lap('greedy', tt);
    }
    for (const comp of comps) if (comp.lb >= comp.size) comp.proven = true;

    // ── 4. Improvement: ruin and recreate inside components that are not proven optimal ──
    let openRows = new Int32Array(0), misses = 0;
    const refreshOpen = () => {
      let n = 0;
      for (const c of comps) if (!c.proven) n += c.rows.length;
      openRows = new Int32Array(n); n = 0;
      for (const c of comps) if (!c.proven) for (const row of c.rows) openRows[n++] = row;
      misses = 0;
    };
    refreshOpen();
    let exactCursor = 0;
    const improve = ms => {
      const t0 = performance.now(), until = t0 + ms;
      let iter = 0;
      while (openRows.length && performance.now() < until) {
        // a quarter of the time goes to the proof (which can also end the search early)
        if ((iter & 3) === 3) {
          iter++;
          const tb = performance.now();
          lagStep(Math.min(until, tb + Math.max(2, ms / 4)));
          refreshOpen();
          continue;
        }
        // small components the first pass skipped: try them exactly with a larger node budget
        while (exactCursor < comps.length && (comps[exactCursor].proven || comps[exactCursor].rows.length > EXACT_MAX_ROWS)) exactCursor++;
        if (exactCursor < comps.length && performance.now() < until) {
          const comp = comps[exactCursor++], sol = solveExact(comp, 40000);
          if (sol && sol.length <= comp.size) {
            for (const p of touchingComp(comp)) remove(p);
            for (const p of sol) add(p);
            comp.lb = sol.length; comp.proven = true; comp.exact = true;
            misses = 1e9;
          }
          if (exactCursor % 16) continue;
        }
        iter++;
        const row = openRows[(rand() * openRows.length) | 0], comp = comps[compOfRow[row]];
        if (comp.proven) { if (++misses > 64) refreshOpen(); continue; }
        const t = targets[row], tx = t % w, tz = (t / w) | 0;
        const rx = 1 + ((rand() * 5) | 0), rz = 1 + ((rand() * 5) | 0);
        const removed = touching(tx - rx, tz - rz, tx + rx, tz + rz).filter(p => compOfPlacement(p) === comp.idx);
        removed.forEach(remove);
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
          for (const p of dropped) add(p);
          for (const p of added) remove(p);
          for (const p of removed) add(p);
        } else if (comp.lb >= comp.size) {
          comp.proven = true;   // fewer parts: the plan now meets this component's bound
        }
      }
      return iter;
    };
    /** Chosen placements belonging to comp. */
    const touchingComp = comp => {
      const out = new Set();
      for (const row of comp.rows) {
        const t = targets[row], x = t % w, z = (t / w) | 0;
        for (const p of touching(x, z, x, z)) if (compOfPlacement(p) === comp.idx) out.add(p);
      }
      return [...out];
    };
    const parts = () => {
      const out = [];
      for (const l of byAnchor.values()) for (const p of l) { const si = (p / area) | 0, base = p - si * area; out.push({ shape: shapes[si], px: base % w, pz: (base / w) | 0 }); }
      return out;
    };
    return {
      size: () => size,
      lowerBound: () => comps.reduce((n, c) => n + c.lb, 0),
      proven: () => comps.every(c => c.proven),
      components: () => comps.length,
      timing: T,
      improve,
      parts,
    };
  }

  /**
   * Planner for a map-preview picture.
   * rank: per pixel 0 = empty, 1 = base colour, 2 = checkpoint, 3 = start, 4 = finish (row-major, w × h).
   * Builds a plan straight away; improve(ms) looks for one with fewer parts (never worse) and tightens
   * the proof. size() = parts in the plan, lowerBound() = proven minimum, proven() = plan is optimal.
   * plan() → [{ shape, px, pz }] - see previewPartsToLines for turning them into placed parts.
   */
  function previewPlanner(w, h, rank, seed = 12345) {
    const rand = coverRng(seed);
    const covers = Object.entries(PREVIEW_RANK).map(([kind, r]) => rankCover(w, h, rank, r, previewShapeSet(kind), rand));
    const size = () => covers.reduce((n, c) => n + c.size(), 0);
    return {
      size,
      lowerBound: () => covers.reduce((n, c) => n + c.lowerBound(), 0),
      proven: () => covers.every(c => c.proven()),
      components: () => covers.reduce((n, c) => n + c.components(), 0),
      timing: () => { const t = {}; for (const c of covers) for (const k in c.timing) t[k] = Math.round((t[k] || 0) + c.timing[k]); return t; },
      improve(ms) {
        const open = covers.filter(c => !c.proven());
        const total = open.reduce((n, c) => n + c.size(), 0) || 1;
        for (const c of open) c.improve(ms * c.size() / total);
        return size();
      },
      plan: () => covers.flatMap(c => c.parts()),
    };
  }

  /** One-shot: plan with a time budget for improvements. */
  function coverPreview(w, h, rank, budgetMs = 1000) {
    const planner = previewPlanner(w, h, rank);
    if (budgetMs > 0) planner.improve(budgetMs);
    return planner.plan();
  }

  return { PREVIEW_RANK, previewShapeSet, previewPlanner, coverPreview };
}

/**
 * Turn planned patches into track lines. Parts are stacked in height layers so no two of them share a
 * tile (patches that share no pixel cannot share a tile; overlapping ones go on different layers) -
 * the preview ignores height, so the picture is unaffected.
 * ox / oz: picture origin in units (multiple of 4 keeps the pixel grid aligned), oy: lowest height.
 */
function previewPartsToLines(plan, ox, oy, oz) {
  let H = 1;
  for (const p of plan) H = Math.max(H, p.shape.h);
  const layers = [];   // per layer: Set of occupied pixel keys
  const groups = new Map();
  for (const { shape: s, px, pz } of plan) {
    const keys = [];
    for (let k = 0; k < s.c.length; k += 2) keys.push((px + s.c[k]) * 65536 + pz + s.c[k + 1]);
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

// ── Running the planner in a Web Worker ─────────────
/** Body of the worker (stringified into a blob together with makeCoverLib and the shape table). */
function coverWorkerMain() {
  const lib = makeCoverLib(PREVIEW_SHAPES);
  let job = null;
  const report = (final) => {
    const plan = job.planner.plan(), flat = new Int32Array(plan.length * 3);
    plan.forEach((p, i) => { flat[3 * i] = p.shape.gi; flat[3 * i + 1] = p.px; flat[3 * i + 2] = p.pz; });
    postMessage({ id: job.id, size: job.planner.size(), lb: job.planner.lowerBound(), proven: job.planner.proven(),
      comps: job.planner.components(), final, plan: flat }, [flat.buffer]);
  };
  let running = false;
  const kick = () => { if (!running) { running = true; setTimeout(run, 0); } };
  const run = () => {
    const end = job.until, t0 = performance.now();
    while (performance.now() - t0 < 200 && performance.now() < end && !job.planner.proven()) job.planner.improve(50);
    const done = performance.now() >= end || job.planner.proven();
    const s = job.planner.size(), lb = job.planner.lowerBound();
    if (done || s !== job.lastSize || lb !== job.lastLb) { job.lastSize = s; job.lastLb = lb; report(done); }
    if (done) running = false; else setTimeout(run, 0);
  };
  onmessage = e => {
    const m = e.data;
    if (m.type === 'plan') {
      job = { id: m.id, planner: lib.previewPlanner(m.w, m.h, m.rank), until: performance.now() + m.ms };
      job.lastSize = job.planner.size(); job.lastLb = job.planner.lowerBound();
      const done = m.ms <= 0 || job.planner.proven();
      report(done);
      if (!done) kick();
    } else if (m.type === 'more' && job && job.id === m.id) {
      job.until = performance.now() + m.ms;
      if (job.planner.proven() || m.ms <= 0) report(true); else kick();
    }
  };
}

/**
 * Start a planner worker. Built from this file's own functions, so it also works from file:// pages
 * (where loading a worker script by URL is blocked). Returns null if workers are unavailable.
 */
function startCoverWorker() {
  try {
    const src = `'use strict';\nconst PREVIEW_SHAPES = ${JSON.stringify(PREVIEW_SHAPES)};\n${makeCoverLib}\n(${coverWorkerMain})();\n`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(url);
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return worker;
  } catch (e) {
    return null;
  }
}

// Page-side API (and a main-thread fallback when workers are unavailable)
const COVER_LIB = typeof PREVIEW_SHAPES !== 'undefined' ? makeCoverLib(PREVIEW_SHAPES) : null;
