// Shared helpers: browser launch, tool (editor) driving, real-game import / analysis / driving.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decodeCarState, createSim } from './sim.mjs';
import { buildSurface, plan, makeController, replay, locate, followRoute } from './bot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OUT = path.join(HERE, 'out');
export const GAME_URL = process.env.POLYTRACK_URL || 'https://app-polytrack.kodub.com/0.6.3/';
/** The game's online services (leaderboards, accounts): blocked in every test browser. */
export const GAME_SERVERS = ['*://vps.kodub.com/*', '*://*.vps.kodub.com/*'];
export const TOOL_URL = process.env.TOOL_URL || 'file://' + path.resolve(HERE, '../../index.html');
const CHROME = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(p => fs.existsSync(p));

export const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Metres per PolyTrack coordinate unit (game constant partSize). */
export const UNIT_M = 5;

export async function launch(extra = {}) {
  if (!CHROME) throw new Error('Chrome not found - set CHROME_PATH');
  fs.mkdirSync(OUT, { recursive: true });
  return puppeteer.launch({
    ...extra,
    executablePath: CHROME, headless: 'new',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
           '--window-size=1280,800', '--mute-audio', '--allow-file-access-from-files'],
    defaultViewport: { width: 1280, height: 800 },
  });
}

// ── Editor (the tool under test) ───────────────────────────────────────────
export async function openTool(browser) {
  const page = await browser.newPage();
  page.toolErrors = [];
  page.on('pageerror', e => page.toolErrors.push(e.message));
  page.on('dialog', d => d.accept());
  // Elevation API mock: scenario sets page.elevation = (eastM, northM) => metres
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (!req.url().includes('open-elevation.com')) return req.continue();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors });
    const { locations } = JSON.parse(req.postData());
    const results = locations.map(l => {
      const [e, n] = lonLatToMetres(l.longitude, l.latitude);
      return { latitude: l.latitude, longitude: l.longitude, elevation: page.elevation ? page.elevation(e, n) : 0 };
    });
    req.respond({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ results }) });
  });
  await page.goto(TOOL_URL, { waitUntil: 'load' });
  return page;
}

/** Set form fields by element id (inputs, selects, checkboxes), firing the events the UI listens for. */
export async function setFields(tool, fields) {
  await tool.evaluate(fields => {
    for (const [id, v] of Object.entries(fields)) {
      const el = document.getElementById(id);
      if (!el) throw new Error('no field #' + id);
      if (el.type === 'checkbox') { if (el.checked !== !!v) el.click(); }
      else {
        el.value = v;
        if (el.tagName === 'SELECT' && el.value !== String(v)) throw new Error(`#${id} has no option "${v}"`);   // a typo would leave it blank
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }, fields);
}

/** Click a visible button in the editor by its text. */
export async function toolClick(tool, text) {
  const ok = await tool.evaluate(text => {
    const b = [...document.querySelectorAll('button')].find(b => b.offsetParent !== null && b.textContent.trim().includes(text));
    if (!b) return false; b.click(); return true;
  }, text);
  if (!ok) throw new Error('editor button not found: ' + text);
}

/**
 * The track code for the editor's current state. The editor regenerates its code by itself after
 * every change; this asks for a fresh run, waits until the code is current and returns it
 * (or throws the editor's error message). `_label` is ignored (kept for older call sites).
 */
export async function generate(tool, _label) {
  await tool.evaluate(() => { document.getElementById('logBox').textContent = ''; scheduleCode(state.mode, 0); });
  await tool.waitForFunction(() => codeIsCurrent() && document.getElementById('logBox').textContent !== '', { timeout: 120000 });
  const r = await tool.evaluate(() => ({
    err: document.getElementById('logBox').querySelector('.err')?.textContent,
    msg: document.getElementById('logBox').textContent,
    code: state.code,
  }));
  if (r.err) throw new Error('editor error: ' + r.err);
  if (!r.code) throw new Error('editor made no code: ' + r.msg);
  return r.code;
}

// KML helpers - same spherical model as the editor (R = 6371 km)
const LAT0 = 37.42, LON0 = -122.08, M_PER_DEG = 6371000 * Math.PI / 180;
export function metresToLonLat(e, n) { return [LON0 + e / (M_PER_DEG * Math.cos(LAT0 * Math.PI / 180)), LAT0 + n / M_PER_DEG]; }
export function lonLatToMetres(lon, lat) { return [(lon - LON0) * M_PER_DEG * Math.cos(LAT0 * Math.PI / 180), (lat - LAT0) * M_PER_DEG]; }
/** Build a KML document from [east, north] metre offsets. */
export function kml(pointsM) {
  const coords = pointsM.map(([e, n]) => { const [lon, lat] = metresToLonLat(e, n); return `${lon.toFixed(8)},${lat.toFixed(8)},0`; }).join(' ');
  return `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>pin</name><Point><coordinates>${coords.split(' ')[0]}</coordinates></Point></Placemark><Placemark><LineString><coordinates>${coords}</coordinates></LineString></Placemark></Document></kml>`;
}

// ── Real game ──────────────────────────────────────────────────────────────
/**
 * Open the real, unmodified game. Internals are reached through its public webpack chunk global.
 * settings: the player's settings, e.g. { FogEnabled: 'false' } (stored the way the game stores
 * them; anything left out keeps the game's default).
 */
export async function openGame(browser, { settings } = {}) {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument((s, decodeSrc) => {
    if (s) localStorage.setItem('polytrack_v5_prod_settings', JSON.stringify(Object.entries(s)));
    else localStorage.removeItem('polytrack_v5_prod_settings');
    // Keep the messages the game sends its physics worker (for the bot's own copy of the simulation,
    // sim.mjs): Init (all part meshes, sent at startup) and the latest CreateCar (track + terrain, on Play)
    window.__simMsgs = {};
    // ...and read the player's car state the worker sends back on every physics frame (1 ms), with the
    // keys it applied on that frame: the bot drives on this, and replays the keys to check its own copy
    const decode = (0, eval)('(' + decodeSrc + ')');
    // touching: on how many of the last 500 frames the car's body touched something (as the planner counts)
    const bot = window.__bot = { carId: null, state: null, keys: new Uint8Array(1 << 21), frames: 0, touch: new Uint8Array(500), touching: 0,
      replayIds: new Set(), replay: null };   // (replay: the latest state of a car the game drives from a recording - Watch, ghosts)
    const listening = new WeakSet();
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, ...rest) {
      if (!listening.has(this)) {
        listening.add(this);
        this.addEventListener('message', e => {
          const d = e.data;
          if (!d || d.messageType !== 10 || !d.carStateBuffers) return;   // UpdateResult
          for (const b of d.carStateBuffers) {
            const u = new Uint8Array(b), id = u[0] | u[1] << 8 | u[2] << 16 | u[3] << 24;
            if (bot.replayIds.has(id)) { bot.replay = decode(u.subarray(4)); continue; }
            if (id !== bot.carId) continue;
            const st = decode(u.subarray(4));
            bot.state = st;
            if (st.frames >= 1 && st.frames <= bot.keys.length) bot.keys[st.frames - 1] = st.keys;
            const t = st.collisions > 0 ? 1 : 0, slot = st.frames % 500;
            bot.touching += t - bot.touch[slot]; bot.touch[slot] = t;
            bot.frames = Math.max(bot.frames, st.frames);
          }
        });
      }
      if (m && typeof m === 'object') {
        // cloned now: the game may transfer the buffers to the worker, which empties them here
        if (Array.isArray(m.trackParts)) window.__simMsgs.init = structuredClone(m);
        else if (m.carRecording != null && m.carId != null) { bot.replayIds.add(m.carId); bot.replay = null; }
        else if (typeof m.trackData === 'string' && m.mountainVertices && m.carRecording == null) {
          window.__simMsgs.create = structuredClone(m);
          bot.carId = m.carId; bot.state = null; bot.frames = 0; bot.keys.fill(0); bot.touch.fill(0); bot.touching = 0;
        }
      }
      return post.call(this, m, ...rest);
    };
  }, settings || null, decodeCarState.toString());
  page.on('pageerror', e => console.log('  [game pageerror]', e.message));
  // Never talk to the game's server: test runs (and the bot) must not submit times to the public
  // leaderboards or create accounts. Importing and playing tracks works offline.
  const cdp = await page.target().createCDPSession();
  await cdp.send('Network.enable');
  await cdp.send('Network.setBlockedURLs', { urls: GAME_SERVERS });
  // (one retry: loading the game occasionally stalls - seen once, the next try loaded in seconds)
  await page.goto(GAME_URL, { waitUntil: 'networkidle2', timeout: 120000 })
    .catch(e => { console.log('  (game did not load: ' + e.message + '; trying again)'); return page.goto(GAME_URL, { waitUntil: 'networkidle2', timeout: 120000 }); });
  const ok = await page.evaluate(() => {
    self.webpackChunk.push([[Symbol('probe')], {}, req => { window.__req = req; }]);
    const r = window.__req; if (!r) return 'no webpack require';
    // Locate modules by shape rather than by (minified) id, so this survives game updates
    const G = window.__pt = {};
    for (const id of Object.keys(r.m)) {
      let e; try { e = r(id); } catch { continue; }
      if (!e || typeof e !== 'object') continue;
      for (const [k, v] of Object.entries(e)) {
        if (typeof v === 'function' && v.fromExportString) G.Track = v;
        if (v && typeof v === 'object' && v.Plane === 25 && v[25] === 'Plane') G.names = v;
      }
      if (typeof e.Hw === 'function' && Array.isArray(e.bK)) G.partConfig = e.Hw;
      if (e.Pq0 && e.I9Y && !G.three) G.three = e;
    }
    if (!G.Track || !G.names || !G.partConfig || !G.three) return 'game internals not found: ' + Object.keys(G);
    // Remember every scene the game renders, so the car can be located while driving
    const O3D = Object.values(G.three).find(v => typeof v === 'function' && v.prototype &&
      ['updateMatrixWorld', 'traverse', 'lookAt', 'add', 'attach'].every(k => Object.prototype.hasOwnProperty.call(v.prototype, k)));
    G.scenes = new Set();
    const orig = O3D.prototype.updateMatrixWorld;
    O3D.prototype.updateMatrixWorld = function (f) { if (this.isScene) G.scenes.add(this); return orig.call(this, f); };
    // ...and which camera draws each of them (the game has several cameras): scene → { camera, target }
    G.renders = new Map();
    const origBR = O3D.prototype.onBeforeRender;
    O3D.prototype.onBeforeRender = function (renderer, scene, camera, target) {
      if (this.isScene) G.renders.set(this, { camera, target: target || null, frame: (G.frame = (G.frame || 0) + 1) });
      return origBR.apply(this, arguments);
    };
    return true;
  });
  if (ok !== true) throw new Error(ok);
  // a fresh page still loads its assets after the network goes quiet (and only while it is the
  // visible tab: background tabs get no animation frames): wait for the main menu
  await page.bringToFront();
  await page.waitForFunction(() => [...document.querySelectorAll('#ui button')].some(b => b.offsetParent && /^(Import|Play)$/.test(b.innerText.trim())), { timeout: 60000 }).catch(() => {});
  return page;
}

async function gameButtons(page) {
  return page.evaluate(() => [...document.querySelectorAll('#ui button')].filter(b => b.offsetParent !== null && !b.disabled).map(b => b.innerText.trim().replace(/\s+/g, ' ')));
}
export async function gameClick(page, text, { exact = false, wait = 700 } = {}) {
  const ok = await page.evaluate((text, exact) => {
    const b = [...document.querySelectorAll('#ui button')].filter(b => b.offsetParent !== null && !b.disabled)
      .find(b => { const t = b.innerText.trim().replace(/\s+/g, ' '); return exact ? t === text : t.includes(text); });
    if (!b) return false; b.click(); return true;
  }, text, exact);
  if (!ok) throw new Error(`game button "${text}" not found; visible: ${JSON.stringify(await gameButtons(page))}`);
  await sleep(wait);
}

/**
 * Decode a track code with the game's own importer and analyse it with the game's own part footprints.
 * Returns part counts, overlapping tiles, connectivity from the start, checkpoint orders, etc.
 */
export async function analyze(game, code) {
  return game.evaluate(code => {
    const { Track, partConfig, names } = window.__pt;
    const res = Track.fromExportString(code);
    if (!res) return { decoded: false };
    const t = res.trackData, parts = [], occ = new Map(), byName = {};
    let overlapTiles = 0; const overlapping = new Set();
    t.forEachPart((x, y, z, id, rot, axis, color, cp, start) => {
      const idx = parts.length;
      const tiles = [];
      partConfig(id).tiles.rotated(rot, axis).forEach((tx, ty, tz) => tiles.push([x + tx, y + ty, z + tz]));
      parts.push({ x, y, z, id, name: names[id], rot, axis, color, cp, start, tiles });
      byName[names[id]] = (byName[names[id]] || 0) + 1;
      for (const [a, b, c] of tiles) {
        const k = a + ',' + b + ',' + c;
        if (occ.has(k)) { overlapTiles++; overlapping.add(idx); overlapping.add(occ.get(k)); } else occ.set(k, idx);
      }
    });
    // Connectivity: parts are linked when their footprints touch side-by-side (allowing 1 tile of height change)
    const adj = parts.map(() => new Set());
    for (const [k, i] of occ) {
      const [a, b, c] = k.split(',').map(Number);
      for (const [da, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const db of [-1, 0, 1]) {
        const j = occ.get((a + da) + ',' + (b + db) + ',' + (c + dc));
        if (j !== undefined && j !== i) adj[i].add(j);
      }
    }
    const starts = parts.map((p, i) => p.start != null ? i : -1).filter(i => i >= 0);
    const seen = new Set(starts.slice(0, 1)); const queue = [...seen];
    while (queue.length) for (const j of adj[queue.pop()]) if (!seen.has(j)) { seen.add(j); queue.push(j); }
    const isFinish = p => /Finish/.test(p.name), isCp = p => p.cp != null;
    const unreachable = parts.filter((p, i) => !seen.has(i));
    // Solid coverage: fraction of the occupied bounding box (in tiles) that is actually occupied
    let mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
    for (const k of occ.keys()) k.split(',').map(Number).forEach((v, i) => { mn[i] = Math.min(mn[i], v); mx[i] = Math.max(mx[i], v); });
    const st = t.getStartTransform();
    const fwd = st ? new window.__pt.three.Pq0(0, 0, 1).applyQuaternion(st.quaternion) : null;
    return {
      decoded: true, name: res.trackMetadata.name, author: res.trackMetadata.author,
      nParts: parts.length, byName, overlapTiles, overlappingParts: overlapping.size,
      starts: starts.length, finishes: parts.filter(isFinish).length,
      checkpointOrders: parts.filter(isCp).map(p => p.cp).sort((a, b) => a - b),
      unreachable: unreachable.length,
      unreachableKey: unreachable.filter(p => isFinish(p) || isCp(p)).length,
      bboxTiles: mx.map((v, i) => v - mn[i] + 1), occupiedTiles: occ.size,
      startPart: starts.length ? (({ x, y, z, rot }) => ({ x, y, z, rot }))(parts[starts[0]]) : null,
      startForward: fwd ? [Math.round(fwd.x), Math.round(fwd.z)] : null,
      parts: parts.map(({ tiles, ...p }) => p),
    };
  }, code);
}

/** Import a track through the game's real "Import" dialog. Leaves the game on the track's detail screen. */
export async function importTrack(game, code) {
  await game.bringToFront();
  for (let i = 0; i < 5; i++) {
    const bs = await gameButtons(game);
    if (bs.includes('Import')) break;
    if (bs.includes('Exit')) await gameClick(game, 'Exit', { exact: true });
    else if (bs.includes('Back')) await gameClick(game, 'Back', { exact: true });
    else if (!bs.length && i === 1) { await game.keyboard.press('Escape'); await sleep(700); }   // e.g. still playing
    else if (!bs.length && i === 2) { await game.keyboard.press('Slash'); await sleep(700); }    // spectator camera hides the menus
    else await sleep(500);
  }
  await gameClick(game, 'Import', { exact: true });
  await game.evaluate(code => {
    const ta = document.querySelector('#ui textarea');
    ta.value = code; ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, code);
  await sleep(200);
  await gameClick(game, 'Import', { exact: true, wait: 1500 });
  const bs = await gameButtons(game);
  if (!bs.includes('Play')) await gameClick(game, 'Back', { exact: true }).catch(() => {});
  if (!bs.includes('Play')) throw new Error('game UI rejected the import; visible buttons: ' + JSON.stringify(bs.slice(0, 6)));
}


/**
 * Play the imported track in the real game and drive it.
 * route: [[xM, zM], ...] waypoints in game world metres - followed with a pure-pursuit autopilot.
 *        Without a route the car just holds the accelerator (straight tracks).
 * Resolves { finished, time, checkpoints, reason } - finished means the GAME registered a finish.
 */
/**
 * Drive the track that is loaded in the game (from its menu: presses Play) to the finish, with the
 * physics-planning bot (bot.mjs): it plans a run in its own copy of the game's physics, then drives the
 * real game with real key presses, steering by the car state the game's physics sends every frame.
 * Afterwards it replays the keys the game applied in its copy: the finish frame must match exactly.
 * → { finished, reason, time, checkpoints, lastPos, plan: { attempts, zones, ms, simTime }, resets, sameAsSim }
 */
export async function drive(game, { route = null, timeoutMs = null, shot = null, log = () => {} } = {}) {
  await game.evaluate(() => window.__pt.scenes.clear());   // forget scenes of previous tracks
  // A small window keeps the (software-rendered) game at a usable frame rate while the bot drives
  const fullView = game.viewport();
  await game.setViewport({ width: 400, height: 250 });
  await gameClick(game, 'Play', { wait: 2500 });
  const result = {};
  try {
    // 1. plan in the simulation (the car waits at the start meanwhile)
    const cap = await captureSim(game);
    if (!cap.init || !cap.create) throw new Error('did not see the game set up its physics for this track');
    const t0 = Date.now();
    const sim = await botSim(cap.init);
    const surf = buildSurface(sim, cap.init, cap.create);
    if (route) followRoute(surf, route);
    const planned = plan(sim, cap.create, surf, { log });
    result.plan = { attempts: planned.attempts, zones: planned.zones.length, ms: Date.now() - t0, simTime: planned.finishFrames };
    if (!planned.finished) return Object.assign(result, { finished: false, reason: 'no way to the finish found in the simulation: ' + planned.reason });
    // 2. drive the real game with the same controller and the slow zones the plan needed
    const ctl = makeController(surf, { zones: planned.zones });
    const KEY = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
    const held = { up: false, down: false, left: false, right: false };
    const set = async (k, on) => { if (held[k] !== on) { held[k] = on; await (on ? game.keyboard.down(KEY[k]) : game.keyboard.up(KEY[k])); } };
    const limit = timeoutMs ?? (60000 + planned.finishFrames * 3);
    const tStart = Date.now();
    let kAt = Date.now(), s = null, best = Infinity, bestK = -1, bestAt = Date.now(), offRoad = null, resets = 0, lastFrames = -1;
    const sent = [];   // [physics frame when decided, keys]: to measure how late key presses reach the physics
    for (;;) {
      s = await game.evaluate(() => window.__bot.state && { ...window.__bot.state, touching: window.__bot.touching });
      if (s?.finished) break;
      if (Date.now() - tStart > limit) { result.reason = 'out of time'; break; }
      if (!s) { await set('up', true); await sleep(20); continue; }
      const c = ctl.decide(s), info = c.info;
      const want = (c.up ? 1 : 0) | (c.right ? 2 : 0) | (c.down ? 4 : 0) | (c.left ? 8 : 0);
      if (!sent.length || sent[sent.length - 1][1] !== want) sent.push([s.frames, want]);
      for (const k of Object.keys(KEY)) await set(k, !!c[k]);
      // progress, and recovery the way a player would: respawn at the last checkpoint (R)
      if (info.k !== bestK) { bestK = info.k; best = Infinity; bestAt = Date.now(); kAt = Date.now(); }
      if (!info.inGate && isFinite(info.dist) && (info.dist < best - 2 || Date.now() - kAt < 2000)) { best = info.dist; bestAt = Date.now(); }
      const off = s.wheelsOnGround > 0 && locate(surf, s.position.x, s.position.y, s.position.z) < 0;
      offRoad = off ? (offRoad ?? Date.now()) : null;
      const why = offRoad && Date.now() - offRoad > 400 ? 'left the road' : Date.now() - bestAt > 8000 ? 'stuck'
        : s.position.y < surf.minY - 8 ? 'fell' : s.touching > 250 ? 'caught on a barrier' : null;
      if (why) {
        if (++resets > 5) { result.reason = `${why} (after 5 respawns)`; break; }
        log(`    real game: ${why} at ${[s.position.x, s.position.y, s.position.z].map(v => v.toFixed(0))} (${Math.round(s.speedKmh)} km/h, wheels on the ground ${s.wheelsOnGround}, touching ${s.touching}/500 frames), respawning (R) and slowing down there`);
        ctl.zones.push({ x: s.position.x, z: s.position.z, r: 40, f: 0.6 });
        for (const k of Object.keys(KEY)) await set(k, false);
        await game.keyboard.press('KeyR'); await sleep(600);
        best = Infinity; bestAt = Date.now(); offRoad = null;
        await game.evaluate(() => { window.__bot.touch.fill(0); window.__bot.touching = 0; });
      }
      lastFrames = s.frames;
      await sleep(15);
    }
    for (const k of Object.keys(KEY)) await set(k, false);
    result.resets = resets;
    if (s?.finished) {
      // the game's own finish screen
      const ui = await game.waitForFunction(() => /PERSONAL BEST|try again and improve/i.test(document.getElementById('ui').innerText), { timeout: 8000, polling: 200 }).then(() => true).catch(() => false);
      result.finished = ui;
      if (!ui) result.reason = 'the physics reported the finish but the game showed no finish screen';
      // 3. same physics? replay the keys the game applied, in the bot's copy
      const keys = await game.evaluate(n => Array.from(window.__bot.keys.subarray(0, n)), s.finishFrames);
      const r = replay(sim, cap.create, Uint8Array.from(keys));
      // input delay: frames from deciding a change to the physics applying it
      const lat = [];
      for (const [f, want] of sent) { let g = f; while (g < keys.length && keys[g] !== want) g++; if (g < keys.length && g - f < 2000) lat.push(g - f); }
      lat.sort((a, b) => a - b);
      if (lat.length) result.inputDelayMs = { median: lat[lat.length >> 1], p90: lat[Math.floor(lat.length * 0.9)], max: lat[lat.length - 1], n: lat.length };
      result.sameAsSim = r.finished && r.finishFrames === s.finishFrames;
      if (!result.sameAsSim) result.simMismatch = `replaying the game's keys in the simulation: ${r.finished ? 'finished at frame ' + r.finishFrames : 'did not finish'}, the game finished at frame ${s.finishFrames}`;
    } else result.finished = false;
    result.frames = s?.finishFrames ?? s?.frames;
    result.checkpoints = s ? `${s.nextCheckpointIndex}/${surf.cpOrders.length}` : '-';
    if (s?.position) result.lastPos = [s.position.x, s.position.y, s.position.z].map(v => Math.round(v));
  } finally {
    const ui = await game.evaluate(() => document.getElementById('ui').innerText.replace(/\s+/g, ' ')).catch(() => '');
    result.time = (ui.match(/(\d\d:\d\d\.\d{3})/) || [])[1];
    await game.setViewport(fullView); await sleep(300);
    if (shot) await game.screenshot({ path: path.join(OUT, shot) });
  }
  return result;
}

/** One copy of the game's physics per test process (set up from the game's Init message). */
let botSimCache = null;
async function botSim(init) {
  const key = init.trackParts.length + ':' + JSON.stringify(init.carMassOffset);
  if (botSimCache?.key !== key) botSimCache = { key, sim: await createSim(init) };
  return botSimCache.sim;
}

/**
 * The messages the game sent its physics worker, for sim.mjs: { init, create } (typed arrays as
 * { $f32: base64 }; revive with sim.mjs revive()). `create` is the last track played.
 */
export async function captureSim(game) {
  return game.evaluate(() => {
    const enc = v => {
      if (v instanceof Float32Array) { let s = ''; const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength); for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return { $f32: btoa(s) }; }
      if (ArrayBuffer.isView(v)) throw new Error('unexpected typed array in a simulation message');
      if (Array.isArray(v)) return v.map(enc);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)]));
      return v;
    };
    const m = window.__simMsgs || {};
    return { init: m.init ? enc(m.init) : null, create: m.create ? enc(m.create) : null };
  });
}

export async function screenshot(page, name) { await page.screenshot({ path: path.join(OUT, name) }); }

// ── The camera the player sees through ─────────────────────────────────────
/** The camera that last drew a scene to the screen (the game keeps several): matrices, position, far plane. */
/** Wait until the game has drawn a frame to the screen since its renders were last cleared (a big track takes a while). */
export async function waitScreenRender(game, timeout = 60000) {
  await game.waitForFunction(() => [...window.__pt.renders.values()].some(r => !r.target), { timeout, polling: 200 });
}
export async function screenCamera(game) {
  await waitScreenRender(game);
  return game.evaluate(() => {
    const c = [...window.__pt.renders.values()].filter(r => !r.target).sort((a, b) => b.frame - a.frame)[0].camera;
    c.updateMatrixWorld();
    const m = c.matrixWorld.elements;
    return { id: c.uuid, w: innerWidth, h: innerHeight, view: [...c.matrixWorldInverse.elements], proj: [...c.projectionMatrix.elements],
      pos: [m[12], m[13], m[14]], fwd: [-m[8], -m[9], -m[10]], far: c.far, fov: c.fov };
  });
}
/** [screen x, screen y, depth along the view] of a world point (metres) seen by a screenCamera() result. */
export function project(cam, [x, y, z]) {
  const mul = (m, v) => [0, 1, 2, 3].map(i => m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2] + m[12 + i] * v[3]);
  const v = mul(cam.view, [x, y, z, 1]), c = mul(cam.proj, v);
  return [(c[0] / c[3] + 1) / 2 * cam.w, (1 - c[1] / c[3]) / 2 * cam.h, -v[2]];
}
/** Switch the spectator camera off again ("/"), back to the car's camera and the game's buttons. */
export async function leaveSpectator(game) {
  await game.keyboard.press('Slash');
  await game.waitForFunction(() => [...document.querySelectorAll('#ui button')].some(b => b.offsetParent), { timeout: 10000, polling: 200 }).catch(() => {});
}
/** While playing: switch to the game's spectator camera with the "/" key, as a player does. */
export async function toggleSpectator(game) {
  const before = (await screenCamera(game)).id;
  await game.keyboard.press('Slash');
  await game.waitForFunction(id => [...window.__pt.renders.values()].filter(r => !r.target).sort((a, b) => b.frame - a.frame)[0].camera.uuid !== id,
    { timeout: 10000, polling: 100 }, before).catch(() => { throw new Error('the spectator camera did not switch on ("/")'); });
  await sleep(300);
}
/** Screenshot with the HUD hidden; returns the decoded image and the camera that drew it (once it holds still). */
export async function cleanShot(game, file) {
  await game.evaluate(() => { document.getElementById('ui').style.visibility = 'hidden'; });
  let cam;
  for (let tries = 0; tries < 8; tries++) {
    const before = await screenCamera(game);
    await sleep(300);
    await game.screenshot({ path: file });
    cam = await screenCamera(game);
    if (cam.view.every((v, i) => Math.abs(v - before.view[i]) < 1e-4)) break;
  }
  await game.evaluate(() => { document.getElementById('ui').style.visibility = ''; });
  return { img: decodePng(fs.readFileSync(file)), cam };
}

// ── Looking at a track from above ──────────────────────────────────────────
/**
 * Start playing the imported track, park the game's camera straight above (cxM, czM) metres looking
 * down (north / -Z at the top of the screen), hide the HUD and take a screenshot.
 * Returns { img, toScreen(xM, zM) → [px, py] } for sampling on-screen colours.
 */
export async function topDownShot(game, { cxM, czM, heightM = 420, file }) {
  await game.evaluate(() => window.__pt.scenes.clear());
  await gameClick(game, 'Play', { wait: 3000 });
  const view = await game.evaluate((cx, cz, H) => {
    const cams = [];
    for (const s of window.__pt.scenes) s.traverse(o => { if (o.isPerspectiveCamera) cams.push(o); });
    for (const c of cams) {
      const orig = Object.getPrototypeOf(c).updateMatrixWorld;
      c.updateMatrixWorld = function (f) {
        this.position.set(cx, H, cz); this.up.set(0, 0, -1); this.lookAt(cx, 0, cz);
        this.updateMatrix(); return orig.call(this, f);
      };
    }
    document.getElementById('ui').style.visibility = 'hidden';
    const w = innerWidth, h = innerHeight;
    return new Promise(res => setTimeout(() => res({ w, h, pxPerM: (h / 2) / (H * Math.tan(cams[cams.length - 1].fov * Math.PI / 360)) }), 1500));
  }, cxM, czM, heightM);
  const shot = path.join(OUT, file);
  await game.screenshot({ path: shot });
  await game.evaluate(() => { document.getElementById('ui').style.visibility = ''; });
  return {
    img: decodePng(fs.readFileSync(shot)),
    toScreen: (xM, zM) => [view.w / 2 + (xM - cxM) * view.pxPerM, view.h / 2 + (zM - czM) * view.pxPerM],
  };
}

export function decodePng(buf) {   // minimal 8-bit RGB/RGBA PNG decoder (screenshots only)
  let pos = 8, w, h, ctype; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('ascii', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ctype = data[9]; }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const bpp = ctype === 6 ? 4 : 3, raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  return { w, h, at: (x, y) => [...px.subarray((y * w + x) * bpp, (y * w + x) * bpp + 3)] };
}
export function samplePixels(img, x, y, r) {   // median colour (ignores thin seams between blocks) + spread
  const ch = [[], [], []];
  // (x, y) in continuous screen coordinates: pixel i covers [i, i + 1)
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) img.at(Math.floor(x) + i, Math.floor(y) + j).forEach((v, k) => ch[k].push(v));
  for (const c of ch) c.sort((a, b) => a - b);
  const n = ch[0].length;
  return { rgb: ch.map(c => c[n >> 1]), spread: Math.max(...ch.map(c => c[Math.floor(n * 0.9)] - c[Math.floor(n * 0.1)])) };
}


/** The map preview exactly as the game draws it for this track code: { w, h, data: RGBA[] }. */
export async function gameThumbnail(game, code) {
  return game.evaluate(code => {
    const c = window.__pt.Track.fromExportString(code).trackData.createThumbnail();
    return { w: c.width, h: c.height, data: [...c.getContext('2d').getImageData(0, 0, c.width, c.height).data] };
  }, code);
}
