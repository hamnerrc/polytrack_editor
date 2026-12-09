// The bot's run from one game profile, pasted into a fresh profile with the site's replay line (js/tests-mode.js),
// must show under Custom tracks with the bot's time, and play to the finish with the game's own Watch button.
// node replay-probe.mjs [scenario file in out/, default builder-road-straight]
import fs from 'node:fs';
import path from 'node:path';
import { launch, openGame, importTrack, drive, gameClick, sleep, OUT } from './lib.mjs';
const src = fs.readFileSync(path.join(import.meta.dirname, '../../js/tests-mode.js'), 'utf8');
const { replayLine } = new Function('CODE_MAKERS', src + '\nreturn { replayLine };')({});
const code = fs.readFileSync(path.join(OUT, (process.argv[2] || 'builder-road-straight') + '.txt'), 'utf8').trim();
const browser = await launch();
const game = await openGame(browser);
const buttons = g => g.evaluate(() => [...document.querySelectorAll('#ui button')].filter(b => b.offsetParent !== null).map(b => (b.disabled ? '(off) ' : '') + b.innerText.trim().replace(/\s+/g, ' ')));
await importTrack(game, code);
const r = await drive(game, {});
console.log('drive:', r.finished, r.time);
const rec = await game.evaluate(code => {
  const t = window.__pt.Track.fromExportString(code), id = t.trackData.getId();
  const k = Object.keys(localStorage).find(k => k.startsWith('polytrack_v5_prod_record_') && k.endsWith('_' + id));
  const v = JSON.parse(localStorage.getItem(k));
  return { id, name: t.trackMetadata.name, frames: v.frames, recording: v.recording, key: k };
}, code);
console.log('record', rec.key, rec.frames, 'frames');
await game.close();
// a fresh profile: the game makes it on first start
const ctx = await browser.createBrowserContext();
const g2 = await openGame(ctx);
const line = replayLine([{ ...rec, code, finished: true }]);
console.log('line:', line.length, 'characters');
await g2.evaluate(line).catch(e => console.log('  (evaluate ended with the reload: ' + e.message.slice(0, 60) + ')'));
await sleep(3000);
await g2.waitForFunction(() => [...document.querySelectorAll('#ui button')].some(b => b.offsetParent && /^(Import|Play)$/.test(b.innerText.trim())), { timeout: 60000 }).catch(() => {});
console.log('stored:', await g2.evaluate(() => Object.keys(localStorage).filter(k => /record|track_/.test(k))));
// (a fresh profile's first Play may start the tutorial: leave it with Exit)
for (let i = 0; i < 8; i++) {
  const bs = await buttons(g2);
  console.log('  menu:', JSON.stringify(bs.slice(0, 8)));
  if (bs.some(b => /Custom tracks/.test(b))) break;
  if (bs.includes('Exit')) await gameClick(g2, 'Exit', { exact: true, wait: 1200 });
  else if (bs.includes('Play')) await gameClick(g2, 'Play', { exact: true, wait: 1200 });
  else if (bs.includes('Back')) await gameClick(g2, 'Back', { exact: true, wait: 1200 });
  else { await g2.keyboard.press('Escape'); await sleep(800); }
}
await gameClick(g2, 'Custom tracks', { wait: 1200 });
const list = await buttons(g2);
console.log('custom tracks:', list.filter(b => b.includes(rec.name)));
await gameClick(g2, rec.name, { wait: 1500 });
console.log('track screen:', (await buttons(g2)).filter(b => /Watch|Play/.test(b)));
await gameClick(g2, 'Watch', { exact: true, wait: 1500 });
const t0 = Date.now();
let st = null;
while (Date.now() - t0 < 60000) { st = await g2.evaluate(() => window.__bot.replay && { frames: window.__bot.replay.frames, finished: window.__bot.replay.finished, finishFrames: window.__bot.replay.finishFrames }); if (st?.finished) break; await sleep(500); }
console.log('replay car:', JSON.stringify(st), 'record frames', rec.frames);
await g2.screenshot({ path: path.join(OUT, 'replay-probe-watch.png') });
console.log(st?.finished && st.finishFrames === rec.frames ? 'REPLAY OK: the game played the bot\'s run to the finish at the same frame' : 'REPLAY NOT CONFIRMED');
await browser.close();
