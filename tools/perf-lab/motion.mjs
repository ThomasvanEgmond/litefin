/**
 * Litefin perf lab — visual motion analysis (what the viewer actually sees).
 *
 * Records Chrome's per-frame screenshots ('disabled-by-default-devtools.screenshot')
 * during a key sequence, then measures how far the content moved between
 * consecutive presented frames (row-profile cross-correlation on a strip of the
 * screen). Reports, per scenario:
 *   stalls   — frames inside a motion where the content did not move (visible hitch)
 *   jerk     — mean |step - previous step| / mean step (unevenness of the motion)
 *   gaps     — presented-frame intervals > 25 ms inside a motion
 *
 * Usage: node tools/perf-lab/motion.mjs --build up --build base [--cpu 8] [--axis y|x] [--scenario vert|horiz] [--reps 2]
 */
import os from 'node:os';
import path from 'node:path';
import { Lab, sleep } from './lab.mjs';

const argv = process.argv.slice(2);
const multi = (n) => argv.flatMap((a, i) => (a === n ? [argv[i + 1]] : []));
const one = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const builds = multi('--build');
const cpu = Number(one('--cpu', '8'));
const scenario = one('--scenario', 'vert');
const reps = Number(one('--reps', '2'));
const port = Number(one('--port', '8097'));
const injectCss = one('--css', null);
const profile = one('--profile', path.join(os.tmpdir(), 'litefin-perf-lab-profile'));
const base = `http://127.0.0.1:${port}`;

async function openHome(lab, build) {
    await lab.goto(`${base}/app/${build}/index.html#/home`);
    await lab.waitFor(`document.querySelectorAll('.media-row .media-card').length > 20`, 30000);
    if (injectCss) {
        await lab.eval(
            `(() => { const s=document.createElement('style'); s.textContent=${JSON.stringify(injectCss)}; document.head.appendChild(s); return 1; })()`
        );
    }
    await sleep(7000);
}

async function capture(lab, fn) {
    const ev = [];
    const handler = (p) => ev.push(...p.value);
    lab.cdp.on('Tracing.dataCollected', handler);
    await lab.cdp.send('Tracing.start', {
        traceConfig: {
            includedCategories: ['disabled-by-default-devtools.screenshot', 'devtools.timeline'],
            recordMode: 'recordContinuously'
        },
        transferMode: 'ReportEvents'
    });
    await fn();
    await sleep(700);
    const done = new Promise((r) => lab.cdp.on('Tracing.tracingComplete', r));
    await lab.cdp.send('Tracing.end');
    await done;
    lab.cdp.listeners.set('Tracing.dataCollected', []);
    return ev;
}

// Decode screenshots in the page itself and reduce each to a 1-D luminance profile
async function profiles(lab, shots, axis) {
    const out = [];
    for (let i = 0; i < shots.length; i += 20) {
        const batch = shots.slice(i, i + 20).map((s) => s.data);
        const res = await lab.eval(`(async () => {
            const imgs = ${JSON.stringify(batch)};
            const res = [];
            for (const b64 of imgs) {
                const img = new Image();
                img.src = 'data:image/jpeg;base64,' + b64;
                await img.decode();
                const c = document.createElement('canvas');
                c.width = img.naturalWidth; c.height = img.naturalHeight;
                const g = c.getContext('2d');
                g.drawImage(img, 0, 0);
                const W = c.width, H = c.height;
                const d = g.getImageData(0, 0, W, H).data;
                const prof = [];
                if (${JSON.stringify(axis)} === 'y') {
                    // vertical profile over the content strip (skip the sidebar on the left)
                    const x0 = Math.floor(W * 0.12), x1 = Math.floor(W * 0.95);
                    for (let y = 0; y < H; y++) { let s = 0; for (let x = x0; x < x1; x += 2) { const o = (y * W + x) * 4; s += d[o] + d[o+1] + d[o+2]; } prof.push(s); }
                } else {
                    // horizontal profile over the middle band
                    const y0 = Math.floor(H * 0.35), y1 = Math.floor(H * 0.85);
                    for (let x = 0; x < W; x++) { let s = 0; for (let y = y0; y < y1; y += 2) { const o = (y * W + x) * 4; s += d[o] + d[o+1] + d[o+2]; } prof.push(s); }
                }
                res.push({ w: W, h: H, prof });
            }
            return res;
        })()`);
        out.push(...res);
    }
    return out;
}

function shiftBetween(a, b, maxShift) {
    // best integer shift s minimising mean |a[i] - b[i+s]|
    let best = 0;
    let bestErr = Infinity;
    const n = a.length;
    for (let s = -maxShift; s <= maxShift; s++) {
        let err = 0;
        let cnt = 0;
        for (let i = Math.max(0, -s); i < Math.min(n, n - s); i += 1) {
            err += Math.abs(a[i] - b[i + s]);
            cnt++;
        }
        err /= cnt || 1;
        if (err < bestErr) {
            bestErr = err;
            best = s;
        }
    }
    return { shift: best, err: bestErr };
}

function analyse(frames, scale) {
    // frames: [{ts, prof}] in presentation order
    const steps = [];
    for (let i = 1; i < frames.length; i++) {
        const same = frames[i].prof.every((v, k) => Math.abs(v - frames[i - 1].prof[k]) < 1);
        const { shift } = same ? { shift: 0 } : shiftBetween(frames[i - 1].prof, frames[i].prof, 60);
        steps.push({ dt: (frames[i].ts - frames[i - 1].ts) / 1000, shift: shift * scale, same });
    }
    // Motion segments: runs of non-zero shifts, allowing single zero steps inside
    let stalls = 0;
    let gaps = 0;
    let moving = 0;
    let jerkSum = 0;
    let stepSum = 0;
    for (let i = 0; i < steps.length; i++) {
        const prev = steps[i - 1];
        const next = steps[i + 1];
        const isMoving = steps[i].shift !== 0;
        const inMotion = isMoving || (prev && next && prev.shift !== 0 && next.shift !== 0);
        if (!inMotion) continue;
        moving++;
        if (!isMoving) stalls++;
        if (steps[i].dt > 25) gaps++;
        if (prev && prev.shift !== 0 && isMoving && Math.sign(prev.shift) === Math.sign(steps[i].shift)) {
            jerkSum += Math.abs(Math.abs(steps[i].shift) - Math.abs(prev.shift));
            stepSum += Math.abs(steps[i].shift);
        }
    }
    return {
        frames: frames.length,
        motionFrames: moving,
        stallPct: moving ? +((100 * stalls) / moving).toFixed(1) : 0,
        gapPct: moving ? +((100 * gaps) / moving).toFixed(1) : 0,
        jerk: stepSum ? +(jerkSum / stepSum).toFixed(2) : 0
    };
}

const lab = new Lab({ profileDir: profile, debugPort: 9700 + Math.floor(Math.random() * 200) });
await lab.launch('about:blank');
await lab.setCpu(cpu);
for (const build of builds) {
    const results = [];
    for (let r = 0; r < reps; r++) {
        await openHome(lab, build);
        if (scenario === 'horiz') {
            const n = await lab.eval(
                `(() => { const rows=[...document.querySelectorAll('.media-row')]; return rows.findIndex(r => /Movies/i.test(r.querySelector('.row-title')?.textContent||'') && !/My Media/.test(r.textContent)); })()`
            );
            for (let i = 0; i < Math.max(1, n); i++) {
                await lab.key('down');
                await sleep(400);
            }
            await sleep(1500);
        }
        const ev = await capture(lab, async () => {
            const keys =
                scenario === 'horiz'
                    ? [...Array(10).fill('right'), ...Array(10).fill('left')]
                    : [...Array(8).fill('down'), ...Array(8).fill('up')];
            for (const k of keys) {
                await lab.key(k);
                await sleep(150);
            }
        });
        const shots = ev
            .filter((e) => e.name === 'Screenshot' && e.args?.snapshot)
            .map((e) => ({ ts: e.ts, data: e.args.snapshot }))
            .sort((a, b) => a.ts - b.ts);
        if (shots.length < 5) {
            console.log(`${build}: only ${shots.length} screenshots captured`);
            continue;
        }
        const prof = await profiles(lab, shots, scenario === 'horiz' ? 'x' : 'y');
        const scale = scenario === 'horiz' ? 1920 / prof[0].w : 1080 / prof[0].h;
        const frames = shots.map((s, i) => ({ ts: s.ts, prof: prof[i].prof }));
        results.push(analyse(frames, scale));
    }
    for (const res of results) {
        console.log(
            `${scenario.padEnd(6)} ${build.padEnd(10)} cpu${cpu}  frames ${res.frames}  motion ${res.motionFrames}  STALLS ${res.stallPct}%  gaps>25ms ${res.gapPct}%  jerk ${res.jerk}`
        );
    }
}
await lab.close();
