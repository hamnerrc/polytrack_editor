'use strict';
// ══════════════════════════════════════════════════
// 3D PREVIEW OF A MODEL (WebGL)
// ══════════════════════════════════════════════════
// Shows the blocks as they will be built (or the model itself), on the ground, with the start block
// in front. Drag to look around, scroll to zoom, double-click to reset; Shift + drag turns the model.
// World coordinates are the game's units (1 block = 4 × 1 × 4 units), Y up; the car faces -Z.

const modelView = (() => {
  let gl = null, canvas = null, prog = null, loc = {}, uint32 = true, isGL2 = false, glTextures = [];
  const objs = { blocks: null, mesh: null, ground: null, start: null };
  const cam = { az: 0.6, el: 0.42, dist: 100, target: [0, 0, 0] };
  let meshM = null, meshN = null, show = 'blocks', busyMesh = false, frame = 0, onTurn = null;
  const api = { ok: false, resetCamera: true, cam };

  // ── small matrix helpers (column-major, as WebGL wants them) ──
  const mul = (a, b) => {
    const r = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let rI = 0; rI < 4; rI++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + rI] * b[c * 4 + k];
      r[c * 4 + rI] = s;
    }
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
  const IDENT = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const IDENT3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

  const VS = `attribute vec3 a_pos; attribute vec4 a_col; attribute vec3 a_nrm; attribute vec2 a_uv;
    uniform mat4 u_mvp; uniform mat4 u_model; uniform mat3 u_nrm; varying vec3 v_col; varying vec2 v_uv;
    void main() {
      vec3 n = normalize(u_nrm * a_nrm);
      float shade = 0.5 + 0.5 * max(dot(n, normalize(vec3(0.35, 1.0, 0.6))), 0.0);
      v_col = a_col.rgb * min(shade, 1.0);
      v_uv = a_uv;
      gl_Position = u_mvp * u_model * vec4(a_pos, 1.0);
    }`;
  const FS = `#ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #else
    precision mediump float;
    #endif
    varying vec3 v_col; varying vec2 v_uv; uniform float u_dim; uniform float u_useTex; uniform sampler2D u_tex;
    void main() {
      vec3 c = v_col;
      if (u_useTex > 0.5) c *= texture2D(u_tex, v_uv).rgb;
      gl_FragColor = vec4(mix(c, vec3(0.6), u_dim), 1.0);
    }`;

  function init(c, opts = {}) {
    canvas = c;
    onTurn = opts.onTurn || null;
    gl = c.getContext('webgl2', { antialias: true }) || c.getContext('webgl', { antialias: true });
    if (!gl) return false;
    isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    if (!isGL2) uint32 = !!gl.getExtension('OES_element_index_uint');
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    for (const a of ['a_pos', 'a_col', 'a_nrm', 'a_uv']) loc[a] = gl.getAttribLocation(prog, a);
    for (const u of ['u_mvp', 'u_model', 'u_nrm', 'u_dim', 'u_useTex', 'u_tex']) loc[u] = gl.getUniformLocation(prog, u);
    gl.enable(gl.DEPTH_TEST);
    api.ok = true;
    // looking around
    let drag = null;
    c.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, shift: e.shiftKey, ax: 0, ay: 0 }; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
      if (drag.shift && onTurn) {
        drag.ax += dx * 0.5; drag.ay += dy * 0.5;
        const tx = Math.trunc(drag.ax), ty = Math.trunc(drag.ay);
        if (tx || ty) { drag.ax -= tx; drag.ay -= ty; onTurn(tx, ty); }
        return;
      }
      cam.az -= dx * 0.008;
      cam.el = Math.max(-0.15, Math.min(1.55, cam.el + dy * 0.008));
      draw();
    });
    const end = () => { drag = null; };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('wheel', e => { e.preventDefault(); cam.dist = Math.max(2, cam.dist * Math.exp(e.deltaY * 0.0012)); draw(); }, { passive: false });
    c.addEventListener('dblclick', () => { api.resetCamera = true; frameCamera(); draw(); });
    return true;
  }

  /** A drawable from vertex data: pos Float32 (3), col Uint8 (4), nrm Int8 (4); idx optional. */
  function makeObj(pos, col, nrm, idx) {
    const o = { count: idx ? idx.length : pos.length / 3, idx: !!idx, bufs: [] };
    const buf = (target, data) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); o.bufs.push(b); return b; };
    o.pos = buf(gl.ARRAY_BUFFER, pos); o.col = buf(gl.ARRAY_BUFFER, col); o.nrm = buf(gl.ARRAY_BUFFER, nrm);
    if (idx) o.ib = buf(gl.ELEMENT_ARRAY_BUFFER, idx);
    return o;
  }
  function freeObj(o) { if (o) for (const b of o.bufs) gl.deleteBuffer(b); }

  /** Boxes [x0, y0, z0, x1, y1, z1, rgb, faceMask] as quads. */
  function boxesObj(boxes) {
    let faces = 0;
    for (const b of boxes) for (let f = 0; f < 6; f++) if (b[7] & (1 << f)) faces++;
    const pos = new Float32Array(faces * 12), col = new Uint8Array(faces * 16), nrm = new Int8Array(faces * 16), idx = new Uint32Array(faces * 6);
    let q = 0;
    for (const [x0, y0, z0, x1, y1, z1, rgb, mask] of boxes) quads(x0, y0, z0, x1, y1, z1, rgb[0], rgb[1], rgb[2], mask);
    function quads(x0, y0, z0, x1, y1, z1, r, g, b, mask) {
      for (let f = 0; f < 6; f++) {
        if (!(mask & (1 << f))) continue;
        const c = FACE[f](x0, y0, z0, x1, y1, z1);
        pos.set(c, q * 12);
        for (let v = 0; v < 4; v++) { col.set([r, g, b, 255], q * 16 + v * 4); nrm.set(FACE_N[f], q * 16 + v * 4); }
        idx.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
        q++;
      }
    }
    return makeObj(pos, col, nrm, idx);
  }
  // faces: +x, -x, +y, -y, +z, -z (counter-clockwise from outside)
  const FACE = [
    (x0, y0, z0, x1, y1, z1) => [x1, y0, z0, x1, y1, z0, x1, y1, z1, x1, y0, z1],
    (x0, y0, z0, x1, y1, z1) => [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0],
    (x0, y0, z0, x1, y1, z1) => [x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0],
    (x0, y0, z0, x1, y1, z1) => [x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1],
    (x0, y0, z0, x1, y1, z1) => [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1],
    (x0, y0, z0, x1, y1, z1) => [x0, y0, z0, x0, y1, z0, x1, y1, z0, x1, y0, z0],
  ];
  const FACE_N = [[127, 0, 0, 0], [-127, 0, 0, 0], [0, 127, 0, 0], [0, -127, 0, 0], [0, 0, 127, 0], [0, 0, -127, 0]];

  /** A mesh texture (RGBA, sides powers of two) as a WebGL texture: smoothed, repeated as the file says. */
  function uploadTexture(t) {
    const tx = gl.createTexture(), pot = n => (n & (n - 1)) === 0;
    gl.bindTexture(gl.TEXTURE_2D, tx);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, t.w, t.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, t.data);
    const full = isGL2 || (pot(t.w) && pot(t.h));   // (WebGL 1: only power-of-two sizes repeat or have mipmaps)
    const mode = m => !full || m === 'clamp' ? gl.CLAMP_TO_EDGE : m === 'mirror' ? gl.MIRRORED_REPEAT : gl.REPEAT;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, mode(t.wrapS));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, mode(t.wrapT));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, full ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    if (full) gl.generateMipmap(gl.TEXTURE_2D);
    return tx;
  }

  /** The model itself (file coordinates; placed with the transform of setMeshTransform). */
  function setMesh(mesh) {
    if (!gl) return;
    freeObj(objs.mesh);
    for (const tx of glTextures) if (tx) gl.deleteTexture(tx);
    glTextures = (mesh.textures || []).map(t => t ? uploadTexture(t) : null);
    const T = mesh.tris.length / 9, step = Math.max(1, Math.ceil(T / 2e6));   // huge models: a sample of the triangles
    // triangles grouped by texture (one draw per texture)
    const texOf = t => mesh.tex && mesh.has?.[t] && mesh.tex[t] >= 0 && glTextures[mesh.tex[t]] ? mesh.tex[t] : -1;
    const order = [];
    for (let t = 0; t < T; t += step) order.push(t);
    if (mesh.tex) order.sort((a, b) => texOf(a) - texOf(b) || a - b);
    const n = order.length;
    const pos = new Float32Array(n * 9), col = new Uint8Array(n * 12), nrm = new Int8Array(n * 12), uv = mesh.tex ? new Float32Array(n * 6) : null;
    const groups = [];
    let o = 0;
    for (const t of order) {
      const k = texOf(t);
      if (!groups.length || groups[groups.length - 1].tex !== k) groups.push({ tex: k, first: o, count: 0 });
      groups[groups.length - 1].count++;
      if (uv && k >= 0) uv.set(mesh.uvs.subarray(t * 6, t * 6 + 6), o * 6);
      const white = k >= 0 && mesh.textures[k].useTint === false;
      const p = mesh.tris.subarray(t * 9, t * 9 + 9);
      pos.set(p, o * 9);
      const ax = p[3] - p[0], ay = p[4] - p[1], az = p[5] - p[2], bx = p[6] - p[0], by = p[7] - p[1], bz = p[8] - p[2];
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx = Math.round(nx / l * 127); ny = Math.round(ny / l * 127); nz = Math.round(nz / l * 127);
      for (let v = 0; v < 3; v++) {
        const c = white ? [255, 255, 255] : mesh.cols && mesh.has[t] ? [mesh.cols[t * 9 + v * 3], mesh.cols[t * 9 + v * 3 + 1], mesh.cols[t * 9 + v * 3 + 2]] : [190, 190, 196];
        col.set([c[0], c[1], c[2], 255], o * 12 + v * 4);
        nrm.set([nx, ny, nz, 0], o * 12 + v * 4);
      }
      o++;
    }
    objs.mesh = makeObj(pos, col, nrm, null);
    if (uv) {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
      objs.mesh.uv = b; objs.mesh.bufs.push(b);
      objs.mesh.groups = groups;
    }
    draw();
  }

  /** Place the model like the blocks: world = (ox + 4 X, Y, oz + 4 Z) of its voxel coordinates. */
  function setMeshTransform(L) {
    const k = 4 * L.s, R = L.R;
    const t = [L.ox + 4 * L.off[0], L.off[1], L.oz + 4 * L.off[2]];
    meshM = new Float32Array([k * R[0], k * R[3], k * R[6], 0, k * R[1], k * R[4], k * R[7], 0, k * R[2], k * R[5], k * R[8], 0, t[0], t[1], t[2], 1]);
    meshN = new Float32Array([R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]]);
    cam.target = [L.ox + 2 * L.nx, L.ny / 2, L.oz + 2 * L.nz];
    api.layout = L;
    if (api.resetCamera) frameCamera();
    draw();
  }

  function frameCamera() {
    const L = api.layout;
    if (!L) return;
    const r = Math.hypot(4 * L.nx, L.ny, 4 * L.nz) / 2;
    cam.dist = Math.max(10, r / Math.tan(deg(25)) * 1.15);
    cam.az = 0.6; cam.el = 0.42;
    api.resetCamera = false;
  }

  /** The blocks as built: one box per shell voxel, only its outside faces. */
  function setBlocks(vox, palette, idx, L) {
    if (!gl) return;
    freeObj(objs.blocks); objs.blocks = null;
    busyMesh = false;
    if (vox && vox.n) {
      const boxes = new Array(vox.n);
      for (let i = 0; i < vox.n; i++) {
        const x = L.ox + 4 * vox.ijk[i * 3], y = vox.ijk[i * 3 + 1], z = L.oz + 4 * vox.ijk[i * 3 + 2];
        boxes[i] = [x, y, z, x + 4, y + 1, z + 4, palette[idx[i]].rgb, vox.faces[i]];
      }
      if (uint32) objs.blocks = boxesObj(boxes);
    }
    draw();
  }

  /** Turned copies of the part shapes, in units: by `id,rot,axis` (and whether simplified). */
  const turnedCache = new Map();
  /** A shape with its vertices snapped to a c-metre grid (fine curves → a few facets), repeats dropped. */
  function simplify(tris, c) {
    const out = [], seen = new Set(), p = new Float64Array(9);
    for (let t = 0; t < tris.length; t += 9) {
      for (let k = 0; k < 9; k++) p[k] = Math.round(tris[t + k] / c) * c;
      const ax = p[3] - p[0], ay = p[4] - p[1], az = p[5] - p[2], bx = p[6] - p[0], by = p[7] - p[1], bz = p[8] - p[2];
      if (!(ay * bz - az * by) && !(az * bx - ax * bz) && !(ax * by - ay * bx)) continue;
      const vs = [p.slice(0, 3).join(), p.slice(3, 6).join(), p.slice(6, 9).join()].sort().join('|');
      if (seen.has(vs)) continue;
      seen.add(vs);
      for (let k = 0; k < 9; k++) out.push(p[k]);
    }
    return new Float32Array(out);
  }
  function turnedShape(shape, rot, axis, quats, coarse) {
    const key = `${shape.id},${rot},${axis},${coarse}`;
    let s = turnedCache.get(key);
    if (s) return s;
    const src = coarse && shape.tris.length > 9 * 64 ? simplify(shape.tris, 2.5) : shape.tris;
    const [x, y, z, w] = quats[axis][rot];
    const R = [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
      2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
      2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
    const T = src.length / 9, pos = new Float32Array(T * 9), nrm = new Int8Array(T * 12);
    for (let v = 0; v < T * 3; v++) {
      const a = src[v * 3] / 5, b = src[v * 3 + 1] / 5, c = src[v * 3 + 2] / 5;   // metres → units
      pos[v * 3] = R[0] * a + R[1] * b + R[2] * c;
      pos[v * 3 + 1] = R[3] * a + R[4] * b + R[5] * c;
      pos[v * 3 + 2] = R[6] * a + R[7] * b + R[8] * c;
    }
    for (let t = 0; t < T; t++) {
      const o = t * 9, ax = pos[o + 3] - pos[o], ay = pos[o + 4] - pos[o + 1], az = pos[o + 5] - pos[o + 2];
      const bx = pos[o + 6] - pos[o], by = pos[o + 7] - pos[o + 1], bz = pos[o + 8] - pos[o + 2];
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz) || 1;
      for (let v = 0; v < 3; v++) nrm.set([Math.round(nx / l * 127), Math.round(ny / l * 127), Math.round(nz / l * 127), 0], t * 12 + v * 4);
    }
    s = { pos, nrm, T };
    turnedCache.set(key, s);
    return s;
  }

  /** The parts as fitted: each one's real hitbox, turned and placed as the game does. */
  function setParts(fit, shapes, quats, palette, idx, L) {
    if (!gl) return;
    freeObj(objs.blocks); objs.blocks = null;
    busyMesh = false;
    if (fit && fit.n) {
      const byId = new Map(shapes.map(s => [s.id, s])), K = fit.kinds;
      const shapeOf = i => byId.get(K[fit.parts[i * 4] * 3]);
      let total = 0;
      for (let i = 0; i < fit.n; i++) total += shapeOf(i).tris.length / 9;
      const coarse = total > 1e6;   // (huge builds: curved parts drawn with fewer facets)
      const turned = i => { const k = fit.parts[i * 4]; return turnedShape(shapeOf(i), K[k * 3 + 1], K[k * 3 + 2], quats, coarse); };
      let T = 0;
      for (let i = 0; i < fit.n; i++) T += turned(i).T;
      const pos = new Float32Array(T * 9), col = new Uint8Array(T * 12), nrm = new Int8Array(T * 12);
      let o = 0;
      for (let i = 0; i < fit.n; i++) {
        const s = turned(i), x = L.ox + fit.parts[i * 4 + 1], y = fit.parts[i * 4 + 2], z = L.oz + fit.parts[i * 4 + 3];
        const rgb = palette[idx[i]].rgb;
        for (let v = 0; v < s.T * 3; v++) {
          pos[(o + v) * 3] = s.pos[v * 3] + x; pos[(o + v) * 3 + 1] = s.pos[v * 3 + 1] + y; pos[(o + v) * 3 + 2] = s.pos[v * 3 + 2] + z;
          col[(o + v) * 4] = rgb[0]; col[(o + v) * 4 + 1] = rgb[1]; col[(o + v) * 4 + 2] = rgb[2]; col[(o + v) * 4 + 3] = 255;
        }
        nrm.set(s.nrm, o * 4);
        o += s.T * 3;
      }
      objs.blocks = makeObj(pos, col, nrm, null);
    }
    draw();
  }

  /** Ground (environment colour) and the start block (blue, with an arrow the way the car faces). */
  function setScene({ ground, L }) {
    if (!gl) return;
    freeObj(objs.ground); freeObj(objs.start);
    const pad = Math.max(40, 4 * Math.max(L.nx, L.nz));
    const x0 = Math.min(L.ox, -4) - pad, x1 = Math.max(L.ox + 4 * L.nx, 4) + pad, z0 = L.oz - pad, z1 = 4 + pad;
    objs.ground = boxesObj([[x0, -0.02, z0, x1, -0.01, z1, ground, 4]]);
    objs.start = boxesObj([[-2, 0, -2, 2, 0.4, 2, [70, 120, 230], 63], [-0.5, 0.4, -2, 0.5, 0.45, 0.5, [240, 240, 255], 63]]);
    draw();
  }

  function draw() {
    if (!gl || frame) return;
    frame = requestAnimationFrame(render);
  }

  function render() {
    frame = 0;
    if (!canvas.isConnected || canvas.offsetParent === null) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(155 / 255, 208 / 255, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const t = cam.target, d = cam.dist;
    const eye = [t[0] + d * Math.sin(cam.az) * Math.cos(cam.el), t[1] + d * Math.sin(cam.el), t[2] + d * Math.cos(cam.az) * Math.cos(cam.el)];
    const vp = mul(perspective(deg(50), w / h, Math.max(0.5, d / 500), d * 20 + 4000), lookAt(eye, t, [0, 1, 0]));
    gl.useProgram(prog);
    gl.uniformMatrix4fv(loc.u_mvp, false, vp);
    const drawObj = (o, model = IDENT, nrm = IDENT3, dim = 0) => {
      if (!o) return;
      gl.uniformMatrix4fv(loc.u_model, false, model);
      gl.uniformMatrix3fv(loc.u_nrm, false, nrm);
      gl.uniform1f(loc.u_dim, dim);
      gl.bindBuffer(gl.ARRAY_BUFFER, o.pos); gl.enableVertexAttribArray(loc.a_pos); gl.vertexAttribPointer(loc.a_pos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, o.col); gl.enableVertexAttribArray(loc.a_col); gl.vertexAttribPointer(loc.a_col, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, o.nrm); gl.enableVertexAttribArray(loc.a_nrm); gl.vertexAttribPointer(loc.a_nrm, 3, gl.BYTE, true, 4, 0);
      if (loc.a_uv >= 0) {
        if (o.uv) { gl.bindBuffer(gl.ARRAY_BUFFER, o.uv); gl.enableVertexAttribArray(loc.a_uv); gl.vertexAttribPointer(loc.a_uv, 2, gl.FLOAT, false, 0, 0); }
        else { gl.disableVertexAttribArray(loc.a_uv); gl.vertexAttrib2f(loc.a_uv, 0, 0); }
      }
      gl.uniform1f(loc.u_useTex, 0);
      if (o.idx) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, o.ib); gl.drawElements(gl.TRIANGLES, o.count, gl.UNSIGNED_INT, 0); }
      else if (o.groups) {
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(loc.u_tex, 0);
        for (const g of o.groups) {
          gl.uniform1f(loc.u_useTex, g.tex >= 0 ? 1 : 0);
          if (g.tex >= 0) gl.bindTexture(gl.TEXTURE_2D, glTextures[g.tex]);
          gl.drawArrays(gl.TRIANGLES, g.first * 3, g.count * 3);
        }
      } else gl.drawArrays(gl.TRIANGLES, 0, o.count);
    };
    drawObj(objs.ground);
    drawObj(objs.start);
    if ((show === 'mesh' || busyMesh || !objs.blocks) && objs.mesh && meshM) drawObj(objs.mesh, meshM, meshN, show === 'blocks' ? 0.15 : 0);
    else drawObj(objs.blocks);
  }

  return Object.assign(api, {
    init, setMesh, setMeshTransform, setBlocks, setParts, setScene, draw,
    show(m) { show = m; draw(); },
    showMeshWhileBusy() { busyMesh = true; draw(); },
  });
})();
