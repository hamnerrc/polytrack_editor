# Work plan

Read this first when resuming (after a crash, a new session, or a context reset).
Keep it current: tick tasks off, add notes about anything half-done **before** starting long runs.

## Resuming after a crash: checklist

1. `git status` / `git log --oneline -15`: uncommitted work is what was in progress; compare with the
   "In progress" task below.
2. Restart the site-status loop (it dies with the session):
   `zsh tools/site-status/loop.sh` in the background, then
   `python3 tools/site-status/set.py <minutes> "<message>"` with an honest new estimate.
3. Re-run whatever check was running (each task notes its command), then carry on with the task.
4. Scratch files in `/private/tmp/...` are wiped by a reboot: anything worth keeping lives in the repo.

## Standing rules

- Push each finished, tested change to `main` right away (it is the live site:
  https://hamnerrc.github.io/polytrack_editor/), then update the forecast with `tools/site-status/set.py`.
- Never push half-finished or failing work.
- Don't commit `docs/` (holds the user's own screenshot).
- This Mac has 8 GB of RAM and renders the game in software. The crash on 2026-12-04 happened while a
  262k-block pixel track was loaded into the game. Keep in-game imports to **≤ 50k parts** and one game
  browser at a time; check bigger codes with the game's decoder only (`Track.fromExportString`), no rendering.

## Tasks

### Done (2026-12-04, before the crash)
- Map-preview pixel art with the fewest parts (Worker planner, proven lower bound), new UI, site-status box,
  code generated together with the preview, scrollable pixel preview.
- Upright paintings, fog-off sizes up to 366.
- Stress test of Track Builder and KML; recipe parser fixes.

### 1. Finish the interrupted stress test (in progress)
- [x] Recover the stress script (now `tests/polytrack/stress.mjs`) and site-status tools (`tools/site-status/`).
- [ ] KML with a stray far-away point (e.g. `1,2` next to California) makes a 13,000 km, ~570k-part track
      (1 MB code). Warn about / ignore stray points so a typo doesn't make a giant track.
- [ ] Run the pixel section: `cd tests/polytrack && node stress.mjs pixel` (keep sizes within the RAM rule).
- [ ] Fix whatever it finds, push, re-run `node stress.mjs` (all sections).

### 2. Upright paintings past the view distance
User: past the size where even fog-off can't show it, cap the distance and keep growing the painting;
the player may have to look around (spectator camera: `/`, drag to look), but it must always be drawn.
Decision (user, 2026-12-04): **keep the farthest corner within the 10 km view distance** (not just the
centre), so it is drawn wherever the player looks; the painting comes closer as it grows; max ~700 px.
- [ ] `uprightLayout`: past the fit-the-screen distance, D = sqrt(far² − R²) (R = farthest corner offset),
      picture centred on the camera; slider max where D reaches ~0; warnings explain looking around.
- [ ] Game test: a size ~500 painting, fog off, spectator camera turned to the corners: all drawn.

### 3. Flat in-game pixel art: start high above the centre
User: put the start block in the very centre, high in the sky, so switching to the spectator camera
(`/`) and looking down shows the whole picture (or as much as fits without going out of range).
- [ ] Start height from the picture size, 70° vertical FOV, 16:10 screen; capped below the 10 km view
      distance with headroom (the start platform hides the middle: rise a little with Z).
- [ ] Option to keep the old start beside the picture (to drive on it). Fog warning like upright.
- [ ] Game test: spectator camera from the spawn, looking straight down, sees the picture.

### 4. Test-driving bot: physics planner
User wants the bot "drastically improved". Decision (user, 2026-12-04): **physics planner**.
The game's car physics is a deterministic WASM simulation in `simulation_worker.bundle.js`
(messages Init / CreateCar / Verify / Update; `isRealtime: false` runs it as fast as possible).
- [ ] Run the game's simulation worker ourselves (from the game page) and step a car with any inputs,
      reading its state (position, speed, checkpoints, finished).
- [ ] Pathfinding over the track's real road surface (from the game's part geometry) to the next
      checkpoint / finish: a distance field that guides the search.
- [ ] Planner: search over input sequences in the simulation (beam search / MPC), with recovery.
- [ ] Confirm in the real game: play the planned inputs (closed loop, re-planning from the real car's
      state) until the game registers the finish.
- [ ] Replace `drive()` in `tests/polytrack/lib.mjs`; full suite `npm test` passes, including the twisty
      random tracks the old autopilot got stuck on.

## Notes
- Spectator camera (game 0.6.3): `/` toggles; starts at the car camera's position and direction;
  WASD / arrows fly, Z up, C down, Shift ×8 speed; drag with the mouse to look; 70° vertical FOV;
  draws up to 10 000 m (2000 block units) like every camera.
