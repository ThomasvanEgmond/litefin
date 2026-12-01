/**
 * Litefin perf lab — deeper look at a recorded session: which build, input latency
 * (key press -> first frame where the content moves) and frame pacing during motion.
 *
 *   node tools/perf-lab/deep-trace.mjs <trace.json> [<trace.json> ...]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Lab } from './lab.mjs';
import { profiles, shiftBetween } from './motion-lib.mjs';

const lab = new Lab({
    profileDir: path.join(os.tmpdir(), 'litefin-trace-analyse'),
    debugPort: 9650 + Math.floor(Math.random() * 40)
});
await lab.launch('about:blank');

const pct = (arr, p) =>
    arr.length ? [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0;

for (const file of process.argv.slice(2)) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ev = Array.isArray(raw) ? raw : raw.traceEvents;
    const urls = new Set();
    for (const e of ev) {
        const u = e.args?.data?.url;
        if (typeof u === 'string' && u.includes('/app/')) urls.add(u.split('/app/')[1].split('/')[0]);
    }
    const keys = ev
        .filter((e) => e.name === 'EventDispatch' && e.args?.data?.type === 'keydown')
        .map((e) => e.ts)
        .sort((a, b) => a - b);
    const shots = ev
        .filter((e) => e.name === 'Screenshot' && e.args?.snapshot)
        .map((e) => ({ ts: e.ts, data: e.args.snapshot }))
        .sort((a, b) => a.ts - b.ts);
    const prof = await profiles(lab, shots, 'xy');
    const steps = [];
    for (let i = 1; i < shots.length; i++) {
        const sy = shiftBetween(prof[i - 1].y, prof[i].y, 60).shift;
        const sx = shiftBetween(prof[i - 1].x, prof[i].x, 60).shift;
        steps.push({
            ts: shots[i].ts,
            dt: (shots[i].ts - shots[i - 1].ts) / 1000,
            moved: sy !== 0 || sx !== 0,
            s: Math.abs(sy) >= Math.abs(sx) ? sy : sx
        });
    }
    // Input latency: key press -> first shown frame whose content moved
    const lat = [];
    for (const k of keys) {
        const st = steps.find((s) => s.ts > k && s.moved);
        if (st && st.ts - k < 600000) lat.push((st.ts - k) / 1000);
    }
    // Frame pacing while moving (screenshot intervals between consecutive moving frames)
    const movingDt = [];
    for (let i = 1; i < steps.length; i++) if (steps[i].moved && steps[i - 1].moved) movingDt.push(steps[i].dt);
    // Presented compositor frames (Chrome frame reporter) intervals
    const presented = ev
        .filter(
            (e) =>
                e.name === 'PipelineReporter' && e.ph === 'b' && /PRESENTED/.test(e.args?.frame_reporter?.state || '')
        )
        .map((e) => e.ts)
        .sort((a, b) => a - b);
    const pres = [];
    for (let i = 1; i < presented.length; i++) pres.push((presented[i] - presented[i - 1]) / 1000);
    const presActive = pres.filter((x) => x < 100);
    console.log(`\n${path.basename(file)}  build: ${[...urls].join(',') || '?'}`);
    console.log(
        `  key presses ${keys.length}; key -> first moving frame: median ${pct(lat, 0.5).toFixed(0)} ms, p90 ${pct(lat, 0.9).toFixed(0)} ms, max ${pct(lat, 1).toFixed(0)} ms`
    );
    console.log(
        `  screenshots ${shots.length}; while moving: frame interval median ${pct(movingDt, 0.5).toFixed(1)} ms, p90 ${pct(movingDt, 0.9).toFixed(1)}, ${movingDt.filter((x) => x > 25).length}/${movingDt.length} > 25 ms`
    );
    console.log(
        `  presented frames ${presented.length}; interval median ${pct(presActive, 0.5).toFixed(1)} ms, p90 ${pct(presActive, 0.9).toFixed(1)} ms, ${presActive.filter((x) => x > 25).length}/${presActive.length} > 25 ms`
    );
}
await lab.close();
