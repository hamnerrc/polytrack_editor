'use strict';
// ══════════════════════════════════════════════════
// THEME · TOAST · STATUS LOG · DEBUG CONSOLE · MODES
// ══════════════════════════════════════════════════

const THEME_KEY = 'pt-theme';

const THEME_ICONS = {
  // shown while dark: switch to light (sun); while light: switch to dark (moon)
  dark: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  light: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/></svg>',
};

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const btn = $('themeBtn');
  btn.innerHTML = THEME_ICONS[theme];
  btn.title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0b0e14' : '#ffffff');
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* storage unavailable */ }
  const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches;
  applyTheme(saved === 'light' || saved === 'dark' ? saved : (prefersLight ? 'light' : 'dark'));
}

function toggleTheme() {
  const next = isDarkTheme() ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch { /* storage unavailable */ }
  redrawCanvases();
}

// ── Toast ──────────────────────────────────────────
let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}

// ── Status line (next to the code output) ──────────
function log(msg, cls = '') {
  const box = $('logBox');
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = msg;
  box.replaceChildren(span);
}

// ── Debug console ──────────────────────────────────
const DEBUG_MAX = 200;
function dbg(msg, cls = '') {
  const el = $('debugLog');
  const ts = new Date().toLocaleTimeString('en', { hour12: false });
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `[${ts}] ${msg}`;
  el.appendChild(line);
  while (el.childElementCount > DEBUG_MAX) el.firstElementChild.remove();
  el.scrollTop = el.scrollHeight;
}
function clearDbg() { $('debugLog').replaceChildren(); }
function toggleDebug() {
  const panel = $('dbgPanel');
  panel.hidden = !panel.hidden;
  $('dbgToggle').textContent = panel.hidden ? 'Log' : 'Hide log';
}

/**
 * A picture file that is cut short (a download that stopped, a damaged copy): browsers still show the
 * part they have, blank below, so check the file's own end. A PNG ends with its IEND chunk and a WebP
 * says its length: without them the picture is refused ({ fatal }). A JPEG without its end marker
 * usually still shows whole: only a warning. null when the file looks complete (or is another type).
 */
async function imageFileProblem(file) {
  const b = new Uint8Array(await file.arrayBuffer()), cut = `"${file.name}" is cut short (damaged): only part of the picture is in the file.`;
  const has = (seq, from = 0) => { outer: for (let i = b.length - seq.length; i >= from; i--) { for (let k = 0; k < seq.length; k++) if (b[i + k] !== seq[k]) continue outer; return true; } return false; };
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return has([0x49, 0x45, 0x4e, 0x44], 8) ? null : { fatal: true, msg: cut + ' Save or download it again.' };
  if (b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP')
    return b.length >= 8 + (b[4] | b[5] << 8 | b[6] << 16 | b[7] << 24 >>> 0) ? null : { fatal: true, msg: cut + ' Save or download it again.' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return has([0xff, 0xd9], 2) ? null : { fatal: false, msg: cut + ' The bottom of the picture may be missing.' };
  return null;
}

/** Report an error to the status line, debug console and toast. */
function reportError(e, { quiet = false } = {}) {
  console.error(e);
  dbg('ERROR: ' + e.message, 'err');
  log(e.message, 'err');
  if (!quiet) toast('Error - see debug log');
}

// ── Live code generation ───────────────────────────
// Each mode regenerates its track code whenever its preview changes, so the preview and the code
// always belong together (there is no separate "Generate" step). Modes register a maker:
// CODE_MAKERS[mode] = async () => { ...emitCode(...) or showNoCode(...) }.
const CODE_MAKERS = {};
const codeGen = { timer: 0, wanted: 0, done: 0, chain: Promise.resolve() };
/** Regenerate the code of `mode` (if it is the current mode) after `delay` ms of quiet. */
function scheduleCode(mode = state.mode, delay = 200) {
  if (mode !== state.mode || !CODE_MAKERS[mode]) return;
  const ticket = ++codeGen.wanted;
  clearTimeout(codeGen.timer);
  codeGen.timer = setTimeout(() => {
    codeGen.chain = codeGen.chain.then(async () => {
      if (ticket === codeGen.wanted) {   // skip runs a newer change has made pointless
        // (no stale code left to copy when this one fails)
        // (a value the track can't be made from - e.g. too far apart - is said in the status line)
        try { await CODE_MAKERS[state.mode](); } catch (e) {
          const msg = tooBigForBrowser(e) ? 'Too big for the browser - try smaller values.' : e.message;
          showNoCode(msg); log(msg, 'err'); dbg('ERROR: ' + (e.stack || e.message), 'err');
        }
      }
      codeGen.done = Math.max(codeGen.done, ticket);
    });
  }, delay);
}
/** True once the code matches the latest change (tests wait for this). */
const codeIsCurrent = () => codeGen.done >= codeGen.wanted;
/** No code for the current input: clear the output and say why. */
function showNoCode(msg) {
  state.code = '';
  $('outputCode').textContent = 'The PolyTrack import code appears here - paste it into the game\'s Import dialog.';
  setStat('E', '-');
  log(msg);
}

// ── Stats bar ──────────────────────────────────────
function setStat(key, value, label) {
  $('s' + key).textContent = value ?? '-';
  if (label !== undefined) $('sl' + key).textContent = label;
}

// ── Form widgets ───────────────────────────────────
/**
 * Every <select class="seg-src"> is shown as a segmented control (or, with .seg-cards, as option
 * cards using the options' data-desc). The select stays the source of truth: buttons set its value
 * and fire "change", and outside changes to the select (code, tests) update the buttons.
 */
function initSegmented() {
  for (const sel of document.querySelectorAll('select.seg-src')) {
    const cards = sel.classList.contains('seg-cards');
    const box = document.createElement('div');
    box.className = 'seg' + (cards ? ' cards' : '');
    box.setAttribute('role', 'radiogroup');
    if (sel.getAttribute('aria-label')) box.setAttribute('aria-label', sel.getAttribute('aria-label'));
    const buttons = [...sel.options].map(opt => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      if (cards) b.innerHTML = '<strong></strong><small></small>';
      if (cards) { b.firstChild.textContent = opt.textContent; b.lastChild.textContent = opt.dataset.desc || ''; }
      else b.textContent = opt.textContent;
      b.addEventListener('click', () => {
        if (sel.value === opt.value) return;
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      box.appendChild(b);
      return b;
    });
    const sync = () => buttons.forEach((b, i) => { const on = sel.options[i].selected; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    sel.addEventListener('change', sync);
    sel._syncSeg = sync;
    sync();
    sel.classList.add('seg-ready');
    sel.after(box);
  }
}

/** An error from running out of room (array / Set / string / memory limits), not from a mistake. */
function tooBigForBrowser(e) {
  return e instanceof RangeError || /maximum size|array length|allocat|out of memory|string length/i.test(e && e.message || '');
}
// No size is refused: past these, a short warning says it may be slow
const BIG_WARNING = 'Big: may take a long time to build, or never load in the game.';
const BIG_TRACK_PARTS = 100000;   // parts in one track

// ── Mode switching ─────────────────────────────────
const MODES = {
  kml:   { info: 'KML circuit · 1:1 real-world scale', labels: { A: 'KML points', B: 'Road blocks', C: 'Checkpoints', D: 'Length' } },
  build: { info: 'Track builder · pieces end to end', labels: { A: 'Pieces', B: 'Blocks', C: 'Length', D: 'Height range' } },
  pixel: { info: 'Pixel art · image to blocks',      labels: { A: 'Filled pixels', B: 'Colours', C: 'Environment', D: 'Shown in' } },
  model: { info: '3D model · STL / 3MF / GLB / OBJ / PLY to blocks', labels: { A: 'Triangles', B: 'Blocks', C: 'Colours', D: 'Size (blocks)' } },
  edit:  { info: 'Track editor · a track code plus pictures and models', labels: { A: 'Track parts', B: 'Added parts', C: 'Pictures & models', D: 'Environment' } },
  tests: { info: 'Test tracks · driven by the bot in the real game, with replays', labels: { A: 'Tracks', B: 'Parts', C: 'Bot time', D: 'Made with' } },
};

function switchMode(mode) {
  state.mode = mode;
  for (const name of Object.keys(MODES)) {
    $('tab-' + name).classList.toggle('on', name === mode);
    $('tab-' + name).setAttribute('aria-pressed', name === mode);
    $('sb-' + name).hidden = name !== mode;
  }
  $('kmlWrap').hidden = mode !== 'kml';
  $('buildWrap').hidden = mode !== 'build';
  $('testsWrap').hidden = mode !== 'tests';
  $('editWrap').hidden = mode !== 'edit' || !EDIT.track;
  $('editEmpty').hidden = mode !== 'edit' || !!EDIT.track;
  showPixelView();
  showModelView();
  $('topInfo').textContent = MODES[mode].info;

  // Reset per-mode stats so values from another mode never linger
  for (const [key, label] of Object.entries(MODES[mode].labels)) setStat(key, '-', label);

  if (mode === 'kml') { refreshKMLStats(); redrawKML(); }
  if (mode === 'build') { refreshBuildStats(); drawBuild(); }
  if (mode === 'pixel') { refreshPixelStats(); drawPixelPreview(); }
  if (mode === 'model') refreshModelStats();
  if (mode === 'tests') renderTests();
  if (mode === 'edit') { editStats(); editDraw(); }
  scheduleCode(mode, 0);   // the output shows this mode's code
}

/** Pixel mode shows the picture once there is one, otherwise an empty state. */
function showPixelView() {
  const on = state.mode === 'pixel';
  $('pixPanel').hidden = !(on && state.pixels);
  $('pixEmpty').hidden = !(on && !state.pixels);
}

function redrawCanvases() {
  redrawKML();
  drawPixelPreview();
  redrawBuild();
  modelView.draw();
}
