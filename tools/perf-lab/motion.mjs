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
import { profiles, analyse } from './motion-lib.mjs';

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
