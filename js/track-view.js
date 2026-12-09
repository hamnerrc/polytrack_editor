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
  let gl = null, canvas = null, prog = null, loc = {}, frame = 0, obj = null, ground = null, isGL2 = false;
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
  const VS = `attribute vec3 a_pos; attribute vec4 a_col; attribute vec3 a_nrm; uniform mat4 u_vp; varying vec3 v_col; varying float v_depth;
    void main() {
      float shade = 0.55 + 0.45 * max(dot(normalize(a_nrm), normalize(vec3(0.35, 1.0, 0.6))), 0.0);
      v_col = a_col.rgb * shade;
      gl_Position = u_vp * vec4(a_pos, 1.0);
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
    for (const a of ['a_pos', 'a_col', 'a_nrm']) loc[a] = gl.getAttribLocation(prog, a);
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

  /**
   * The scene: parts [{ id, x, y, z, rot, axis, rgb }] (grid units), the ground's colour, and the start
   * ({ x, y, z, rot }) for the car's camera. Merged into one triangle list.
   */
  function setScene(parts, { groundRgb = [80, 130, 80], start = null, center = null } = {}) {
    if (!gl) return;
    let tris = 0;
    for (const p of parts) { const m = partMesh(p.id); if (m) tris += m.idx.length / 3; }
    const pos = new Float32Array(tris * 9), col = new Uint8Array(tris * 12), nrm = new Float32Array(tris * 9);
    let t = 0, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of parts) {
      const m = partMesh(p.id);
      if (!m) continue;
      const q = PART_QUATS[p.axis || 0][p.rot || 0], ox = p.x * 5, oy = p.y * 5, oz = p.z * 5, [r, g, b] = p.rgb;
      const w = m.pos.map((_, i) => 0);   // (world vertices of this part)
      for (let i = 0; i < m.pos.length; i += 3) { const v = rotate(q, m.pos[i], m.pos[i + 1], m.pos[i + 2]); w[i] = v[0] + ox; w[i + 1] = v[1] + oy; w[i + 2] = v[2] + oz; }
      for (let k = 0; k < m.idx.length; k += 3, t++) {
        const a = m.idx[k] * 3, bb = m.idx[k + 1] * 3, c = m.idx[k + 2] * 3;
        const ux = w[bb] - w[a], uy = w[bb + 1] - w[a + 1], uz = w[bb + 2] - w[a + 2], vx = w[c] - w[a], vy = w[c + 1] - w[a + 1], vz = w[c + 2] - w[a + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        // (hitboxes face either way: light them as if facing up / the light)
        if (ny < 0 || (ny === 0 && nx + nz < 0)) { nx = -nx; ny = -ny; nz = -nz; }
        for (const [j, s] of [[a, 0], [bb, 1], [c, 2]]) {
          pos.set([w[j], w[j + 1], w[j + 2]], t * 9 + s * 3);
          nrm.set([nx, ny, nz], t * 9 + s * 3);
          col.set([r, g, b, 255], t * 12 + s * 4);
          for (let e = 0; e < 3; e++) { lo[e] = Math.min(lo[e], w[j + e]); hi[e] = Math.max(hi[e], w[j + e]); }
        }
      }
    }
    free(obj);
    obj = { count: tris * 3, bufs: [] };
    const buf = data => { const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); obj.bufs.push(bf); return bf; };
    obj.pos = buf(pos); obj.col = buf(col); obj.nrm = buf(nrm);
    api.triangles = tris;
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
    for (const o of [ground, obj]) {
      if (!o) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, o.pos); gl.enableVertexAttribArray(loc.a_pos); gl.vertexAttribPointer(loc.a_pos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, o.col); gl.enableVertexAttribArray(loc.a_col); gl.vertexAttribPointer(loc.a_col, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, o.nrm); gl.enableVertexAttribArray(loc.a_nrm); gl.vertexAttribPointer(loc.a_nrm, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, o.count);
    }
  }

  return Object.assign(api, { init, loadShapes, setScene, draw, setMode(m) { cam.mode = m; draw(); } });
})();
