# PolyTrack Studio

Browser editor that generates PolyTrack track codes. Plain scripts, no build step; `main` is the live site.

- Resuming work: read the top of `PLAN.md` (checklist, standing rules), then only the task in progress. File map: `README.md`, "Project layout".
- Fast checks, from `tests/polytrack/` (`npm install` once): `node edit-unit.mjs`, `model-unit.mjs`, `fit-unit.mjs`, `scenery-unit.mjs`. Run the ones that cover your change.
- `npm test` drives every track in the real game and takes about 2 hours. Use `node run.mjs <name>` for single scenarios.
- Generated, never open or edit by hand (blocked in `.claude/settings.json`): `js/track-shapes.js`, `js/part-shapes.js`, `js/test-tracks-data.js`. The scripts that write them are listed in the README.
- Scripts share one global scope: no duplicate top-level names (`edit-unit.mjs` checks).
- The "next update" box: `python3 tools/site-status/set.py <minutes> "<message>"`. It publishes to the `site-status` branch, so never commit status updates to `main`.
- At most 50k parts in an in-game import, and one game browser at a time (8 GB machine).
