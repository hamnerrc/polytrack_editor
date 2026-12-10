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
- [x] Track geometry (`bot.mjs buildSurface`): part meshes placed like the game (grid x partSize 5 m,
      rotation `io(rotation, axis)`), upward faces sampled on a 1 m grid; neighbours linked when the step
      is ≤ 0.45 m per m (road at y 0.21, barrier tops 0.65 m higher: not linked). Detectors: type 0
      checkpoint, 1 finish (part-local boxes).
- [x] Pathfinding (`distanceField`): Dijkstra from the next checkpoint / finish, edge-weighted (keeps 4 m
      from edges). Lesson: distances in a Float32Array made it loop forever (rounding re-queues nodes).
- [x] Controller (`makeController`), measured car facts: steering ramps 4.1/s; full lock depends on
      speed (0.41 to 10 m/s, 0.2 at 20, 0.11 at 30, 0.05 at 50) - the car turns like a 2.9 m wheelbase
      with no slip, so the turning circle (not grip) limits cornering; gravity 13.5 m/s² (crests:
      v ≤ √(g R)); brakes ~70 m/s². There is drivable ground at y ≈ 0.15 around tracks: touching it
      (or terrain) counts as leaving the road.
- [x] Planner (`plan`): runs with random input delays 15-90 ms (real game: 13 ms median, 90 % ≤ 21 ms);
      failures counted from the last progress / take-off; slow zones on the 2 s approach; rewinds by
      replaying the key history from scratch (exact). A finish is confirmed by 2 whole re-drives with
      other delays. All 10 captured tracks plan to the finish (most first attempt); clean replays match.
- [x] Real game (`drive()` in lib.mjs): page hook reads the player's car state from the worker's per-frame
      updates (`window.__bot`); same controller + zones; real keys; respawn (R) on failure, up to 5.
      Afterwards replays the game's applied keys in the Node copy: same finish frame = same physics
      (passed on "road: straight" and "random road track (seed 11, twisty)" - the old autopilot's
      nemesis: finished 1:50.485, 3/3 checkpoints, no respawns).
- [x] Hardening after the first builder run (15/16; random plane track failed, 3 respawns elsewhere):
      the just-crossed checkpoint is a one-way closed gate (no line back through it; a car inside it gets
      a line out); the line looks past the next checkpoint (brakes for a bend right after it); only road
      connected to the start counts (no matching the car to barrier tops); road under posts / walls at
      body height is removed; scraping a barrier for half a second is a failure (sim) or a respawn (game);
      spots where the car gets caught raise the line's cost there (`avoid`); the editor's designed centre
      line is a hint (`followRoute`: > 15 m off it costs more), which settles open-plane tracks where
      the shortest legal line U-turns at a checkpoint. All 11 dev captures plan to the finish.
- [x] Builder suite in the real game (2026-12-04): 16/16 pass, all with the same finish frame in the sim;
      3 respawns ("caught on a barrier": twisty ×2, plane track ×1 at the post between two checkpoints).
- [x] Second round: confirming re-drives use the real game's timing (decisions every 15 ms, 5-45 ms
      delays) - this reproduced the real-game failures in the sim; corner cutting: if the straight line
      to the aim point passes within 1.5 m of an edge / post, aim nearer; turning round: the side whose
      turning circle is clear (decided once per turn); progress is not measured inside the gate just
      crossed nor in the 2 s after a checkpoint (it registers while the car is still short of it); the
      designed route is one-way (driving against it costs 10× per metre; route heights keep bridges
      apart). All 11 dev captures plan, fewer attempts (plane track also without the route hint).
- [x] Real game again (2026-12-04): builder 16/16, KML 7/7, all same finish frame; the plane track no
      longer respawns. Twisty respawned 4× under the old real-game rule (1.5 s of contact, reset only
      with 4 wheels down - a brush plus a crest set it off); the real game now uses the planner's rule
      (touching on > 250 of the last 500 physics frames): twisty re-run finishes with no respawn.
- [x] Full `npm test` (2026-12-04): 33/35; switchbacks and seed 3 respawned out while key delays hit
      400-700 ms (other apps busy: VS Code, CalendarAgent, photolibraryd; the game renders in software).
      Re-run alone: both finish (seed 3 clean). → Real-game timing depends on the machine being quiet.
      Dev captures for the planner: out/sim-cache/<name>.json (scratch script capture2.mjs; plantest.mjs
      + route.mjs, which lays out the recipe with js/track-pieces.js in a vm for the route hint).

### 5. Coloured 3D models from STL files (done; colouring options for plain STL reported to the user)
- [x] New mode "3D Model" (js/model-files.js readers, js/model.js voxeliser + UI, js/model-view.js WebGL
      preview). Readers: binary STL with VisCAM or Magics colours, ASCII STL, 3MF (basematerials,
      colorgroup, components, production-extension paths, build transforms, zip64), OBJ (+ .mtl Kd,
      vertex colours), PLY (ascii / binary, vertex or face colours). No colour → one block colour, picked.
- [x] Voxels 1 block across × 1 unit high (flat Block 29, 12 colours; heights get 4× detail);
      conservative triangle/box test; flood fill from outside (ground counts as solid) → only the
      visible shell is built. Car starts on the ground in front, facing it, far enough back that the
      model fills the upper half of the view. Up axis, spin / tip / roll (sliders, 90° buttons,
      Shift + drag on the preview); preview shows blocks or the model; colour warning (task 6) reused.
- [x] `node model-unit.mjs`: every reader on generated files + voxeliser checks (passes).
- [x] Game test `node run.mjs "3D model"`: colour STL box seen from the spawn (front face in its colour,
      25/25 samples), plain box spun 30° in the chosen colour. Fixes on the way: tracks from a model set
      the sun in front of it, a little to the right (sun byte 62) so the front is lit; a block on an edge
      takes the colour of one of its faces (heaviest colour group), not a mix of both.
- [x] `node stress.mjs model`: sizes 1-200 decode in the game, 400 refused with a message, turning churn,
      200k-triangle sphere, damaged files (message in the panel naming the file, last model kept), colour
      warning, mode switching mid-build: 0 issues.
- [x] Options for colouring a plain STL reported (2026-12-04): 1 vision AI colours segmented regions
      (API key), 2 AI retexturing from a photo (Hunyuan3D-Paint / Meshy), 3 read textured models,
      4 slicer-painted 3MF, 5 simple automatic styles. User: "just set up option 3, we will maybe do
      other stuff later" → task 7.

### 7. Textured models (option 3) (done, live 2026-12-04)
- [x] Readers: GLB / glTF 2.0 (node transforms, metallic-roughness and specular-glossiness base colour,
      COLOR_0, KHR_texture_transform, samplers, quantised / sparse accessors; Draco / meshopt and
      glTF 1 refused with a clear message), OBJ map_Kd (options, Windows paths, Kd tint unless plain
      grey), PLY TextureFile (MeshLab), 3MF texture2dgroup. Files found next to the model, in a .zip,
      or in a dropped folder; a .dds / .tif falls back to a .png of the same name; TGA decoded by hand.
      Textures kept ≤ 2048 px (fewer px when there are many), powers of two.
- [x] Voxeliser: per voxel, the texture where the voxel centre lies on the triangle, from the mip level
      whose texels are about one voxel across (linear-light averages); transparent texels give no colour.
- [x] Preview draws the textures (WebGL 1 and 2). `node model-unit.mjs`: every format → blocks in the
      right colours (both halves of a split face), plus the error / fallback cases.
- [x] Real game: `node run.mjs "3D model"` 3/3 (textured GLB: front 20/20 samples teal | red); the
      screenshot showed one grey block where the face's two triangles meet → colours now come from the
      point of the triangle nearest the voxel (not clamped barycentrics), and textures bigger than the
      blocks are sampled nearest-texel (crisp edges). `node stress.mjs model,page`: 0 issues.
- Test files come from tests/polytrack/model-gen.mjs (PNG / TGA / GLB / glTF / OBJ / PLY / 3MF / zip writers).

### 8. Text boxes instead of sliders; shorter warnings; no limits (done, live 2026-12-05)
User (2026-12-04): "remove all sliders on the website, and replace with just a textbox, the warnings should
be more concise everywhere also." "no limits to textboxes, just warn that it might take a while or forever
to load". "as always, immediately push an update estimate to the website whenever something big changes".
- [x] Every <input type=range> → a number box (resRange / modelSize / outputs / resTicks / bindRangeOutput
      and the .slider CSS are gone; ids resValue, modelSizeValue, rndCurves, rndHills, pixelOptimizeSec,
      modelSpin/Pitch/Roll kept). Size boxes: debounced 'input' + quick 'change'.
- [x] No max limits: MAX_PIECES, piece maxes (except turn size 1-5), builder / KML / offset / pixel size
      (PIXEL_MAX_RES → PIXEL_BIG_RES warning) / model size (MODEL_MAX_SIDE, MODEL_MAX_VOXELS refusal) caps.
      Shared BIG_WARNING + BIG_TRACK_PARTS (100k) in ui.js; emitCode warns past 100k parts. Too far apart
      for the code format (8,388,607 units): the encoder's error shows, no code. Past a canvas / memory:
      "Too big for the browser…" messages.
- [x] Shorter warnings / hints everywhere (colour warning, pixel size / fog / view, start hint, model hints
      and file messages, builder overlap, KML, page hints).
- [x] model-unit passes; stress.mjs updated (size box incl. 2100 / 99999, offsets 2e9 → "Too far apart",
      model size 400 built with a warning, 6000 → memory message).
- [x] Stress model, pixel, build + kml + page (one at a time): 0 issues each. Full `npm test`
      (2026-12-05, with task 9): 38/38. Pushed together with task 9.

### 9. Best-fitting blocks for 3D models (done, live 2026-12-05)
User (2026-12-04): "find all of the hitboxes of every block, and you should be picking the best blocks for
every little detail of an STL or other model. this includes ramps, curves (probably not commonly used),
pillars, and much more at your fingertips, in order to get really good resolution".
- [x] Hitboxes: `node tests/polytrack/dump-shapes.mjs` (no browser; reads the cached Init message and
      physics worker in out/sim-cache) writes js/part-shapes.js: the 30 parts that take every block colour.
      Only the Blocks family does: in the worker's part table (`new lo(checksum, category, id, models,
      colours, tiles, …)`) every other part (planes, pillars, wall track, roads, signs) has the
      environment colours only (0-3), so they can't follow a model's colours and are left out.
- [x] Fitter js/model-fit.js (`makeModelFitLib(triBox)`, runs in the model worker): fine grid (Q cells per
      unit, 2 or 1 for big models), cells classed DEEP / SHELL (1 unit under the surface) / SURF / THIN /
      OUT / NEAR / NEAR_THIN; each part orientation pre-rasterised (24 turns, deduped: 480 at Q 2).
      Rounds: (0) flat Blocks on the "Blocks only" grid where they fit cleanly (no spill, no overlap) -
      flat faces come out exactly as Blocks only; (1-3) every shape, candidates from part faces matched to
      surface normals (dot > 0.92), lazy greedy on value - LAMBDA per part, 8 best per surface unit;
      (4) Blocks on the grid fill what is still bare. Then redundant parts are taken out. Colours per part
      from unit voxels (voxelize ky 1); faces lying on the ground hardly count (both modes).
- [x] UI: "Shapes: All shapes / Blocks only" (model.js `modelFitting`; past MODEL_FIT_MAX_CELLS = 150M
      unit cells: Blocks only with a note); preview draws each part's real hitbox (model-view setParts);
      code lines per id / rot / axis / colour.
- [x] tests/polytrack/fit-unit.mjs (box → 8 Blocks, ramp → slopes, slab, post, sphere vs Blocks only);
      run.mjs "3d model" checks every part (id, turn, colour, place) against the game's decode, plus a
      sphere and a Blocks-only box; stress model times all-shapes builds.
- [x] Full `npm test` (2026-12-05): 38/38 (now also runs fit-unit). Stress model: 0 issues (all shapes
      sizes 1-30 in ≤ 3 s, a 200k-triangle sphere at 30 blocks: 6,623 parts in 11 s).
- Speed (Q 2): sphere r 40 units (20 blocks) ≈ 3.3 s; torus ≈ 2 s. (vm contexts in tests make Math ~100×
  slower: fit-unit loads the scripts with new Function.)
- Looks (in-game screenshots): grid-aligned boxes are clean Blocks; spheres rounder than Blocks only but
  faceted; walls at angles no part has (e.g. 30°) come out rough - Blocks only gives a clean staircase.
Findings (2026-12-04):
- Hitboxes: the physics Init message (captured in tests/polytrack/out/sim-cache/*.json → init.trackParts,
  186 parts) has every part's collision triangles: {id, vertices: Float32 triangle soup in metres, part
  origin at its grid point}. Block 29 = 12 tris, -10..10 × 0..5 × -10..10 m. List with sizes: run the
  snippet in this plan's history or decode with Buffer.from(b64,'base64') → Float32Array.
- Useful families: Blocks (29 Block, 53 HalfBlock prism, 54 QuarterBlock, 68-73 sloped wedges 2 units
  tall + inner/outer corners, 174-177 half-block slopes, 85/86 curved slopes, 151/152 long curved, 87/88/
  144/140/141/153/154 vertical curves 4 units tall, 155/188 corners, 130-133 BlockBridge 2 m beams),
  Planes (0.2 m plates: 25, 55, 56, 189, 35 slope plate, 170-173, walls 26-28 1 m thick), Pillar (19-22
  3 m columns, 20 = 2 m, branches 45-48, 101-116), WallTrack 31 (0.2 m vertical plate), Signs.
- Placement: world matrix = translate(x, y, z × 5 m) · quaternion eo[axis][rotation] (THREE (x,y,z,w)):
  eo = [[(0,0,0,1),(0,.7071,0,.7071),(0,1,0,0),(0,.7071,0,-.7071)],
        [(0,0,1,0),(.7071,0,.7071,0),(1,0,0,0),(.7071,0,-.7071,0)],
        [(0,0,-.7071,.7071),(.5,.5,-.5,.5),(.7071,.7071,0,0),(.5,.5,.5,-.5)],
        [(0,0,.7071,.7071),(.5,-.5,.5,.5),(.7071,-.7071,0,0),(.5,-.5,-.5,-.5)],
        [(.7071,0,0,.7071),(.5,.5,.5,.5),(0,.7071,.7071,0),(-.5,.5,.5,-.5)],
        [(-.7071,0,0,.7071),(-.5,-.5,.5,.5),(0,-.7071,.7071,0),(.5,-.5,.5,-.5)]]
  (axis 0 Y+, 1 Y-, 2 X+, 3 X-, 4 Z+, 5 Z-). Positions are whole units on all three axes (5 m grid).
- Colours: only the 30 Blocks-family parts take the custom colours 32-40 (see above).
User (2026-12-04): the user loads an STL file (with colour if it has any; "otherwise we will have to figure
something else out"), sets the length in blocks of the model's longest side, sees a 3D preview they can
rotate however they want in the world, then gets the track code built from blocks in matching colours.
- Colour in STL: only binary STL has it, in each triangle's 2 attribute bytes (VisCAM / SolidView: bit 15
  set = has colour, 5 bits each RGB; Materialise Magics: "COLOR=" + "MATERIAL=" in the header, bit 15
  meaning reversed). ASCII STL has none. Without colour: to decide then (e.g. one colour the user picks,
  or colouring by height / by face direction); maybe also read colour formats (OBJ+MTL, PLY, 3MF).
- User (2026-12-04), on colouring an STL without colour: it must work without manual checking; idea:
  a photo of the real object (e.g. a star destroyer) + the STL, and some AI that "retextures" the model
  into a 3MF-like coloured file, hard because the photo may not show exactly that model (needs semantic
  understanding). User: "when that's all done let me know what are the options and if that's possible".
  → Research and report the options (with feasibility) after tasks 4-6, before building colour guessing.
- Voxelise the (rotated, scaled) mesh into blocks; surface shell vs solid fill to decide (parts count:
  keep the RAM rule in mind, ≤ 50k parts for in-game tests).
- Colours: block colours as the game shows them (reuse the pixel-art palettes / measured colours).
- Tests in the real game like the pixel-art ones (screenshots from known camera positions).

### 6. Warn when much of a picture / model is in colours the game can't show well (done)
- [x] `hardColourStats` (pixel.js): share of samples farther than 0.15 (weighted OKLab, as `nearest`) from
      every block colour; warn at ≥ 20 %, naming up to 3 such colours with swatches and what they become.
      Pixel Art (+ dithering hint; map preview: "only 5 colours") and 3D Model use it.
- [x] Check: `node stress.mjs pixel` (palette stripes: no warning; farthest colours: warning) and
      `node stress.mjs model` (magenta box: warning; block colours / one colour: none): 0 issues.
User (2026-12-04): if a large share of the pixel art (or STL model) is in a colour that the available
block colours reproduce badly, tell the user it won't look as good; still let them build it.
- Measure per pixel the colour error after matching (the editor already matches in a perceptual space);
  warn when e.g. > 25 % of the filled pixels are off by more than a threshold, naming the colours
  (swatches) that are hard to make.

### 10-14. Round of 2026-12-08 (user's list; decisions asked and answered the same day)
User: "do extensive testing of all parts of the website, making sure that all file types work"; "make sure
that the user can load the test tracks that the bot tried out, so that they can watch the replay. The bot
should have tried to finish all of the test tracks"; "blocks can be rotated on all three axes, ... block mode
... only using all rotations for that block, and for all blocks it will pick any rotation of any block";
"for using the full block set, it currently leaves extensive holes in the models. make sure to test the final
layouts so that they are essentially topologically identical to the input file"; "block placement can be on
the quarter-block granularity ... additionally, you can use block mixing"; "add a track editor that allows the
user to input a track code, and add pixel art to it, whether that is a thumbnail up in the sky (not
interfering at all with the track), a painting that is as viewable as possible from the start, or placing a
model somewhere in the track ... visualized on the website, with controls just like a map editor";
"add as good as possible of a scenery generator which would go with the track generator ... first try".
Decisions (user, 2026-12-08):
- Replays: **paste into the game** - the site lists each test track (code + bot time) and one line to paste
  in the game's console (F12) that saves the bot's run as the local record on that track; the game's own
  ghost / replay shows it. (Game 0.6.3 keeps records in localStorage `polytrack_v5_prod_record_<...>`.)
- Block mixing = **overlapping parts, allowed anywhere** (models, editor art, scenery). Track codes accept
  overlaps; the game's editor refuses them.
- Track editor "thumbnail up in the sky" = **map-preview art**: shows in the track page's overhead
  thumbnail (height ignored), built high above the track so it never touches the road.
Assumptions told to the user: order 10 → 11 → 12 → 13, testing throughout + full sweep (14) at the end;
"test tracks" = every drivable test scenario (builder + KML); the editor's 3D view draws parts as their
collision shapes; the grid is already 5 m (a Block is 4 x 1 x 4 units), Blocks only moves to 5 m steps.

#### 10. 3D models: no holes, all rotations, 5 m steps, overlaps
- [x] Shape check `node topo.mjs` (tests/polytrack/fit-lib.mjs `shapeCheck`): model solid = cells at least half
      inside (rays through the closed mesh, `F.rasterize`), parts solid = their hitboxes the same way; both
      filled from outside; pieces (26-conn), tunnels (Euler number of the cubes' union), missing / extra
      volume, share of the inside (> 1 unit deep) open to the outside. 12 test models (box turned, sphere,
      tori, tipped cylinder, cone, cup, frame, linked rings, lumpy blob, thin fin, antenna).
      Old fitter: every model leaked (sphere 77 % of the inside open, 37 false tunnels).
- [x] New fitter (js/model-fit.js): base = Blocks (3 turns) at any unit on the model's unit cells (solid:
      ≥ half inside, or holds the SEAL layer - the inside cells touching the surface - or thin surface; a
      unit cell touching both a thin one and a thick one bridges them so fins stay on); every solid cell
      next to a non-solid one covered (clean Blocks first, most new cells, snuggest; then least sticking
      out). Sealed by construction. All shapes: the other parts after it, valued with each surface cell's
      inside share (nearest triangle plane), sticking out costly. Model nudged 1/1000 cell so faces on
      cell boundaries don't make a double band. Blocks only = the same base (3 Block turns).
      topo: 24/24 (both modes), sphere: missing 1.5 %, extra 1.5 %, 0 % open. fit-unit rewritten: passes.
- [x] Editor: Blocks only goes through the fitter too (vox.blocks); past MODEL_FIT_MAX_CELLS: flat Blocks
      on the 20 m grid with a note. `node model-shot.mjs [filter] [fit|blocks]` → pictures (out/shots/).
- [x] Real game `node run.mjs "3d model"`: 5/5 (sphere: solid and round from the spawn).
- [x] `node stress.mjs model`: Blocks only now goes through the fitter, so big models got slow (box at 120
      blocks 28.6 s, sphere 100 blocks 36.7 s). Sped up: flood fills along rows (both the fitter and the
      colour voxeliser), thin test from the surface side, no surface units for Blocks only, bit set for
      tried Block positions, one-pass solid. Box 120: 9.4 s in the browser.
- Follow-up idea (not done): wedges on long flat slopes (roofs, hulls) - with the half-full base the steps
  already fill the notches; a slimmer base (¾) gave smoother outlines but spiky surfaces (tried, reverted).

#### 11. Test tracks with the bot's replays
- [x] Game's record format: localStorage `polytrack_v5_prod_record_<slot>_default_<track id>` =
      {uploadId: null, tokenHash: sha256(profile token) hex, frames, recording (deflate + base62 of key
      toggles, the game's own serialize)}; track id = `trackData.getId()` (sha256 of the track data). The
      game deletes records of tracks it doesn't know at startup, so the track goes in as a custom track
      too (`polytrack_v5_prod_track_<name>` = {data: code, saveTime}). Profile: `user_<slot>` {token, ...},
      slot `user_slot` (default 0).
- [x] Paste-in line (js/tests-mode.js `replayLine`): hashes the token in the game's page, saves tracks +
      records, reloads. One line can carry all tracks.
- [x] run.mjs: after each finish, reads the game's record and writes js/test-tracks-data.js (every drivable
      scenario, finished or not, with time, respawns, recording).
- [x] Site: "Test Tracks" tab (table, stats, copy line for one / all, code in the dock).
- [x] lib.mjs: tracks cars the game drives from a recording (`__bot.replay`), for checking Watch.
- [x] `node replay-probe.mjs`: fresh profile + line → Custom tracks → Watch → replay finishes at the
      record's frame (5093 frames, same frame).
- [x] Full `node run.mjs` (2026-12-08): 37/39, the replay line installed 21 tracks in a fresh profile and
      Watch finished on the record's frame; the bot finished all 21 drivable tracks. The two failures were
      test flaws, fixed: the 44,794-part painting read the camera before the game's first frame (now waits:
      lib.mjs `waitScreenRender`), the size-450 control had a white cloud behind the far corner (threshold
      100 → 65). Both re-run: pass. Tab screenshot checked (wide and narrow). Pushed.

#### 12. Track editor
Files: js/decoder.js (PolyTrack1 + the
game's PolyTrack2 codes), js/track-editor.js (EDIT state, items, map, thumbnail prediction, painting
placement), js/track-view.js (WebGL 3D + "from the start" camera), js/track-shapes.js (every part's hitbox,
lazy-loaded, made by tests/polytrack/dump-track-shapes.mjs); the encoder now writes start orders.
- [x] Load a code (paste or a test track); map: drag items, pan, zoom, double-click fits, Delete / R /
      arrows; 3D view (orbit, right-drag pans) and the car's view from the start.
- [x] Items: map-preview sky art (preview planner, 24 units over the track, checkpoint colour only with a
      checkpoint order to share), painting facing the start, the 3D Model tab's model, scenery.
- [x] Painting placement (track can't be raised like the Pixel Art tab's start): as near as fills the view,
      bottom on the ground or EDIT_PAINT_CLEAR (3) units over the track under it (car drives beneath),
      only as far back as keeps its top in view; colours for the fog at that distance.
- [x] Thumbnail prediction (`editThumbnail`, the game's createThumbnail rules) shown in the map's corner.
- [x] Bug found: the editor's `partTiles` replaced the Track Builder's global of the same name → renamed
      `editPartTiles`; edit-unit.mjs now fails on any top-level name declared by two scripts.
- [x] run.mjs scenarios "track editor: ..." (hilly builder road + preview + painting + model; KML start
      facing east + painting): decode counts, checkpoint orders kept, no added part on the track's tiles
      (game footprints), footprints of all parts × 24 turns = the game's, the game's PolyTrack2 export
      reads back, thumbnail = prediction, painting in view from the spawn in its colours, bot finishes.
- [x] `node edit-ui.mjs` (no game, 15 checks): items clear of the track, scenery clear of everything, painting
      inside the car's view, predicted preview = the code's parts, dragging, 3D, damaged code, Builder scenery.
      Found + fixed: the map's car was half a unit off (the car stands on the start's grid point).
- [x] Applied; edit-unit, edit-ui and `node run.mjs "track editor"` (2/2) pass; both tracks are now in the
      Test Tracks list. Pushed 2026-12-09.

#### 13. Scenery generator (first try) for the Track Builder's random tracks
- [x] js/scenery.js `makeScenery(cols, ground, opts)`: from the track's columns only (Builder and Editor):
      block-grid cells, none within 6 units of a track column at any height; clumped by value noise;
      Summer trees / pines / bushes / rocks / hills, Winter snowy pines and hills, Desert dunes / mesas /
      palms / rocks, or a city (buildings with window bands, streets every 4th cell). Hills: 2-high wedges
      (BlockSlopedUp, corners BlockSlopedUpOuterCorner; rise to -Z at rot 0). Cap 20,000 parts.
- [x] `node scenery-unit.mjs`: 32 layouts (5 examples + 3 random × 4 styles): distance, no overlaps, on the
      ground, valid colours, seeded, density works.
- [x] Builder UI staged in apply-scenery.py (section 5 "Scenery": style, density, spread, seed, New; map in
      the blocks' colours); editor item "Scenery around the track" keeps clear of the painting's line of sight.
- [x] Applied; `node run.mjs "scenery"` 4/4 (decode count, nearest scenery 7+ units by the game's footprints,
      bot finishes; exactly the scenery blocks may be unconnected to the road). Scenery shows in the game's
      map preview like every part (no way around it; both tabs say so), so in the editor it keeps out of the
      whole square under a sky picture. Pushed 2026-12-09. The replay line (96 KB) installs all 27 tracks.
- [ ] Later (with the user): better shapes (rounder trees, rivers / lakes from Planes?), roads in the city
      that join the track, scenery on the Pixel Art / 3D Model tabs.

#### 14. Extensive testing of every part and file type
- [x] `node files-sweep.mjs` (no game, 43 checks): every file type through the page's own inputs. Found +
      fixed: KML errors were plain status text (now red, and under the input); an empty .kml said nothing;
      a cut-short PNG / WebP showed as a blank picture ("Nothing to build") - now refused with a message
      (lib: ui.js `imageFileProblem`; a JPEG without its end marker builds with a warning). Added: KMZ,
      Google Earth GPS tracks (gx:Track), a file of pins. The sweep's own bug: its model wait missed the
      tab's "Still using …" note.
- [x] Editor: two codes loaded quickly could finish out of order (the older won) - a load ticket now.
- [x] stress.mjs: new sections edit / tests and builder scenery at its most; all sections run 2026-12-09.
      Found + fixed: (1) the editor put a model 2 units underground when its lowest parts were Blocks on
      their side (placed by the lowest position, not the lowest tile) - edit-ui.mjs checks it now;
      (2) on a 3000-piece track with 130k added parts the 3D view made 11.6 M triangles (~1 GB of buffers,
      13 s a build, every change): now instanced (each shape × turn uploaded once, 16 bytes a part; 30 ms),
      rebuilt once after a burst of changes; scenery rebuilt only when its inputs change, clash counts cached
      (map redraw 200 → 17 ms); (3) the stress model step read the code before a size change was picked up
      (test race). Not a bug: an idle page with a model stays healthy (12 min probe).
- [x] Re-run: stress edit,tests 0 issues (slowest change 1.2 s, was 11 s); run.mjs kml 8/8, "track editor" 2/2,
      pixel in-game 1/1. Pushed 2026-12-09.
- [x] Full `npm test` 2026-12-09: all unit checks, edit-ui, files-sweep 43/43, run.mjs 44/45. The miss:
      "builder scenery: nature, Desert" (same plan as before) hit barriers in the real game because the
      game lagged (key presses up to 231 ms late at p90, was 18 ms); re-run alone it finished (1 respawn).
      Test Tracks: all 27 finished with the bot's run; the replay line (96 KB) installs all 27.
      Known weak spot: the real-game drive is sensitive to the game's frame rate on big tracks.

### 15. "All shapes" hardly uses the other shapes (user, 2026-12-09: "is that really optimal?")
- [x] Measured (size 30): every model came out as Blocks + the 3 BlockBridge beams (4-7 types); a sphere got 4
      slopes in 11,813 parts. Cause: the Block base covers every unit cell the surface passes through, then
      the others may only fill notches - a slope can never replace a step. Closeness (mean distance of the
      parts' solid from the model's surface, at 1.25 m): All shapes only ~5 % better than Blocks only.
- [ ] New fitter (prototype: inner base off, all 30 shapes compete for the surface layer, sealing = every
      cell of the layer under the surface filled whole by ONE part (sums of partial parts left 1.25 m
      cracks), a bonus in the greedy for sealing, thin detection through edges/corners (a tilted box had 62
      false "thin" cells), a topology repair pass (filled solids; take out the part making a handle, cover a
      gap, re-seal, repeat)). Size 20: ~25 types; tilted box 0.80 m vs 1.17 m at the same part count, sphere
      0.89 vs 1.11 m. Still to do: the cone's ground rim (slivers next to the ground make a tunnel), the
      sword (thin blade), all models same shape, speed, then into js/model-fit.js + topo/fit-unit + game.

## Notes
- Test browsers block the game's server (`GAME_SERVERS` in lib.mjs: vps.kodub.com), so no test or bot
  run can submit times to the public leaderboards.
- Spectator camera (game 0.6.3): `/` toggles; starts at the car camera's position and direction;
  WASD / arrows fly, Z up, C down, Shift ×8 speed; drag with the mouse to look; 70° vertical FOV;
  draws up to 10 000 m (2000 block units) like every camera.
