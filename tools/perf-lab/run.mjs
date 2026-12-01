/**
 * Litefin perf lab — scenario runner.
 *
 *   node tools/perf-lab/run.mjs --build base --build foundation [--cpu 1,4] [--reps 2] [--only home-vert,library]
 *       [--profile <dir>] [--port 8097] [--prefs '{"pref:x":"y"}'] [--trace]
 *
 * Expects the mock server to serve each build at /app/<name>/ and a profile that is
 * already logged in (run `node tools/perf-lab/run.mjs --login --build <any>` once).
 * Prints one line per scenario × build × cpu (median over reps) and writes JSON next to
 * the profile.
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { Lab, sleep, summarise } from './lab.mjs';

const argv = process.argv.slice(2);
const multi = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
const one = (name, def) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : def);
const builds = multi('--build');
const cpus = one('--cpu', '1').split(',').map(Number);
const reps = Number(one('--reps', '2'));
const only = one('--only', null)?.split(',');
const port = Number(one('--port', '8097'));
const profile = one('--profile', path.join(os.tmpdir(), 'litefin-perf-lab-profile'));
const prefs = JSON.parse(one('--prefs', '{}'));
const wantTrace = argv.includes('--trace');
const injectCss = one('--css', null); // CSS text injected after each page load (A/B experiments)
const base = `http://127.0.0.1:${port}`;

const TEMPO = 150; // Thomas's measured real tempo between presses

async function press(lab, key, n, gap = TEMPO) {
    for (let i = 0; i < n; i++) {
        await lab.key(key);
        await sleep(gap);
    }
}

async function inject(lab) {
    if (!injectCss) return;
    await lab.eval(
        `(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(injectCss)}; document.head.appendChild(s); return true; })()`
    );
}

async function openHome(lab, build) {
    await lab.goto(`${base}/app/${build}/index.html#/home`);
    await lab.waitFor(`location.hash === '#/home' && !!document.querySelector('.media-row .media-card')`, 30000);
    await lab.waitFor(`document.querySelectorAll('.media-row .media-card').length > 20`, 15000);
    await inject(lab);
    await sleep(6000); // startup work (images, hero, prewarm) settles
}

async function measured(lab, fn) {
    await lab.startRecorder();
    if (wantTrace) await lab.startTrace();
    await fn();
    await sleep(900);
    const trace = wantTrace ? await lab.stopTrace() : null;
    if (trace && one('--savetrace', null)) fs.writeFileSync(one('--savetrace'), JSON.stringify(trace));
    const rec = await lab.stopRecorder();
    return summarise(rec, trace);
}

const SCENARIOS = {
    // Rows vertically at Thomas's tempo, down through all rows and back up to the hero
    'home-vert': async (lab, build) => {
        await openHome(lab, build);
        return measured(lab, async () => {
            await press(lab, 'down', 8);
            await press(lab, 'up', 9);
        });
    },
    // Held key (key repeat ~110 ms)
    'home-held': async (lab, build) => {
        await openHome(lab, build);
        return measured(lab, async () => {
            await press(lab, 'down', 8, 110);
            await press(lab, 'up', 9, 110);
        });
    },
    // Horizontal through a long row (Latest Movies is the 3rd content row in the mock)
    'home-horiz': async (lab, build) => {
        await openHome(lab, build);
        const n = await lab.eval(
            `(() => { const rows=[...document.querySelectorAll('.media-row')]; return rows.findIndex(r => /Movies/i.test(r.querySelector('.row-title')?.textContent||'') && !/My Media/.test(r.textContent)); })()`
        );
        await press(lab, 'down', Math.max(1, n), 400);
        await sleep(1500);
        return measured(lab, async () => {
            await press(lab, 'right', 12);
            await press(lab, 'left', 12);
        });
    },
    // Library grid vertical
    library: async (lab, build) => {
        await openHome(lab, build);
        const viewId = await lab.eval(`document.querySelector('.media-row .media-card')?.dataset.itemId`);
        await lab.goto(`${base}/app/${build}/index.html#/library/${viewId}`);
        await lab.waitFor(`document.querySelectorAll('.library-grid .media-card').length > 20`, 30000);
        await inject(lab);
        await sleep(4000);
        return measured(lab, async () => {
            await press(lab, 'down', 8);
            await press(lab, 'up', 8);
        });
    },
    // Back from Details to the Library grid (page transition)
    'library-back': async (lab, build) => {
        await openHome(lab, build);
        const viewId = await lab.eval(`document.querySelector('.media-row .media-card')?.dataset.itemId`);
        await lab.goto(`${base}/app/${build}/index.html#/library/${viewId}`);
        await lab.waitFor(`document.querySelectorAll('.library-grid .media-card').length > 20`, 30000);
        await sleep(3000);
        await press(lab, 'down', 3, 400);
        await sleep(1500);
        await lab.key('enter');
        await lab.waitFor(`location.hash.startsWith('#/details')`, 10000, 50);
        await sleep(3000);
        return measured(lab, async () => {
            await lab.key('back');
            await lab.waitFor(`location.hash.startsWith('#/library')`, 10000, 50);
            await sleep(2500);
        });
    },
    // Open details from Home and come back: page transitions
    'details-back': async (lab, build) => {
        await openHome(lab, build);
        await press(lab, 'down', 1, 400);
        await sleep(1200);
        return measured(lab, async () => {
            await lab.key('enter');
            await lab.waitFor(`location.hash.startsWith('#/details')`, 10000, 50);
            await sleep(2500);
            await lab.key('back');
            await lab.waitFor(`location.hash === '#/home'`, 10000, 50);
            await sleep(2500);
        });
    }
};

async function login(lab, build) {
    await lab.goto(`${base}/app/${build}/index.html`);
    await sleep(4000);
    if ((await lab.eval('location.hash')) === '#/login') {
        await lab.eval(
            `(() => { const i=document.querySelector('input'); if(!i) return false; i.focus(); i.value='${base}'; i.dispatchEvent(new Event('input',{bubbles:true})); [...document.querySelectorAll('button')].find(b=>/Connect/.test(b.textContent))?.click(); return true; })()`
        );
        await sleep(4000);
        await lab.key('enter');
        await sleep(6000);
    }
    console.log('login ->', await lab.eval('location.hash'));
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const lab = new Lab({
    profileDir: profile,
    debugPort: 9333 + Math.floor(Math.random() * 300),
    gpuRaster: argv.includes('--gpu-raster')
});
await lab.launch('about:blank');
if (argv.includes('--login')) {
    await login(lab, builds[0]);
    await lab.close();
    process.exit(0);
}
if (Object.keys(prefs).length) {
    await lab.goto(`${base}/app/${builds[0]}/index.html#/home`);
    await sleep(3000);
    await lab.eval(
        `(() => { const p=${JSON.stringify(prefs)}; for (const k in p) { if (p[k] === null) localStorage.removeItem(k); else localStorage.setItem(k, p[k]); } return true; })()`
    );
}
const results = [];
const names = Object.keys(SCENARIOS).filter((n) => !only || only.includes(n));
for (const name of names) {
    for (const cpu of cpus) {
        for (const build of builds) {
            await lab.setCpu(cpu);
            const runs = [];
            for (let r = 0; r < reps; r++) {
                try {
                    runs.push(await SCENARIOS[name](lab, build));
                } catch (e) {
                    console.log(`  ${name}/${build}/cpu${cpu} rep ${r} failed: ${e.message}`);
                }
            }
            if (!runs.length) continue;
            const agg = {};
            for (const k of Object.keys(runs[0])) agg[k] = median(runs.map((x) => x[k]));
            results.push({ name, build, cpu, ...agg, runs });
            const t =
                agg.frames !== undefined
                    ? `  | jank ${String(agg.jankPct).padStart(4)}%  dropped ${String(agg.droppedPct).padStart(4)}% partial ${String(agg.partialPct).padStart(4)}%  key busy ${agg.keyBusyMedian}/${agg.keyBusyMax}ms`
                    : '';
            console.log(
                `${name.padEnd(13)} ${build.padEnd(12)} cpu${cpu}  main slow ${String(agg.mainSlowPct).padStart(5)}%  >50ms ${String(agg.mainOver50).padStart(3)}  worst ${String(agg.mainWorst).padStart(4)}ms  long ${agg.longTasks} (worst ${agg.longWorst}ms)${t}`
            );
        }
    }
}
if (lab.consoleErrors.length) console.log('page errors:', [...new Set(lab.consoleErrors)].slice(0, 10));
await lab.setCpu(1);
await lab.close();
const out = path.join(path.dirname(profile), `results-${Date.now()}.json`);
fs.writeFileSync(out, JSON.stringify(results, null, 1));
console.log('saved', out);
