# PolyTrack Studio

A browser-based track builder that generates PolyTrack import codes. Open `index.html` in a browser — no build step or server required.

## Modes

In every mode the track code is regenerated together with the preview: change anything and the code under the
preview matches it a moment later (no separate "Generate" step).

- **KML Circuit** — convert a Google Earth path (KML or zipped KMZ; a path drawn in Google Earth or My Maps, a recorded GPS track, or a row of pins) into a 1:1-scale circuit (1 block = 20 × 20 m), with optional real terrain elevation via open-elevation.com. Stray points far from the rest of the path (a typo, a pin on another continent) are left out with a warning, and paths that cross the 180° meridian work.
- **Track Builder** — build big tracks from pieces that join end to end, like a toy train set: straights, left / right turns in five sizes, hills, S-bends, checkpoints and gaps. No block IDs, coordinates or rotations. Two road types (race track with barriers, or open platform of any width), a live map that flags collisions, keyboard building, examples, and a **random track generator** that invents a non-self-intersecting track of any length (with a seed to reproduce it). The track is also shown as an editable text "recipe", e.g. `S10 R3 U1 S5 D1 (L2 S4)x3`. Any other game block can be added by name. **Scenery** (a first version): trees, pines, bushes, rocks and hills made of coloured blocks for Summer, snowy pines and hills for Winter, dunes, mesas and palms for Desert - or a city of buildings with window bands and streets - all around the track, clumped into woods and clearings, with a density, a spread (how far out it reaches) and a seed. Nothing comes within 6 units (30 m) of the track at any height, so the road, the air over it and the ground under bridges stay clear. Like every part, scenery shows in the track's map preview.
- **Pixel Art** — turn an image into a block mosaic, matched to the colours PolyTrack really shows, with optional dithering. Three targets: the **map preview** on a track's page (the game draws it with 5 colours: empty, base, checkpoint yellow, start blue, finish red), the **in-game view** (16 colours: every flat block colour plus bare ground, measured per environment; up to 2048 blocks per side), or an **upright painting**.
  In-game pictures have their start block floating high above the middle of the picture (or, as an option, on the ground beside it to drive onto it): in PolyTrack press / for the spectator camera, drag the mouse down to look straight down and hold Shift + C for a second (C moves the spectator camera up in game 0.6.3) - from there the whole picture fills the view, or as much of it as the 10 km view distance allows.
  The upright painting stands like a picture on a wall in front of the start, and the car spawns looking straight at it, framed above the car's roof. Pixels are blocks tipped onto their side (4 × 4 units each), or flat blocks stacked so each shows its 4 × 1 side ("fine rows": 4× the vertical resolution at the same distance). Every block colour looks the same on all faces and in every environment; what changes is how brightly the sun lights the picture, so the track's sun is aimed at whichever of the measured angles reproduces the image best (full sun for bright pictures, side light for dark ones). The game's fog grows smoothly from the camera out to its 10 km view distance (10 % at 2 km, 50 % at 5 km), so a bigger painting, which has to stand farther away to fit the screen, gets paler. The editor matches colours as they look through that fog. Past about a third fog (size ~143 for a square picture) it makes the picture for players who turn fog off (PolyTrack: Settings → Fog → Off), matches colours without fog and says so in a warning; up to ~366 the whole picture still fits the screen inside the game's view distance. The view distance is a plane across the view, but a picture bigger than the screen is seen by looking around (spectator camera), so past 366 the picture keeps its place on screen and comes closer as it grows, keeping even its farthest corner within 10 km in a straight line: every part is drawn wherever the player looks (hold W for a second first, to move off the start block, which hides the bottom of the picture). That works up to ~700.
  The map preview is shown in the game at most 310 × 210 points (nearest-neighbour scaled), so past the size that fits there (per image shape and screen density) the editor warns that more pixels would be thrown away.
  For the map preview the picture is built from as few parts as possible. The game paints the preview pixel under *every footprint tile* of every part (4 × 4 tiles per pixel, height ignored), so one large part — or one tipped onto its side with the rotation axis — paints a whole patch of pixels (a tilted TurnLong3 paints a solid 2 × 6 rectangle). The editor solves this as a set-cover problem per colour, in a Web Worker so the page never stutters, even at the game's largest preview (1024 × 1024 pixels):
  dominated placements are dropped, independent regions are split apart and small ones solved exactly (branch and bound), the rest gets a greedy plan followed by ruin-and-recreate local search.
  At the same time a Lagrangian relaxation computes a **proven minimum**: no plan, by anyone, can use fewer parts. The editor shows it next to the plan, and stops early when the plan reaches it (proven optimal).
  Typically 5–7 pixels per part for flat-coloured pictures and 2–2.5 with dithering, instead of 1, within a few percent of the proven minimum
  (on the test pictures an exact ILP solver confirms the plans are within ~1–3 % of the true optimum).
- **3D Model** — build a 3D model from blocks: STL (binary with VisCAM / SolidView or Materialise Magics colours, or plain), 3MF (colours, materials and textures), GLB / glTF (materials, vertex colours and textures), OBJ (with its .mtl materials and texture images, or vertex colours) or PLY (vertex or face colours, or a texture as in MeshLab scans). A model that comes as several files (an OBJ with its .mtl and images, a .gltf with its .bin and images) can be chosen together, as a .zip, or dropped as a folder; textures in PNG, JPEG, WebP, GIF, BMP or TGA. Set how many blocks long its longest side is and turn it however you like (which axis is up in the file, spin, tip, roll, or Shift + drag in the preview); the 3D preview shows the blocks as they will be built, on the ground with the start in front. The model is sampled on a fine grid (a triangle / box overlap test catches every triangle, even thin parts; a flood fill from outside finds what is inside, the ground counts as solid) and rebuilt from Blocks turned any of their three ways (flat, or on their side either way) and placed at any 5 m step - a quarter of a Block's width - overlapping where that follows the model better ("block mixing"). Only the shell you can see is built, and it has no holes: the layer just inside the model's surface is always covered, so the parts make the model's own shape at 5 m, with the same pieces and the same tunnels (checked by `tests/polytrack/topo.mjs`). Thin sheets and rods stay on, a unit thick. Every part takes the colour of the model's surface it covers - on a textured model, the texture there, averaged over about a unit - matched to the 12 block colours as the game shows them; models without colours are built in one colour you pick. **Blocks only** builds from Blocks alone; **All shapes** (the default) also fills the steps between them with the other parts that take the block colours - wedges, slopes, curves, half and quarter blocks and beams, turned any way - where they fit without sticking out (fitted against the parts' real hitboxes, read from the game). Models too big for the browser to fit at 5 m are built from flat Blocks on the 20 m block grid. The car starts on the ground in front of the model, facing it, far enough back that the model fills the view above the horizon.
- **Track Editor** — paste any track code (from this site or exported from the game - both code formats are read) or pick one of the test tracks, and add to it: a **picture in the map preview** (built 120 m above the track's highest part, where it changes nothing in a race; the preview ignores height), a **painting** standing where it fills the view from the car at the start (on the ground, or over the track where the road runs beneath it, set back only as far as it needs to show whole; its colours matched for the fog at that distance, and the sun turned to light it best), the **3D Model** tab's model, and **scenery** that keeps clear of the road, the other items, the line of sight to the painting and the ground under the sky picture. A map like a game's map editor shows the track (start, checkpoints, finish, the car's view), every item and the predicted map preview (drawn the way the game draws it); drag an item to move it, R to turn a model, Delete to remove; a 3D view shows the parts as the game's hitboxes, and **From the start** is the car's own view. Added parts never land on the track's tiles (flagged in red otherwise), and the checkpoint orders and the start stay as they were.
- **Test Tracks** — every track the test suite builds with this site (Track Builder recipes, examples, random tracks, scenery, KML circuits, Track Editor tracks with a painting and a model) and the bot then drove in the real game, with its time. Pick one and copy a single line into the game's console (F12): it saves the track as a custom track and the bot's run as your record on it, so the game's own **Watch** button plays the run back (one line can do all the tracks at once). The record is checked against your profile in the game's page (a hash of its token), so it is your own; nothing goes to the leaderboard. The list is `js/test-tracks-data.js`, written by `tests/polytrack/run.mjs` from the game's local records after each finish.
- A file that can't be used - damaged, cut short, empty or of the wrong kind - gets a plain message saying so, and the tab keeps what was loaded before (checked for every file type by `tests/polytrack/files-sweep.mjs`).
- In Pixel Art and 3D Model, when a large share of the picture or model is in colours the blocks can't show well, a warning names those colours and what they become (the track is still built).

## Project layout

```
index.html        Page markup
css/styles.css    All styles (light/dark theme tokens at the top)
js/state.js       Shared constants (block IDs, ramp rotation table), app state, DOM helpers
js/ui.js          Theme, toast, status log, debug console, mode switching
js/geometry.js    3D Bresenham lines, haversine, RDP simplification, direction snapping
js/encoder.js     PolyTrack1 binary format + zlib/base-62 encoding, copy/download
js/kml.js         KML parsing, elevation lookup, road/ramp/checkpoint generation, preview canvas
js/part-catalog.js   Every game block: ID, name, footprint (generated by tests/polytrack/dump-parts.mjs)
js/track-pieces.js   Track recipe parser, piece layout (how pieces connect), collision check, random tracks
js/builder.js     Track Builder UI: piece buttons, map, extra blocks by name, scenery
js/scenery.js     Scenery generator (trees, hills, rocks, a city) around any track's ground plan, never on it
js/decoder.js     Reads track codes (this site's PolyTrack1 and the game's PolyTrack2 exports)
js/track-editor.js   Track Editor: items (map-preview art, painting, model, scenery), map, map-preview prediction
js/track-view.js  Track Editor's 3D view (WebGL) and the car's view from the start
js/track-shapes.js   every part's hitbox for the 3D view, loaded when it opens (generated by tests/polytrack/dump-track-shapes.mjs)
js/pixel-palette.js  In-game block colours (generated by tests/polytrack/calibrate-colors.mjs)
js/pixel-palette-upright.js  Upright-painting colours per sun angle (generated by tests/polytrack/calibrate-upright.mjs)
js/preview-shapes.js Every map-preview pixel patch one part can paint (generated + verified by tests/polytrack/dump-parts.mjs)
js/site-status.js "Next site update" indicator (reads status.json from the site-status branch, re-published while work is in progress)
js/pixel-cover.js Fewest-parts planner for map-preview pixel art (set cover, local search, exact small regions, lower-bound proof; runs in a Web Worker)
js/pixel.js       Colour matching, dithering and pixel-art track generation
js/model-files.js 3D model readers: STL, 3MF, GLB / glTF, OBJ + MTL, PLY (colours and textures), .zip
js/model.js       3D model mode: voxeliser (Web Worker), colours, start placement, track code
js/model-view.js  3D preview (WebGL): blocks or model, orbit / zoom, Shift + drag turns the model
js/model-fit.js   3D model mode: Blocks on the 5 m grid with no holes, then slopes, curves, … (in the worker)
js/tests-mode.js  Test Tracks tab: the bot's tracks and the line that installs its replays in the game
js/test-tracks-data.js  (written by tests/polytrack/run.mjs) the test tracks, the bot's times and recordings
js/part-shapes.js the hitboxes of the 30 colourable parts (generated by tests/polytrack/dump-shapes.mjs)
js/main.js        Startup wiring
tools/site-status/   The site's "next update" forecast: set.py (set and publish), loop.sh (re-publish every 10 min), both to the site-status branch
PLAN.md           Work plan: task list, what is in progress, how to resume after a crash
```

Scripts are plain (non-module) scripts loaded in order, so the page also works when opened directly from `file://`.

## Testing against the real game

`tests/polytrack/` drives the editor and the real PolyTrack game together in headless Chrome:
every scenario is generated through the editor's UI, decoded by the game's own importer, checked
against the game's own part footprints (overlaps, gaps, reachability, orientation) and then
actually driven by a bot until the game registers a finish. Pixel art is compared pixel-for-pixel with the map preview the game draws, and photographed
from above in the game for the in-game target, and from the car's spawn view for upright paintings (one with the game's fog turned off).

```
cd tests/polytrack
npm install
npm test                      # the unit checks, then all scenarios (about 2 hours - tracks are driven in real time)
node run.mjs kml              # only scenarios whose name contains "kml"
node model-unit.mjs           # 3D model readers and voxeliser, no browser (a few seconds)
node fit-unit.mjs             # the part fitter (box, ramp, slab, post, sphere), no browser (a few seconds)
node topo.mjs                 # the fitter on bigger test models: no holes, same pieces and tunnels as the model (~1 min)
node edit-unit.mjs            # Track Editor: code round trip, part turns, map-preview prediction, no clashing script names
node scenery-unit.mjs         # scenery around every example and random tracks: never near the track, no overlaps
node edit-ui.mjs              # Track Editor and scenery in the page, no game: items clear of the track, painting in view (~2 min)
node files-sweep.mjs          # every file type through the page's own inputs, damaged and wrong files get a plain message (~3 min)
node stress.mjs edit,tests    # hostile inputs and extreme sizes per tab (pixel, build, kml, model, edit, tests, page), checked by the game
node dump-track-shapes.mjs    # every part's hitbox from the cached game files → js/track-shapes.js
node model-shot.mjs sphere    # pictures of fitted test models in the editor's 3D preview (out/shots/)
node dump-shapes.mjs          # re-read the parts' hitboxes from the cached game files → js/part-shapes.js
node calibrate-colors.mjs     # re-measure block colours and regenerate js/pixel-palette.js
node calibrate-upright.mjs    # re-measure upright-painting colours for every sun angle; regenerate js/pixel-palette-upright.js
node dump-parts.mjs           # re-read the game's block list; regenerate js/part-catalog.js and js/preview-shapes.js
```

### The test-driving bot

The bot plans with the game's own physics. `sim.mjs` runs the game's simulation worker and its WebAssembly
physics engine in Node (downloaded from the game and kept in `out/sim-cache/`, patched in memory only),
fed the same messages the game sends it (captured in the game page): deterministic and ~15x faster than
real time. `bot.mjs` samples the track's real collision surfaces on a 1 m grid, finds the best line to the
next checkpoint (Dijkstra, keeping away from edges), and drives with a controller built on measured car
facts (the steering lock shrinks with speed, so the turning circle, not grip, limits cornering; crests are
taken below √(g R)). It plans a finishing run in the simulation with random input delays, rewinding and
slowing down wherever the car leaves the road, gets stuck, scrapes a barrier or turns back (and steering the line
away from spots where it gets caught); a finish only counts once three more whole runs finish too, with the real
game's timing (decisions every 15 ms, keys reaching the physics 5-45 ms later). The controller never cuts a bend
across a post or an edge (it aims at a nearer point instead) and turns round on whichever side has room. Where the
editor knows the designed route, the line follows it one way (open planes would otherwise allow running the track
backwards through a checkpoint). Then it drives the real game with
real key presses, steering by the car state the game's physics reports every millisecond. Afterwards the
keys the game applied are replayed in the simulation: the finish frame must match exactly. Test browsers
block the game's leaderboard server, so no test time is ever submitted.

Screenshots, track codes and `results.json` are written to `tests/polytrack/out/`.
Needs Google Chrome (set `CHROME_PATH` if it is not in the default location) and internet access to load the game.
