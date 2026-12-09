'use strict';
// ══════════════════════════════════════════════════
// TRACK BUILDER - UI for the piece-based builder
// ══════════════════════════════════════════════════
// The recipe text box is the single source of truth: the piece buttons, the keyboard, the examples
// and the random generator all just write recipe text, which is re-laid-out on every change.

const COMPASS = ['north', 'west', 'south', 'east'];   // by heading (index into CARDINALS)
const UNIT_METRES = 5;

const BUILD_EXAMPLES = {
  switchbacks: 'S4 (R2 R2 S10 L2 L2 S10)x4 S4',
  spiral: 'S2 (S2 R3 U)x12 S6',
  slalom: 'S4 (ZL ZR ZR ZL)x6 S4',
  coaster: 'S6 (U2 S D2 S3)x3 R4 R4 (U S2 D S2)x4 S4',
  grandprix: 'S12 R3 S4 R2 L2 S6 L4 U S8 L3 S4 D R2 S3 L5 S10 ZL S4 R3 R3 S6',
};

const build = state.build;
let buildHistory = [];

// ── Recipe text helpers ────────────────────────────
const recipeBox = () => $('buildRecipe');

/** Top-level chunks of the recipe text: single pieces, or whole "( … )xN" groups. */
function recipeChunks(text) {
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    if (/[\s,;]/.test(text[i])) { i++; continue; }
    const start = i;
    if (text[i] === '(') {
      let depth = 0;
      do { if (text[i] === '(') depth++; else if (text[i] === ')') depth--; i++; } while (i < text.length && depth > 0);
      const m = /^\s*[xX*]\s*\d*/.exec(text.slice(i));
      if (m) i += m[0].length;
    } else {
      const m = /^[A-Za-z]+\d*/.exec(text.slice(i));
      i += m ? m[0].length : 1;
    }
    chunks.push({ start, end: i, text: text.slice(start, i) });
  }
  return chunks;
}

/** Replace the recipe text (remembering the old one for Undo) and rebuild. */
function setRecipe(text, { remember = true } = {}) {
  const box = recipeBox();
  if (remember && box.value !== text) { buildHistory.push(box.value); if (buildHistory.length > 200) buildHistory.shift(); }
  box.value = text;
  rebuildTrack();
}

/** Append a piece. `n` defaults to the value in the matching "how much" field. */
function addPiece(t, n) {
  if (n === undefined) {
    n = t === 'S' ? int('pcLen', 5, 1) : t === 'L' || t === 'R' ? int('pcTurn', 2, 1, 5)
      : t === 'U' || t === 'D' ? int('pcHill', 1, 1) : t === 'J' ? int('pcGap', 1, 1) : 1;
  }
  const text = recipeBox().value.trimEnd();
  const chunks = recipeChunks(text), last = chunks[chunks.length - 1];
  const sameAsLast = last && new RegExp(`^${t}(\\d*)$`, 'i').exec(last.text);
  // "straight" pressed again just makes the last straight longer (same for hills)
  if (sameAsLast && (t === 'S' || t === 'U' || t === 'D')) {
    setRecipe(text.slice(0, last.start) + pieceToken({ t, n: (+sameAsLast[1] || 1) + n }));
  } else {
    setRecipe((text ? text + ' ' : '') + pieceToken({ t, n }));
  }
}

function undoPiece() {
  if (buildHistory.length) { setRecipe(buildHistory.pop(), { remember: false }); return; }
  const text = recipeBox().value, chunks = recipeChunks(text);
  if (chunks.length) setRecipe(text.slice(0, chunks[chunks.length - 1].start).trimEnd(), { remember: false });
}

function clearTrack() {
  if (!recipeBox().value.trim() && !build.extras.length) return;
  setRecipe('');
  toast('Track cleared - press Undo to bring it back');
}

function repeatTrack() {
  const text = recipeBox().value.trim(), times = int('repeatTimes', 2, 2);
  if (!text) { toast('Add some pieces first'); return; }
  setRecipe(`(${text})x${times}`);
}

function loadExample(key) {
  if (!BUILD_EXAMPLES[key]) return;
  setRecipe(BUILD_EXAMPLES[key]);
  $('buildExample').value = '';
}

// ── Options & rebuild ──────────────────────────────
function buildOptions() {
  return {
    style: $('buildStyle').value,
    width: int('buildWidth', 1, 1),
    cpEvery: int('buildCpEvery', 0, 0),
    finish: $('buildFinish').checked,
  };
}

function rebuildTrack() {
  build.error = null;
  build.pieces = [];
  const opts = buildOptions();
  $('buildWidthField').hidden = opts.style !== 'plane';
  try {
    build.pieces = parseRecipe(recipeBox().value);
    build.layout = layoutTrack(build.pieces, opts);
  } catch (e) {
    build.error = e.message;
    build.layout = build.layout || layoutTrack([], opts);
  }
  build.extraParts = extraParts();
  build.scenery = buildScenery();
  refreshBuildUI();
  scheduleCode('build');
}

const pieceName = i => i < 0 ? 'the start' : i === Infinity ? 'the finish gate'
  : `piece ${i + 1} (${pieceToken(build.pieces[i])})`;

function refreshBuildUI() {
  const lay = build.layout, msg = $('buildMsg');
  if (build.error) {
    msg.className = 'build-msg err';
    msg.textContent = build.error;
  } else if (lay.collisions.length) {
    const c = lay.collisions[0], more = new Set(lay.collisions.map(c => c.piece)).size - 1;
    msg.className = 'build-msg warn';
    msg.textContent = `${pieceName(c.piece)} runs into ${pieceName(c.other)}${more > 0 ? ` (+${more} more)` : ''} (red on the map). ` +
      'Change the pieces, or climb (U) to pass over.';
    msg.textContent = msg.textContent[0].toUpperCase() + msg.textContent.slice(1);
  } else {
    msg.className = 'build-msg ok';
    msg.textContent = build.pieces.length ? 'Track fits together.' : 'Empty track: add pieces above.';
  }
  refreshBuildStats();
  refreshExtrasList();
  drawBuild();
}

function refreshBuildStats() {
  if (state.mode !== 'build' || !build.layout) return;
  const lay = build.layout;
  const metres = lay.blocks * CS * UNIT_METRES;
  const [mnY, mxY] = minMax(lay.parts.map(p => p.y));
  setStat('A', build.pieces.length.toLocaleString());
  setStat('B', (lay.parts.length + build.extraParts.length + build.scenery.length).toLocaleString());
  setStat('C', metres >= 1000 ? (metres / 1000).toFixed(2) + ' km' : Math.round(metres) + ' m');
  setStat('D', (mxY - mnY) * UNIT_METRES + ' m');
}

// ── Random tracks ──────────────────────────────────
function randomTrack(append) {
  const opts = buildOptions();
  let seed = parseInt($('rndSeed').value, 10);
  if (!Number.isFinite(seed)) seed = Math.floor(Math.random() * 1e6);
  let prefix = [];
  if (append) {
    try { prefix = parseRecipe(recipeBox().value); } catch (e) { reportError(e); return; }
  }
  const pieces = randomPieces({
    length: int('rndLen', 300, 10), curves: int('rndCurves', 50, 0, 100) / 100, hills: int('rndHills', 30, 0, 100) / 100,
    seed, style: opts.style, width: opts.width, prefix,
  });
  const text = formatRecipe(pieces);
  setRecipe(append ? (recipeBox().value.trim() + ' ' + text).trim() : text);
  $('rndSeedUsed').textContent = `Seed ${seed} (type it in to get this track again).`;
  dbg(`Random track: seed ${seed}, ${pieces.length} pieces`, 'ok');
  toast(`Random track: ${pieces.length} pieces`);
}

// ── Extra blocks by name ───────────────────────────
function initBlockPicker() {
  const sel = $('exBlock'), groups = new Map();
  for (const p of PART_CATALOG) {
    if (!groups.has(p.group)) groups.set(p.group, []);
    groups.get(p.group).push(p);
  }
  for (const [group, parts] of groups) {
    const og = document.createElement('optgroup');
    og.label = partLabel(group);
    for (const p of parts.sort((a, b) => a.name.localeCompare(b.name))) og.appendChild(new Option(`${partLabel(p.name)}  (ID ${p.id})`, p.id));
    sel.appendChild(og);
  }
  sel.value = 29;   // Block
}

/** Grid step that tiles a part edge to edge: its footprint size, rounded up to whole blocks. */
function partStep(id, rot) {
  const t = partTiles(id, rot, 0, 0, 0), xs = [], ys = [], zs = [];
  for (let i = 0; i < t.length; i += 3) { xs.push(t[i]); ys.push(t[i + 1]); zs.push(t[i + 2]); }
  const span = v => { const [a, b] = minMax(v); return b - a + 1; };
  return { x: Math.ceil(span(xs) / CS) * CS, y: span(ys), z: Math.ceil(span(zs) / CS) * CS };
}

function addExtra() {
  const id = int('exBlock', 29), rot = int('exRot', 0, 0, 3);
  const extra = {
    id, rot,
    x: int('exE') * CS, y: int('exY'), z: -int('exN') * CS,
    nx: int('exCountE', 1, 1), nz: int('exCountN', 1, 1), ny: int('exCountY', 1, 1),
  };
  build.extras.push(extra);
  rebuildTrack();
  toast(`${partLabel(PART_BY_ID.get(id).name)} × ${(extra.nx * extra.ny * extra.nz).toLocaleString()} added`);
}

function removeExtra(i) { build.extras.splice(i, 1); rebuildTrack(); }

// ── Scenery (js/scenery.js) ────────────────────────
function sceneryOptions() {
  return {
    style: $('buildScenery').value, env: int('buildEnv', 0, 0, 2),
    density: int('buildSceneryDensity', 40, 1, 100), spread: int('buildScenerySpread', 10, 2, 40), seed: int('buildScenerySeed', 1),
  };
}
const SCENERY_NAMES = { tree: ['tree', 'trees'], pine: ['pine', 'pines'], palm: ['palm', 'palms'], bush: ['bush', 'bushes'], rock: ['rock', 'rocks'],
  hill: ['hill', 'hills'], dune: ['dune', 'dunes'], mesa: ['mesa', 'mesas'], building: ['building', 'buildings'] };
/** Scenery around the laid track and extra blocks: parts { id, rot, x, y, z, color, kind: 'scenery' }. */
function buildScenery() {
  const o = sceneryOptions(), info = $('buildSceneryInfo');
  $('buildSceneryOpts').hidden = o.style === 'none';
  if (o.style === 'none' || build.error || !build.layout?.parts.length) { info.textContent = ''; return []; }
  const tiles = [...build.layout.parts, ...build.extraParts].map(p => p.tiles || (p.tiles = partTiles(p.id, p.rot, p.x, p.y, p.z)));
  const { cols, ground } = sceneryColumns(tiles);
  const sc = makeScenery(cols, ground, o);
  const list = Object.entries(sc.objects).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n.toLocaleString()} ${SCENERY_NAMES[k][n === 1 ? 0 : 1]}`);
  info.textContent = sc.parts.length ? `${list.join(', ')}: ${sc.parts.length.toLocaleString()} blocks${sc.capped ? ' (as many as one track should carry: lower the density or spread)' : ''}.`
    : 'No room for scenery: raise the spread.';
  return sc.parts.map(p => ({ ...p, kind: 'scenery' }));
}
function newScenery() {
  $('buildScenerySeed').value = Math.floor(Math.random() * 1e6);
  rebuildTrack();
}
/** RGB of a block colour (Summer light) for the map. */
const sceneryRgb = (() => { let m; return c => (m ??= new Map(PIXEL_PALETTE.Summer.filter(p => p.id === 29 && !p.axis).map(p => [p.color, p.rgb]))).get(c) || [120, 130, 140]; })();

function extraParts() {
  const out = [];
  for (const e of build.extras) {
    const step = partStep(e.id, e.rot);
    for (let i = 0; i < e.nx; i++) for (let j = 0; j < e.ny; j++) for (let k = 0; k < e.nz; k++) {
      out.push({ id: e.id, rot: e.rot, x: e.x + i * step.x, y: e.y + j * step.y, z: e.z - k * step.z, kind: 'extra' });
    }
  }
  return out;
}

function refreshExtrasList() {
  const list = $('extrasList');
  list.replaceChildren(...build.extras.map((e, i) => {
    const row = document.createElement('div');
    row.className = 'li';
    row.innerHTML = `
      <div class="li-info"><div class="li-name"></div><div class="li-coords"></div></div>
      <button type="button" class="btn btn-del btn-sm" title="Remove" aria-label="Remove">✕</button>`;
    const total = e.nx * e.ny * e.nz;
    row.querySelector('.li-name').textContent = `${partLabel(PART_BY_ID.get(e.id).name)}${total > 1 ? ` × ${total.toLocaleString()}` : ''}`;
    row.querySelector('.li-coords').textContent = `${e.x / CS} east · ${-e.z / CS} north · height ${e.y} · facing ${COMPASS[e.rot]}`;
    row.querySelector('button').addEventListener('click', () => removeExtra(i));
    return row;
  }));
}

// ── Map ────────────────────────────────────────────
function redrawBuild() { if (state.mode === 'build') drawBuild(); }

function drawBuild() {
  if (state.mode !== 'build' || !build.layout) return;
  const lay = build.layout;
  const { ctx, W, H } = fitCanvas($('buildCanvas'));
  const dark = isDarkTheme();
  const good = cssVar('--success') || '#16a34a', bad = cssVar('--danger') || '#dc2626';
  const mono = '"JetBrains Mono", ui-monospace, monospace';
  ctx.fillStyle = cssVar('--panel') || (dark ? '#111827' : '#ffffff');
  ctx.fillRect(0, 0, W, H);

  // Bounds over every tile (tile t spans [t, t + 1) units; block anchors sit on tile 0)
  const all = [...lay.parts, ...build.extraParts];
  let mnX = Infinity, mxX = -Infinity, mnZ = Infinity, mxZ = -Infinity, mnY = Infinity, mxY = -Infinity;
  for (const p of [...all, ...build.scenery]) {
    if (!p.tiles) p.tiles = partTiles(p.id, p.rot, p.x, p.y, p.z);
    for (let i = 0; i < p.tiles.length; i += 3) {
      const x = p.tiles[i], z = p.tiles[i + 2];
      if (x < mnX) mnX = x; if (x > mxX) mxX = x; if (z < mnZ) mnZ = z; if (z > mxZ) mxZ = z;
    }
    if (p.kind !== 'extra' && p.kind !== 'scenery') { if (p.y < mnY) mnY = p.y; if (p.y > mxY) mxY = p.y; }
  }
  mxX += 1; mxZ += 1;
  const pad = 34;
  const sc = Math.min((W - pad * 2) / Math.max(mxX - mnX, 24), (H - pad * 2) / Math.max(mxZ - mnZ, 24));
  const offX = (W - (mxX - mnX) * sc) / 2 - mnX * sc, offY = (H - (mxZ - mnZ) * sc) / 2 - mnZ * sc;
  build.view = { sc, offX, offY };
  const X = x => offX + x * sc, Y = z => offY + z * sc;

  // Block grid (when zoomed in enough to be useful)
  if (sc * CS >= 7) {
    ctx.strokeStyle = dark ? 'rgba(255,255,255,.05)' : 'rgba(0,0,0,.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = Math.floor((-offX / sc + 2) / CS) * CS - 2; X(x) < W; x += CS) { ctx.moveTo(Math.round(X(x)) + .5, 0); ctx.lineTo(Math.round(X(x)) + .5, H); }
    for (let z = Math.floor((-offY / sc + 2) / CS) * CS - 2; Y(z) < H; z += CS) { ctx.moveTo(0, Math.round(Y(z)) + .5); ctx.lineTo(W, Math.round(Y(z)) + .5); }
    ctx.stroke();
  }

  // Scenery under everything, in its colours (the top of each block cell shows)
  if (build.scenery.length) {
    ctx.globalAlpha = 0.75;
    for (const p of [...build.scenery].sort((a, b) => a.y - b.y)) {
      const [r, g, b] = sceneryRgb(p.color);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(X(p.x - 2), Y(p.z - 2), CS * sc + 0.5, CS * sc + 0.5);
    }
    ctx.globalAlpha = 1;
  }

  // Parts: low → high so bridges are drawn over the road below; colour = height (blue low, orange high)
  const rangeY = mxY - mnY;
  const roadColor = y => rangeY > 0 ? `hsl(${215 - 185 * (y - mnY) / rangeY}, 62%, ${dark ? 58 : 50}%)` : (dark ? '#7c8ba1' : '#64748b');
  const KIND_COLOR = { start: good, finish: bad, checkpoint: '#eab308', extra: dark ? 'rgba(167,139,250,.55)' : 'rgba(124,58,237,.4)' };
  const order = all.map((p, i) => i).sort((a, b) => all[a].y - all[b].y);
  const grow = sc < 1 ? 1 / sc - 1 : 0.06;   // keep tiny tracks visible, hide hairline seams
  for (const i of order) {
    const p = all[i];
    ctx.fillStyle = p.kind !== 'extra' && lay.hit.has(i) ? bad : KIND_COLOR[p.kind] || roadColor(p.y + (p.kind === 'ramp' ? 1 : 0));
    const t = p.tiles;
    if (t.length === 48 && p.kind !== 'ramp') { ctx.fillRect(X(p.x - 2), Y(p.z - 2), (CS + grow) * sc, (CS + grow) * sc); continue; }
    const whole = p.kind === 'ramp';   // ramps climb, so every column counts; other parts: ground level only
    for (let j = 0; j < t.length; j += 3) if (whole || t[j + 1] === p.y) ctx.fillRect(X(t[j]), Y(t[j + 2]), (1 + grow) * sc, (1 + grow) * sc);
  }

  // Centre line
  ctx.strokeStyle = dark ? 'rgba(255,255,255,.75)' : 'rgba(255,255,255,.9)';
  ctx.lineWidth = Math.max(1, Math.min(2, sc * 0.5)); ctx.lineJoin = 'round'; ctx.setLineDash([5, 4]);
  ctx.beginPath();
  lay.path.forEach((pt, i) => { if (i === 0 || pt.gap) ctx.moveTo(X(pt.x), Y(pt.z)); else ctx.lineTo(X(pt.x), Y(pt.z)); });
  ctx.stroke(); ctx.setLineDash([]);

  // Arrow where the next piece will go (the finish gate, when enabled, sits right there)
  const e = lay.end, f = CARDINALS[e.h];
  const ax = X(e.x), ay = Y(e.z), size = Math.max(7, Math.min(14, sc * 3));
  ctx.fillStyle = cssVar('--accent') || '#2563eb';
  ctx.strokeStyle = dark ? '#0f172a' : '#ffffff'; ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(ax + f.dx * size, ay + f.dz * size);
  ctx.lineTo(ax - f.dx * size * .6 + f.dz * size * .7, ay - f.dz * size * .6 - f.dx * size * .7);
  ctx.lineTo(ax - f.dx * size * .6 - f.dz * size * .7, ay - f.dz * size * .6 + f.dx * size * .7);
  ctx.closePath(); ctx.fill(); ctx.stroke();

  // Labels
  ctx.font = `bold 10px ${mono}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  const label = (txt, x, z, col) => {
    const w = ctx.measureText(txt).width + 8, lx = Math.min(W - w - 2, X(x) + 8), ly = Math.max(9, Math.min(H - 9, Y(z) - 12));
    ctx.fillStyle = col; ctx.fillRect(lx, ly - 8, w, 16);
    ctx.fillStyle = '#fff'; ctx.fillText(txt, lx + 4, ly + .5);
  };
  label('START', 0, 0, good);
  ctx.fillStyle = cssVar('--muted') || '#94a3b8'; ctx.textAlign = 'center'; ctx.font = `bold 9px ${mono}`;
  ctx.fillText('N ↑', 22, 16);

  const level = e.y / 4;
  $('buildInfo').textContent = `END OF TRACK: ${Math.abs(e.x / CS)} ${e.x < 0 ? 'WEST' : 'EAST'} · ${Math.abs(e.z / CS)} ${e.z > 0 ? 'SOUTH' : 'NORTH'}` +
    ` · HEADING ${COMPASS[e.h].toUpperCase()} · LEVEL ${level > 0 ? '+' : ''}${level}`;
}

function buildHover(ev) {
  const v = build.view;
  if (!v) return;
  const r = ev.currentTarget.getBoundingClientRect();
  const bx = Math.round((ev.clientX - r.left - v.offX) / v.sc / CS), bz = Math.round((ev.clientY - r.top - v.offY) / v.sc / CS);
  $('buildHover').textContent = `POINTER: ${bx} EAST · ${-bz} NORTH OF START`;
}

function buildKey(ev) {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const action = {
    ArrowUp: () => addPiece('S', 1), ArrowLeft: () => addPiece('L'), ArrowRight: () => addPiece('R'),
    w: () => addPiece('U', 1), s: () => addPiece('D', 1), q: () => addPiece('ZL'), e: () => addPiece('ZR'),
    c: () => addPiece('C'), Backspace: undoPiece, z: undoPiece,
  }[ev.key.length === 1 ? ev.key.toLowerCase() : ev.key];
  if (!action) return;
  ev.preventDefault();
  action();
}

// ── Generate ───────────────────────────────────────
/** Track code for the current layout (runs automatically after every change - see scheduleCode). */
async function generateBuild() {
  if (build.error) { showNoCode(build.error); return; }
  const lay = build.layout;
  const lines = lay.toLines();
  for (const p of build.extraParts) lines.push({ id: p.id, rot: p.rot, points: [{ x: p.x, y: p.y, z: p.z }] });
  const scenery = new Map();
  for (const p of build.scenery) {
    const k = `${p.id},${p.rot},${p.color}`;
    if (!scenery.has(k)) scenery.set(k, { id: p.id, rot: p.rot, color: p.color, points: [] });
    scenery.get(k).points.push({ x: p.x, y: p.y, z: p.z });
  }
  lines.push(...scenery.values());
  if (!lines.length) { showNoCode('Add some pieces to build a track'); return; }
  dbg(`=== Track Builder: ${build.pieces.length} pieces, ${lay.parts.length} parts ===`);
  emitCode(await encodeTrack(lines, text('buildTrackName', 'My Track'), text('buildAuthor', 'Builder'), int('buildEnv', 0, 0, 2)), lines);
  if (lay.collisions.length) log(`Code ready - ${state.code.length.toLocaleString()} characters, but ${new Set(lay.collisions.map(c => c.piece)).size} piece(s) run into other parts of the track (red on the map)`, 'warn');
  refreshBuildStats();
}
CODE_MAKERS.build = generateBuild;

function initBuilder() {
  initBlockPicker();
  recipeBox().addEventListener('input', rebuildTrack);
  for (const id of ['buildStyle', 'buildWidth', 'buildCpEvery', 'buildFinish', 'buildEnv', 'buildScenery', 'buildSceneryDensity', 'buildScenerySpread', 'buildScenerySeed']) $(id).addEventListener('change', rebuildTrack);
  $('buildExample').addEventListener('change', ev => loadExample(ev.target.value));
  for (const id of ['buildTrackName', 'buildAuthor', 'buildEnv']) for (const ev of ['input', 'change']) $(id).addEventListener(ev, () => scheduleCode('build', 400));
  const canvas = $('buildCanvas');
  canvas.addEventListener('mousemove', buildHover);
  canvas.addEventListener('keydown', buildKey);
  canvas.addEventListener('mousedown', () => canvas.focus());
  rebuildTrack();
}
