# PolyTrack Studio

A browser-based track builder that generates PolyTrack import codes. Open `index.html` in a browser — no build step or server required.

## Modes

In every mode the track code is regenerated together with the preview: change anything and the code under the
preview matches it a moment later (no separate "Generate" step).

- **KML Circuit** — convert a Google Earth path (KML) into a 1:1-scale circuit (1 block = 20 × 20 m), with optional real terrain elevation via open-elevation.com. Stray points far from the rest of the path (a typo, a pin on another continent) are left out with a warning, and paths that cross the 180° meridian work.
- **Track Builder** — build big tracks from pieces that join end to end, like a toy train set: straights, left / right turns in five sizes, hills, S-bends, checkpoints and gaps. No block IDs, coordinates or rotations. Two road types (race track with barriers, or open platform of any width), a live map that flags collisions, keyboard building, examples, and a **random track generator** that invents a non-self-intersecting track of any length (with a seed to reproduce it). The track is also shown as an editable text "recipe", e.g. `S10 R3 U1 S5 D1 (L2 S4)x3`. Any other game block can be added by name.
- **Pixel Art** — turn an image into a block mosaic, matched to the colours PolyTrack really shows, with optional dithering. Three targets: the **map preview** on a track's page (the game draws it with 5 colours: empty, base, checkpoint yellow, start blue, finish red), the **in-game view** (16 colours: every flat block colour plus bare ground, measured per environment; up to 2048 blocks per side), or an **upright painting**.
  In-game pictures have their start block floating high above the middle of the picture (or, as an option, on the ground beside it to drive onto it): in PolyTrack press / for the spectator camera, drag the mouse down to look straight down and hold Shift + C for a second (C moves the spectator camera up in game 0.6.3) - from there the whole picture fills the view, or as much of it as the 10 km view distance allows.
  The upright painting stands like a picture on a wall in front of the start, and the car spawns looking straight at it, framed above the car's roof. Pixels are blocks tipped onto their side (4 × 4 units each), or flat blocks stacked so each shows its 4 × 1 side ("fine rows": 4× the vertical resolution at the same distance). Every block colour looks the same on all faces and in every environment; what changes is how brightly the sun lights the picture, so the track's sun is aimed at whichever of the measured angles reproduces the image best (full sun for bright pictures, side light for dark ones). The game's fog grows smoothly from the camera out to its 10 km view distance (10 % at 2 km, 50 % at 5 km), so a bigger painting, which has to stand farther away to fit the screen, gets paler. The editor matches colours as they look through that fog. Past about a third fog (size ~143 for a square picture) it makes the picture for players who turn fog off (PolyTrack: Settings → Fog → Off), matches colours without fog and says so in a warning; up to ~366 the whole picture still fits the screen inside the game's view distance. The view distance is a plane across the view, but a picture bigger than the screen is seen by looking around (spectator camera), so past 366 the picture keeps its place on screen and comes closer as it grows, keeping even its farthest corner within 10 km in a straight line: every part is drawn wherever the player looks (hold W for a second first, to move off the start block, which hides the bottom of the picture). That works up to ~700.
  The map preview is shown in the game at most 310 × 210 points (nearest-neighbour scaled), so past the size that fits there (per image shape and screen density) the editor warns that more pixels would be thrown away.
  For the map preview the picture is built from as few parts as possible. The game paints the preview pixel under *every footprint tile* of every part (4 × 4 tiles per pixel, height ignored), so one large part — or one tipped onto its side with the rotation axis — paints a whole patch of pixels (a tilted TurnLong3 paints a solid 2 × 6 rectangle). The editor solves this as a set-cover problem per colour, in a Web Worker so the page never stutters, even at the game's largest preview (1024 × 1024 pixels):
  dominated placements are dropped, independent regions are split apart and small ones solved exactly (branch and bound), the rest gets a greedy plan followed by ruin-and-recreate local search.
  At the same time a Lagrangian relaxation computes a **proven minimum**: no plan, by anyone, can use fewer parts. The editor shows it next to the plan, and stops early when the plan reaches it (proven optimal).
  Typically 5–7 pixels per part for flat-coloured pictures and 2–2.5 with dithering, instead of 1, within a few percent of the proven minimum
  (on the test pictures an exact ILP solver confirms the plans are within ~1–3 % of the true optimum).
- **3D Model** — build a 3D model from blocks: STL (binary with VisCAM / SolidView or Materialise Magics colours, or plain), 3MF (colours, materials and textures), GLB / glTF (materials, vertex colours and textures), OBJ (with its .mtl materials and texture images, or vertex colours) or PLY (vertex or face colours, or a texture as in MeshLab scans). A model that comes as several files (an OBJ with its .mtl and images, a .gltf with its .bin and images) can be chosen together, as a .zip, or dropped as a folder; textures in PNG, JPEG, WebP, GIF, BMP or TGA. Set how many blocks long its longest side is and turn it however you like (which axis is up in the file, spin, tip, roll, or Shift + drag in the preview); the 3D preview shows the blocks as they will be built, on the ground with the start in front. The model is cut into voxels one block across and one unit high (a flat block's thickness, so heights get 4× the detail); a triangle / box overlap test catches every triangle, even thin parts, and a flood fill from outside keeps only the shell you can see (the inside and the underside on the ground cost no blocks). Every voxel takes the colour of the triangles in it - on a textured model, the texture where the voxel lies, averaged over about one block - matched to the 12 block colours as the game shows them; models without colours are built in one colour you pick. With **Shapes: All shapes** (the default) the model is built from every part that takes the block colours - Blocks where they fit cleanly, then wedges, slopes, curves, half and quarter blocks and beams, turned whichever way follows the model best on the game's 5 m grid (fitted against the parts' real hitboxes, read from the game); **Blocks only** gives the plain staircase look. The car starts on the ground in front of the model, facing it, far enough back that the model fills the view above the horizon.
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
js/builder.js     Track Builder UI: piece buttons, map, extra blocks by name
js/pixel-palette.js  In-game block colours (generated by tests/polytrack/calibrate-colors.mjs)
js/pixel-palette-upright.js  Upright-painting colours per sun angle (generated by tests/polytrack/calibrate-upright.mjs)
js/preview-shapes.js Every map-preview pixel patch one part can paint (generated + verified by tests/polytrack/dump-parts.mjs)
js/site-status.js "Next site update" indicator (reads status.json, which is re-published while work is in progress)
js/pixel-cover.js Fewest-parts planner for map-preview pixel art (set cover, local search, exact small regions, lower-bound proof; runs in a Web Worker)
js/pixel.js       Colour matching, dithering and pixel-art track generation
js/model-files.js 3D model readers: STL, 3MF, GLB / glTF, OBJ + MTL, PLY (colours and textures), .zip
js/model.js       3D model mode: voxeliser (Web Worker), colours, start placement, track code
js/model-view.js  3D preview (WebGL): blocks or model, orbit / zoom, Shift + drag turns the model
js/model-fit.js   3D model mode: fits the parts' hitboxes (slopes, curves, …) to the model (in the worker)
js/part-shapes.js the hitboxes of the 30 colourable parts (generated by tests/polytrack/dump-shapes.mjs)
js/main.js        Startup wiring
tools/site-status/   The site's "next update" forecast: set.py (set and publish), loop.sh (re-publish every 10 min)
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
npm test                      # all scenarios (about 20 minutes - tracks are driven in real time)
node run.mjs kml              # only scenarios whose name contains "kml"
node model-unit.mjs           # 3D model readers and voxeliser, no browser (a few seconds)
node fit-unit.mjs             # the part fitter (box, ramp, slab, post, sphere), no browser (a few seconds)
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
