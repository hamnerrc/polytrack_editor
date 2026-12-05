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

### 1. Finish the interrupted stress test (done)
- [x] Recover the stress script (now `tests/polytrack/stress.mjs`) and site-status tools (`tools/site-status/`).
- [x] KML stray points (e.g. `1,2` among Californian points): isolated far-away points are left out, with a
      warning naming them; paths over 100k blocks get a "the game may not load this" warning.
- [x] Antimeridian bugs: `toLocal` mirrored east/west, and `densify` (elevation sampling) put a point on the
      far side of the planet (2 km path → 889,750 blocks). Both use `lonDelta()` now.
- [x] KML stress stall: after a path with a few hundred elevation lookups, the next codes took ~45 s.
      Cause: Chrome stalls `new Response(stream).arrayBuffer()` after many fetches (page idle, CPU
      profile). `zlibCompress` now reads the CompressionStream directly. KML stress: 0 issues (32 cases).
- [ ] Known, minor: zigzag hairpins closer than a block (17 m) overlap by 24 tiles with elevation on.
- [x] Pixel section (`node stress.mjs pixel`, memory watchdog stops it below 12 % free): 18 findings, fixed:
      code briefly stale after a size change (now marked out of date at once), slider min 8 vs box min 4,
      unreadable files got a generic error (now a clear message, previous picture kept), offsets of 2e9
      made codes the game rejects (format holds up to 8,388,607: offsets now limited to ±1,000,000 and the
      encoder refuses such codes with a clear message). Transparent picture: "nothing to build" is right.
      Re-run: 0 issues.
- [x] Full re-run (`node stress.mjs`, all sections): 2 findings, both accepted: a 250,009-part build took
      23 s (threshold 20 s; ~0.1 ms per part, CPU shared with bot experiments) and one KML elevation case
      took 66 s (a single uncached open-elevation.com request; cached cases take 0.9 s).

### 2. Upright paintings past the view distance (done, live)
User: past the size where even fog-off can't show it, cap the distance and keep growing the painting;
the player may have to look around (spectator camera: `/`, drag to look), but it must always be drawn.
Decision (user, 2026-12-04): **keep the farthest corner within the 10 km view distance** (not just the
centre), so it is drawn wherever the player looks; the painting comes closer as it grows; max ~700 px.
- [x] `uprightLayout`: up to 366 unchanged (fits the screen; the far limit is a plane, so the face only
      needs to be inside it). Past that (`lookAround`): centre stays at the same screen spot, distance from
      D² + (W/2)² + (kD + H/2)² = 1980²; `tooBig` past ~699 (would need D < 12). Slider ticks: fog-on
      limit, fits-screen limit, drawable limit.
- [x] Found in the game: the start block hides the bottom of a look-around picture from the spawn camera.
      Players hold W for a second (moves the spectator camera 50 m forward, off the start; only brings
      every corner closer). The warning says so.
- [x] Game test `node run.mjs "looked around"`: size-450 frame picture, fog off, spectator camera turned to
      each corner square + centre; control shot from 800 m back must NOT show the corner. Last run: all
      drawn once W cleared the start (top corners at ~9.7 km look ~40/255 darker: block-texture speckle
      at 1 px per block, threshold 50); W hold now waits until the camera has moved 40 m.

### 3. Flat in-game pixel art: start high above the centre (done, live)
User: put the start block in the very centre, high in the sky, so switching to the spectator camera
(`/`) and looking down shows the whole picture (or as much as fits without going out of range).
- [x] New option "Start: Above the centre (default) / Beside it". `skyStartLayout`: camera height `view`
      where the picture fills a 70° FOV, 16:10 view (capped at 1980 units); start = view − 80 units
      (one second of Shift + C); hint explains the keys, warns about fog past ~1/3 fog.
- [x] In PolyTrack 0.6.3 the spectator camera's **C moves up and Z down** (reverse of the key settings'
      names) - measured. Speed 50 m/s, ×8 with Shift. Moves per drawn frame.
- [x] Game test `node run.mjs "start above the centre"`: real `/`, mouse drag, Shift + C: picture fills 92%
      of the view from the planned height, 696 px, colour error 0.2/255. All 10 pixel scenarios pass.

### 4. Test-driving bot: physics planner
User wants the bot "drastically improved". Decision (user, 2026-12-04): **physics planner**.
The game's car physics is a deterministic WASM simulation in `simulation_worker.bundle.js`
(messages Init / CreateCar / Verify / Update; `isRealtime: false` runs it as fast as possible).
- [x] `tests/polytrack/sim.mjs`: the game's simulation worker + physics engine (lib/polytrack_physics.js,
      polytrack_physics.wasm; cached in out/sim-cache) run in a Node `vm` context, patched in memory to
      expose its car functions. Fed the game's own Init / CreateCar messages, captured in the game page
      (`captureSim` in lib.mjs, hook on `Worker.prototype.postMessage`). ~15k physics frames/s (15x real
      time) with the stress test sharing the CPU. Car state = the game's decoder (4-byte car id first).
- [ ] Track geometry in world space: part mesh vertices rotated by the game's `io(rotation, axis)` and
      moved by grid x `partSize`; checkpoint / finish detector boxes the same way.
- [ ] Road-surface pathfinding: sample the upward-facing triangles on a 1 m grid (several levels for
      bridges), connect neighbours (small height steps), Dijkstra from the next checkpoint / finish with a
      cost that keeps away from edges (clearance). Gives a distance-to-go field and a path.
- [ ] Offline planner (Node): a tracking controller (pure pursuit along the path, steering servo on the
      state's `steering` value, speed profile) run in the sim; on a failure (fell, stuck, wrong way)
      rewind to a snapshot ~1.5 s earlier and lower the speed limit there; repeat until it finishes.
      Result: path + speed profile + recording.
- [ ] Real game: the worker posts every frame's state (with the keys it applied) to the page, so the
      page hook can read the exact car state; drive with the same tracking controller (keys via CDP,
      small viewport). Check the controller first in the sim with random input delays (20-150 ms).
      Determinism check: replay the real game's applied keys in Node, positions must match exactly.
- [ ] Replace `drive()` in `tests/polytrack/lib.mjs`; full suite `npm test` passes, including the twisty
      random tracks the old autopilot got stuck on.

### 5. Coloured 3D models from STL files (queued, after task 4)
User (2026-12-04): the user loads an STL file (with colour if it has any; "otherwise we will have to figure
something else out"), sets the length in blocks of the model's longest side, sees a 3D preview they can
rotate however they want in the world, then gets the track code built from blocks in matching colours.
- Colour in STL: only binary STL has it, in each triangle's 2 attribute bytes (VisCAM / SolidView: bit 15
  set = has colour, 5 bits each RGB; Materialise Magics: "COLOR=" + "MATERIAL=" in the header, bit 15
  meaning reversed). ASCII STL has none. Without colour: to decide then (e.g. one colour the user picks,
  or colouring by height / by face direction); maybe also read colour formats (OBJ+MTL, PLY, 3MF).
- Voxelise the (rotated, scaled) mesh into blocks; surface shell vs solid fill to decide (parts count:
  keep the RAM rule in mind, ≤ 50k parts for in-game tests).
- Colours: block colours as the game shows them (reuse the pixel-art palettes / measured colours).
- Tests in the real game like the pixel-art ones (screenshots from known camera positions).

### 6. Warn when much of a picture / model is in colours the game can't show well (queued)
User (2026-12-04): if a large share of the pixel art (or STL model) is in a colour that the available
block colours reproduce badly, tell the user it won't look as good; still let them build it.
- Measure per pixel the colour error after matching (the editor already matches in a perceptual space);
  warn when e.g. > 25 % of the filled pixels are off by more than a threshold, naming the colours
  (swatches) that are hard to make.

## Notes
- Test browsers block the game's server (`GAME_SERVERS` in lib.mjs: vps.kodub.com), so no test or bot
  run can submit times to the public leaderboards.
- Spectator camera (game 0.6.3): `/` toggles; starts at the car camera's position and direction;
  WASD / arrows fly, Z up, C down, Shift ×8 speed; drag with the mouse to look; 70° vertical FOV;
  draws up to 10 000 m (2000 block units) like every camera.
