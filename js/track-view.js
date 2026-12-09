'use strict';
// ══════════════════════════════════════════════════
// TRACK EDITOR 3D VIEW (WebGL): the track and what is added to it, as the game's hitboxes
// ══════════════════════════════════════════════════
// Every part is drawn as its collision triangles (js/track-shapes.js, read from the game; loaded the
// first time the view opens), placed and turned as the game does. Two cameras: around the track (drag to
// turn, right-drag or Shift + drag to move, scroll to zoom) and the car's camera at the start (70° high
// view, as the game's chase camera at the spawn) - to see how a painting looks from there.
// World: the game's metres (1 unit = 5 m), Y up.

const trackView = (() => {
  let gl = null, canvas = null, prog = null, loc = {}, frame = 0, obj = null, ground = null, isGL2 = false, inst = null;
  const cam = { mode: 'orbit', az: 0.7, el: 0.5, dist: 400, target: [0, 0, 0], start: null };
  const api = { ok: false, cam, loading: null, triangles: 0 };

  const mul = (a, b) => {
    const r = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let i = 0; i < 4; i++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + i] * b[c * 4 + k]; r[c * 4 + i] = s; }
    return r;
  };
  const perspective = (fovy, aspect, near, far) => {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  };
  const lookAt = (e, t, u) => {
    let zx = e[0] - t[0], zy = e[1] - t[1], zz = e[2] - t[2];
    let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    let xx = u[1] * zz - u[2] * zy, xy = u[2] * zx - u[0] * zz, xz = u[0] * zy - u[1] * zx;
    l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return new Float32Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
      -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1]);
  };
  // fog as the game's: smoothstep over 0 .. 2000 units (10 km) of depth along the view, per pixel
  // (a_off: where a part stands - one per part when its shape is drawn for every part at once ("instancing"))
  const VS = `attribute vec3 a_pos; attribute vec3 a_off; attribute vec4 a_col; attribute vec3 a_nrm; uniform mat4 u_vp; varying vec3 v_col; varying float v_depth;
    void main() {
      float shade = 0.55 + 0.45 * max(dot(normalize(a_nrm), normalize(vec3(0.35, 1.0, 0.6))), 0.0);
      v_col = a_col.rgb * shade;
      gl_Position = u_vp * vec4(a_pos + a_off, 1.0);
      v_depth = gl_Position.w;
    }`;
  const FS = `precision highp float; varying vec3 v_col; varying float v_depth; uniform float u_fogOn;
    void main() {
      float t = clamp(v_depth / 10000.0, 0.0, 1.0);
      gl_FragColor = vec4(mix(v_col, vec3(0.608, 0.816, 1.0), t * t * (3.0 - 2.0 * t) * u_fogOn), 1.0);
    }`;

  function init(c) {
    canvas = c;
    gl = c.getContext('webgl2', { antialias: true }) || c.getContext('webgl', { antialias: true });
    if (!gl) return false;
    isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    for (const a of ['a_pos', 'a_off', 'a_col', 'a_nrm']) loc[a] = gl.getAttribLocation(prog, a);
    // instancing (WebGL 2, or the WebGL 1 extension nearly every browser has): each part shape in each turn
    // is uploaded once and drawn wherever it stands, so a big track costs 16 bytes a part, not its triangles
    const ext = isGL2 ? null : gl.getExtension('ANGLE_instanced_arrays');
    if (isGL2) inst = { divisor: (l, d) => gl.vertexAttribDivisor(l, d), draw: (n, k) => gl.drawArraysInstanced(gl.TRIANGLES, 0, n, k) };
    else if (ext) inst = { divisor: (l, d) => ext.vertexAttribDivisorANGLE(l, d), draw: (n, k) => ext.drawArraysInstancedANGLE(gl.TRIANGLES, 0, n, k) };
    for (const u of ['u_vp', 'u_fogOn']) loc[u] = gl.getUniformLocation(prog, u);
    gl.enable(gl.DEPTH_TEST);
    let drag = null;
    c.addEventListener('contextmenu', e => e.preventDefault());
    c.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey }; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', e => {
      if (!drag || cam.mode !== 'orbit') return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
      if (drag.pan) {
        const k = cam.dist / Math.max(1, canvas.clientHeight) * 1.1, ca = Math.cos(cam.az), sa = Math.sin(cam.az);
        cam.target[0] -= (dx * ca - dy * sa) * k; cam.target[2] -= (-dx * sa - dy * ca) * k;
      } else { cam.az -= dx * 0.008; cam.el = Math.max(0.05, Math.min(1.55, cam.el + dy * 0.008)); }
      draw();
    });
    const end = () => { drag = null; };
    c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end);
    c.addEventListener('wheel', e => { if (cam.mode !== 'orbit') return; e.preventDefault(); cam.dist = Math.max(10, cam.dist * Math.exp(e.deltaY * 0.0012)); draw(); }, { passive: false });
    api.ok = true;
    return true;
  }

  /** js/track-shapes.js, the first time (about 1 MB). */
  function loadShapes() {
    if (typeof TRACK_SHAPES !== 'undefined') return Promise.resolve();
    api.loading ??= new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'js/track-shapes.js';
      s.onload = () => res(); s.onerror = () => { api.loading = null; rej(new Error('Could not load the part shapes (js/track-shapes.js).')); };
      document.head.append(s);
    });
    return api.loading;
  }
  const meshCache = new Map();
  function partMesh(id) {
    let m = meshCache.get(id);
    if (m) return m;
    const s = TRACK_SHAPES[id];
    if (!s) return null;
    const dec = (b64, T) => { const b = atob(b64), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new T(u.buffer); };
    const v = dec(s.v, Int16Array), idx = dec(s.i, Uint16Array), pos = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) pos[i] = v[i] / TRACK_SHAPE_STEP;
    m = { pos, idx, kind: s.k };
    meshCache.set(id, m);
    return m;
  }
  const rotate = (q, x, y, z) => {
    // v + 2 w (q × v) + 2 q × (q × v)
    const tx = 2 * (q[1] * z - q[2] * y), ty = 2 * (q[2] * x - q[0] * z), tz = 2 * (q[0] * y - q[1] * x);
    return [x + q[3] * tx + q[1] * tz - q[2] * ty, y + q[3] * ty + q[2] * tx - q[0] * tz, z + q[3] * tz + q[0] * ty - q[1] * tx];
  };
  /** A part's mesh in one of its 24 turns: vertices turned once, a normal per triangle, its bounds. */
  const turnedCache = new Map();
  function turnedMesh(id, axis, rot) {
    const key = id * 32 + axis * 4 + rot;
    let o = turnedCache.get(key);
    if (o) return o;
    const m = partMesh(id);
    if (!m) return null;
    const q = PART_QUATS[axis][rot], v = new Float32Array(m.pos.length), n = new Float32Array(m.idx.length);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.length; i += 3) {
      const w = rotate(q, m.pos[i], m.pos[i + 1], m.pos[i + 2]);
      for (let e = 0; e < 3; e++) { v[i + e] = w[e]; if (w[e] < lo[e]) lo[e] = w[e]; if (w[e] > hi[e]) hi[e] = w[e]; }
    }
    for (let k = 0; k < m.idx.length; k += 3) {
      const a = m.idx[k] * 3, bb = m.idx[k + 1] * 3, c = m.idx[k + 2] * 3;
      const ux = v[bb] - v[a], uy = v[bb + 1] - v[a + 1], uz = v[bb + 2] - v[a + 2], vx = v[c] - v[a], vy = v[c + 1] - v[a + 1], vz = v[c + 2] - v[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      // (hitboxes face either way: light them as if facing up / the light)
      if (ny < 0 || (ny === 0 && nx + nz < 0)) { nx = -nx; ny = -ny; nz = -nz; }
      n[k] = nx; n[k + 1] = ny; n[k + 2] = nz;
    }
    o = { v, n, idx: m.idx, lo, hi };
    turnedCache.set(key, o);
    return o;
  }

  /**
   * The scene: parts [{ id, x, y, z, rot, axis, rgb }] (grid units), the ground's colour, and the start
   * ({ x, y, z, rot }) for the car's camera. Merged into one triangle list (plain loops: a big track has
   * millions of triangles).
   */
  /** A turned shape's triangles as GL buffers (one vertex per corner, the triangle's normal on each). */
  const meshBufs = new Map();
  function turnedBufs(key, o) {
    let m = meshBufs.get(key);
    if (m) return m;
    const nt = o.idx.length / 3, pos = new Float32Array(nt * 9), nrm = new Float32Array(nt * 9);
    for (let k = 0; k < o.idx.length; k += 3) for (let c = 0; c < 3; c++) {
      const j = o.idx[k + c] * 3, P = k * 3 + c * 3;
      pos[P] = o.v[j]; pos[P + 1] = o.v[j + 1]; pos[P + 2] = o.v[j + 2];
      nrm[P] = o.n[k]; nrm[P + 1] = o.n[k + 1]; nrm[P + 2] = o.n[k + 2];
    }
    const buf = data => { const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); return bf; };
    m = { pos: buf(pos), nrm: buf(nrm), count: nt * 3 };
    meshBufs.set(key, m);
    return m;
  }
  function setScene(parts, opts = {}) {
    if (!gl) return;
    if (!inst) return setSceneMerged(parts, opts);
    // parts grouped by shape and turn: where each stands and its colour
    const groups = new Map();
    for (const p of parts) {
      const key = p.id * 32 + (p.axis || 0) * 4 + (p.rot || 0);
      let g = groups.get(key);
      if (!g) {
        const o = turnedMesh(p.id, p.axis || 0, p.rot || 0);
        if (!o) continue;
        groups.set(key, g = { key, o, n: 0, i: 0 });
      }
      g.n++;
    }
    for (const g of groups.values()) { g.off = new Float32Array(g.n * 3); g.col = new Uint8Array(g.n * 4); }
    let tris = 0, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of parts) {
      const g = groups.get(p.id * 32 + (p.axis || 0) * 4 + (p.rot || 0));
      if (!g) continue;
      const i = g.i++, off = [p.x * 5, p.y * 5, p.z * 5];
      g.off[i * 3] = off[0]; g.off[i * 3 + 1] = off[1]; g.off[i * 3 + 2] = off[2];
      g.col[i * 4] = p.rgb[0]; g.col[i * 4 + 1] = p.rgb[1]; g.col[i * 4 + 2] = p.rgb[2]; g.col[i * 4 + 3] = 255;
      for (let e = 0; e < 3; e++) { if (g.o.lo[e] + off[e] < lo[e]) lo[e] = g.o.lo[e] + off[e]; if (g.o.hi[e] + off[e] > hi[e]) hi[e] = g.o.hi[e] + off[e]; }
    }
    free(obj);
    obj = { groups: [], bufs: [] };
    const buf = data => { const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); obj.bufs.push(bf); return bf; };
    for (const g of groups.values()) {
      obj.groups.push({ mesh: turnedBufs(g.key, g.o), off: buf(g.off), col: buf(g.col), n: g.n });
      tris += g.n * g.o.idx.length / 3;
    }
    api.triangles = tris;
    setGround(lo, hi, opts);
  }
  /** Without instancing: every triangle in one list (fine for small tracks). */
  function setSceneMerged(parts, opts) {
    let tris = 0;
    for (const p of parts) { const m = partMesh(p.id); if (m) tris += m.idx.length / 3; }
    const pos = new Float32Array(tris * 9), col = new Uint8Array(tris * 12), nrm = new Float32Array(tris * 9);
    let t = 0, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of parts) {
      const o = turnedMesh(p.id, p.axis || 0, p.rot || 0);
      if (!o) continue;
      const ox = p.x * 5, oy = p.y * 5, oz = p.z * 5, [r, g, b] = p.rgb, { v, n, idx } = o;
      for (let k = 0; k < idx.length; k += 3, t++) {
        const nx = n[k], ny = n[k + 1], nz = n[k + 2];
        for (let s = 0; s < 3; s++) {
          const j = idx[k + s] * 3, P = t * 9 + s * 3, C = t * 12 + s * 4;
          pos[P] = v[j] + ox; pos[P + 1] = v[j + 1] + oy; pos[P + 2] = v[j + 2] + oz;
          nrm[P] = nx; nrm[P + 1] = ny; nrm[P + 2] = nz;
          col[C] = r; col[C + 1] = g; col[C + 2] = b; col[C + 3] = 255;
        }
      }
      const off = [ox, oy, oz];
      for (let e = 0; e < 3; e++) { if (o.lo[e] + off[e] < lo[e]) lo[e] = o.lo[e] + off[e]; if (o.hi[e] + off[e] > hi[e]) hi[e] = o.hi[e] + off[e]; }
    }
    free(obj);
    obj = { count: tris * 3, bufs: [] };
    const buf = data => { const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); obj.bufs.push(bf); return bf; };
    obj.pos = buf(pos); obj.col = buf(col); obj.nrm = buf(nrm);
    api.triangles = tris;
    setGround(lo, hi, opts);
  }
  function setGround(lo, hi, { groundRgb = [80, 130, 80], start = null, center = null } = {}) {
    // the ground: a big square under it all
    if (!isFinite(lo[0])) { lo = [-100, 0, -100]; hi = [100, 10, 100]; }
    const cx = (lo[0] + hi[0]) / 2, cz = (lo[2] + hi[2]) / 2, R = Math.max(hi[0] - lo[0], hi[2] - lo[2]) * 2 + 4000;
    free(ground);
    ground = { count: 6, bufs: [] };
    const gb = data => { const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); ground.bufs.push(bf); return bf; };
    ground.pos = gb(new Float32Array([cx - R, -0.02, cz - R, cx - R, -0.02, cz + R, cx + R, -0.02, cz + R, cx - R, -0.02, cz - R, cx + R, -0.02, cz + R, cx + R, -0.02, cz - R]));
    ground.col = gb(new Uint8Array(Array.from({ length: 6 }, () => [...groundRgb, 255]).flat()));
    ground.nrm = gb(new Float32Array(Array.from({ length: 6 }, () => [0, 1, 0]).flat()));
    if (api.resetCamera !== false) {
      const c = center ? [center[0] * 5, 0, center[1] * 5] : [cx, 0, cz];
      cam.target = c; cam.dist = Math.max(60, Math.hypot(hi[0] - lo[0], hi[2] - lo[2]) * 0.9);
      api.resetCamera = false;
    }
    cam.start = start;
    draw();
  }
  function free(o) { if (o) for (const b of o.bufs) gl.deleteBuffer(b); }

  function draw() { if (gl && !frame) frame = requestAnimationFrame(render); }
  function render() {
    frame = 0;
    if (!canvas.isConnected || canvas.offsetParent === null) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.608, 0.816, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    let vp, eye;
    if (cam.mode === 'start' && cam.start) {
      // the chase camera at the spawn (js/pixel.js SPAWN_CAMERA): 0.47 units up, 0.83 behind, 2° down, 70° high
      const s = cam.start, [fx, fz] = turnXZ(0, -1, s.rot);
      eye = [(s.x - fx * SPAWN_CAMERA.back) * 5, (s.y + SPAWN_CAMERA.up) * 5, (s.z - fz * SPAWN_CAMERA.back) * 5];
      const look = [eye[0] + fx * 100, eye[1] - SPAWN_CAMERA.pitchTan * 100, eye[2] + fz * 100];
      vp = mul(perspective(70 * Math.PI / 180, w / h, 1, 10000), lookAt(eye, look, [0, 1, 0]));
    } else {
      const t = cam.target, d = cam.dist;
      eye = [t[0] + d * Math.sin(cam.az) * Math.cos(cam.el), t[1] + d * Math.sin(cam.el), t[2] + d * Math.cos(cam.az) * Math.cos(cam.el)];
      vp = mul(perspective(50 * Math.PI / 180, w / h, Math.max(0.5, d / 500), d * 20 + 20000), lookAt(eye, t, [0, 1, 0]));
    }
    gl.useProgram(prog);
    gl.uniformMatrix4fv(loc.u_vp, false, vp);
    gl.uniform1f(loc.u_fogOn, cam.mode === 'start' ? 1 : 0);
    const attr = (l, b, n, type, norm) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, n, type, norm, 0, 0); };
    for (const o of [ground, obj]) {
      if (!o) continue;
      if (o.groups) {   // one draw per shape and turn, at every place it stands
        for (const g of o.groups) {
          attr(loc.a_pos, g.mesh.pos, 3, gl.FLOAT, false); attr(loc.a_nrm, g.mesh.nrm, 3, gl.FLOAT, false);
          attr(loc.a_off, g.off, 3, gl.FLOAT, false); inst.divisor(loc.a_off, 1);
          attr(loc.a_col, g.col, 4, gl.UNSIGNED_BYTE, true); inst.divisor(loc.a_col, 1);
          inst.draw(g.mesh.count, g.n);
        }
        inst.divisor(loc.a_off, 0); inst.divisor(loc.a_col, 0);
        continue;
      }
      gl.disableVertexAttribArray(loc.a_off); gl.vertexAttrib3f(loc.a_off, 0, 0, 0);
      attr(loc.a_pos, o.pos, 3, gl.FLOAT, false);
      attr(loc.a_col, o.col, 4, gl.UNSIGNED_BYTE, true);
      attr(loc.a_nrm, o.nrm, 3, gl.FLOAT, false);
      gl.drawArrays(gl.TRIANGLES, 0, o.count);
    }
  }

  return Object.assign(api, { init, loadShapes, setScene, draw, setMode(m) { cam.mode = m; draw(); } });
})();
