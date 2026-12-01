/**
 * Litefin perf lab — open a build in a visible Chrome window that behaves like a TV.
 *
 * Tizen 9 user agent, 1920x1080 viewport, software raster and CPU throttling (default 8x,
 * roughly a Samsung QN90D), with Chrome's FPS meter on. Use the keyboard as the remote:
 * arrows = D-pad, Enter = OK, Escape/Backspace = Back. Close the window to stop.
 *
 * In this terminal: type  r  + Enter to record the next N seconds (--record-seconds, default 20)
 * while you use the app. The trace is saved (open it in Chrome DevTools > Performance) and a
 * report is printed: stalled frames during motion (from the frames actually shown), Chrome's
 * dropped frames, and every main-thread hitch over 50 ms with its main causes.
 *
 *   node tools/perf-lab/tv-browser.mjs [--url http://127.0.0.1:8097/app/perf/index.html] [--cpu 8]
 *       [--no-fps] [--record-seconds 20] [--profile <dir>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Lab, sleep } from './lab.mjs';
import { profiles, analyse, frameAndTaskReport } from './motion-lib.mjs';

const argv = process.argv.slice(2);
const one = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const url = one('--url', 'http://127.0.0.1:8097/app/perf/index.html');
const cpu = Number(one('--cpu', '8'));
const recordSeconds = Number(one('--record-seconds', '20'));
const profile = one('--profile', path.join(os.homedir(), '.litefin-tv-browser'));
const outDir = path.resolve('dist', 'tv-test', 'recordings');

const lab = new Lab({
    profileDir: profile,
    debugPort: 9450 + Math.floor(Math.random() * 40),
    headless: argv.includes('--headless'), // for testing the tool itself
    appWindow: !argv.includes('--headless'),
    cpu
});
await lab.launch(url);

async function showFps() {
    try {
        await lab.cdp.send('DOM.enable');
        await lab.cdp.send('Overlay.enable');
        await lab.cdp.send('Overlay.setShowFPSCounter', { show: true });
    } catch (e) {
        console.log('FPS meter not available:', e.message);
    }
}
if (!argv.includes('--no-fps')) {
    await showFps();
    // The overlay is per document: turn it on again after reloads
    lab.cdp.on('Page.loadEventFired', () => showFps());
}

let recording = false;
async function record() {
    if (recording) return;
    recording = true;
    const ev = [];
    const handler = (p) => ev.push(...p.value);
    lab.cdp.listeners.set('Tracing.dataCollected', [handler]);
    await lab.cdp.send('Tracing.start', {
        traceConfig: {
            includedCategories: [
                'devtools.timeline',
                'disabled-by-default-devtools.timeline',
                'disabled-by-default-devtools.screenshot',
                'toplevel',
                'benchmark',
                'cc',
                'v8.execute',
                'blink'
            ],
            recordMode: 'recordContinuously'
        },
        transferMode: 'ReportEvents'
    });
    console.log(`Recording ${recordSeconds} s — use the app now...`);
    await sleep(recordSeconds * 1000);
    const done = new Promise((r) => lab.cdp.listeners.set('Tracing.tracingComplete', [r]));
    await lab.cdp.send('Tracing.end');
    await done;
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `trace-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ traceEvents: ev }));
    console.log(`Saved ${file} (open in Chrome DevTools > Performance > Load profile)`);

    const rep = frameAndTaskReport(ev);
    const shots = ev
        .filter((e) => e.name === 'Screenshot' && e.args?.snapshot)
        .map((e) => ({ ts: e.ts, data: e.args.snapshot }))
        .sort((a, b) => a.ts - b.ts);
    if (shots.length > 5) {
        const prof = await profiles(lab, shots, 'xy');
        const frames = shots.map((s, i) => ({ ts: s.ts, y: prof[i].y, x: prof[i].x }));
        const m = analyse(frames, 1080 / prof[0].h, true);
        console.log(
            `Motion: ${m.motionFrames} moving frames, STALLED ${m.stallPct}% (frames shown twice while moving), jerk ${m.jerk}` +
                (m.stallTimes.length
                    ? `\n  stalls at: ${m.stallTimes.map((t) => ((t - rep.t0) / 1e6).toFixed(1) + 's').join(', ')}`
                    : '')
        );
    }
    console.log(`Chrome frames: ${rep.frames}, dropped ${rep.droppedPct}%`);
    if (rep.long.length) {
        console.log('Main-thread hitches > 50 ms:');
        for (const t of rep.long)
            console.log(`  ${(t.at / 1000).toFixed(1)}s  ${t.ms.toFixed(0)} ms  ${t.causes.join(', ')}`);
    } else {
        console.log('No main-thread hitches > 50 ms.');
    }
    recording = false;
    console.log('Type r + Enter to record again.');
}

console.log(`TV window open: ${url}`);
console.log(`CPU ${cpu}x slower, Tizen 9 user agent, 1920x1080. Arrows = D-pad, Enter = OK, Esc/Backspace = Back.`);
console.log(`Type r + Enter here to record ${recordSeconds} s of use. Close the window (Alt+F4) to stop.`);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
    if (line.trim().toLowerCase() === 'r') record().catch((e) => console.log('Recording failed:', e.message));
});
await new Promise((resolve) => {
    lab.cdp.ws.addEventListener('close', resolve);
    lab.proc.on('exit', resolve);
});
process.exit(0);
