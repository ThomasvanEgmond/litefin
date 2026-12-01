# Litefin perf lab

Runs a built Litefin client in headless Chrome **as a TV** (Tizen user agent, 1920×1080,
software raster like the TVs) against a **mock Jellyfin server**, drives it with remote
keys at a real person's tempo (150 ms between presses), and measures what matters:

| Tool | Measures |
|---|---|
| `run.mjs` | main-thread frames (rAF > 20 ms), long tasks, Chrome's own frame verdicts (dropped / partial / jank) and main-thread busy time per key press |
| `motion.mjs` | **what the viewer sees**: per-frame screenshots from the trace, content shift between frames → stalled frames during motion and jerk (unevenness) |
| `identity.mjs` | "same look" check for CssPruner: full computed style of every element with and without pruning, on the same page |

CPU throttling (`--cpu`) imitates slower TVs. Calibrated against measurements on a
Samsung QN90D (Tizen 9): `--cpu 8` ≈ that TV (slightly slower), `--cpu 20` ≈ an older/weaker TV.
Raster threads are not throttled, so raster-heavy problems are under-reported.

## Setup

```bash
npm run build:modern                       # -> dist/modern
cp -r dist/modern /tmp/builds/base         # keep copies of the builds you compare
node tools/perf-lab/mock-server.mjs --quiet --app base=/tmp/builds/base --app dev=dist/modern
node tools/perf-lab/run.mjs --login --build dev --profile /tmp/lab-profile   # once: connect + pick the user
```

On Git Bash for Windows prefix commands that pass `#/routes` with `MSYS_NO_PATHCONV=1`.

## Examples

```bash
# frame stats, two builds, TV and old-TV speed, with a trace for Chrome's frame verdicts
node tools/perf-lab/run.mjs --profile /tmp/lab-profile --build base --build dev --cpu 8,20 --reps 2 --trace
# only some scenarios: home-vert, home-held, home-horiz, library, details-back
node tools/perf-lab/run.mjs --profile /tmp/lab-profile --build dev --only home-horiz,library --trace
# A/B a CSS idea without rebuilding
node tools/perf-lab/run.mjs --profile /tmp/lab-profile --build dev --css '.media-card img{transition:none!important}'
# visual smoothness of vertical / horizontal motion
node tools/perf-lab/motion.mjs --profile /tmp/lab-profile --build base --build dev --cpu 8 --scenario vert --reps 3
# CssPruner must not change any computed style
node tools/perf-lab/identity.mjs --profile /tmp/lab-profile --build dev --routes '#/home,#/settings'
```

The mock server logs requests it does not know (`[mock] unhandled ...`) unless `--quiet`.
It serves 160 movies, 40 series × 3 seasons × 10 episodes, continue watching and next up,
with generated PNG artwork at the requested size.
