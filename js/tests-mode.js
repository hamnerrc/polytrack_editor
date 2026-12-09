// "Test tracks" tab: the tracks the test suite builds with this site and the bot then drove in the real
// game (js/test-tracks-data.js, written by tests/polytrack/run.mjs). Each comes with a line to paste into
// the game's console: it saves the track as a custom track and the bot's run as your record on it, so the
// game's own Watch button plays it back.

const GAME_LINK = 'https://app-polytrack.kodub.com/0.6.3/';
const testsState = { sel: 0 };
const testTracks = () => (typeof TEST_TRACKS === 'undefined' ? [] : TEST_TRACKS);

/** "00:05.779" from physics frames (1 ms each), as the game shows times. */
function framesToTime(f) {
  const m = Math.floor(f / 60000), s = Math.floor(f / 1000) % 60, ms = f % 1000;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * One line for the game's console (F12) that saves these tracks as custom tracks and the bot's runs as the
 * player's records, then reloads the game. A record is the player's own: the game checks it against a hash
 * of the profile's token, worked out here in the game's page.
 */
function replayLine(list) {
  const items = list.filter(t => t.finished && t.recording).map(t => [t.name, t.code, t.id, t.frames, t.recording]);
  return `(async()=>{const P='polytrack_v5_prod_',s=parseInt(localStorage.getItem(P+'user_slot')||'0',10)||0,`
    + `u=JSON.parse(localStorage.getItem(P+'user_'+s)||'null');`
    + `if(!u||!u.token){alert('Start PolyTrack once (so it makes your profile), then paste this again.');return}`
    + `const h=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(u.token)))].map(b=>b.toString(16).padStart(2,'0')).join('');`
    + `for(const[n,c,i,f,r]of${JSON.stringify(items)}){`
    + `localStorage.setItem(P+'track_'+n,JSON.stringify({data:c,saveTime:Date.now()}));`
    + `localStorage.setItem(P+'record_'+s+'_default_'+i,JSON.stringify({uploadId:null,tokenHash:h,frames:f,recording:r}))}`
    + `location.reload()})()`;
}

async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`Copied ${what}`); }
  catch {
    // (the clipboard can be blocked, e.g. on file://: show it to copy by hand)
    const box = $('ttLineBox');
    box.hidden = false; box.value = text; box.focus(); box.select();
    toast('Select all and copy it from the box');
  }
}

function copyReplayLine(all) {
  const list = all ? testTracks() : [testTracks()[testsState.sel]].filter(Boolean);
  if (!list.some(t => t.finished && t.recording)) { toast('No run of the bot to copy'); return; }
  copyText(replayLine(list), all ? `the line for all ${list.filter(t => t.finished).length} tracks` : 'the line for this track');
}

function selectTestTrack(i) {
  testsState.sel = i;
  renderTests();
  scheduleCode('tests', 0);
}

function renderTests() {
  const list = testTracks(), t = list[testsState.sel];
  const done = list.filter(x => x.finished);
  $('ttCount').textContent = list.length;
  $('ttDone').textContent = `${done.length} / ${list.length}`;
  $('ttTotal').textContent = done.length ? framesToTime(done.reduce((s, x) => s + x.frames, 0)) : '-';
  const body = $('ttRows');
  body.textContent = '';
  list.forEach((x, i) => {
    const tr = document.createElement('tr');
    tr.className = i === testsState.sel ? 'on' : '';
    tr.tabIndex = 0;
    tr.onclick = () => selectTestTrack(i);
    tr.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTestTrack(i); } };
    for (const [v, cls] of [[i + 1, 'n'], [x.name, ''], [x.kind, 'muted'], [x.parts.toLocaleString(), 'num'],
      [x.finished ? x.time : 'did not finish', x.finished ? 'num' : 'bad'], [x.finished ? (x.respawns ? `${x.respawns} respawn${x.respawns > 1 ? 's' : ''}` : 'clean') : x.reason || '', 'muted']]) {
      const td = document.createElement('td');
      td.textContent = v; if (cls) td.className = cls;
      tr.append(td);
    }
    body.append(tr);
  });
  $('ttEmpty').hidden = list.length > 0;
  $('ttDetail').hidden = !t;
  if (!t) return;
  $('ttName').textContent = t.name;
  $('ttMeta').textContent = `${t.kind} · ${t.parts.toLocaleString()} parts · driven ${t.date}`;
  $('ttTime').textContent = t.finished ? `The bot finished in ${t.time}${t.respawns ? ` (respawned ${t.respawns}×)` : ''}.` : `The bot did not finish: ${t.reason || 'no reason given'}.`;
  $('ttCopyLine').disabled = !(t.finished && t.recording);
}

CODE_MAKERS.tests = async () => {
  const t = testTracks()[testsState.sel];
  if (!t) { showNoCode('No test tracks in this copy of the site.'); return; }
  state.code = t.code;
  $('outputCode').textContent = t.code;
  setStat('E', (t.code.length / 1024).toFixed(1) + ' KB');
  setStat('A', testTracks().length); setStat('B', t.parts.toLocaleString()); setStat('C', t.finished ? t.time : '-'); setStat('D', t.kind);
  log(`${t.name}: code ready - ${t.code.length.toLocaleString()} characters`, 'ok');
};

function initTests() {
  $('ttGame').href = GAME_LINK;
  $('ttGame').textContent = GAME_LINK.replace(/^https:\/\//, '').replace(/\/$/, '');
  renderTests();
}
