#!/usr/bin/env node
/* eslint-env node */
/**
 * ============================================================================
 * Litefin - framecheck: how smooth does the app look while it moves?
 * ============================================================================
 * Connects to the app over Chrome DevTools (CDP), presses D-pad keys on the
 * current screen and counts, from a trace, how often the SCREEN showed the same
 * image twice while something was moving. See documentations/Performance-Testing.md.
 *
 * Run with (Node 22+, no packages needed):
 *   node scripts/framecheck.mjs --port 9222
 *   node scripts/framecheck.mjs --port 9222 --keys r9,l9 --label sideways
 *   node scripts/framecheck.mjs --port 9222 --hz-only
 *   node scripts/framecheck.mjs --trace saved-trace.json
 *
 * Options:
 *   --port <n>       DevTools port (default 9222)
 *   --host <h>       DevTools host (default 127.0.0.1)
 *   --target <text>  pick the page whose URL contains this text (default: the first page)
 *   --keys <list>    bursts of presses, one trace per burst: d=down u=up l=left r=right,
 *                    e.g. "d10,u10" (default). Keep bursts at ~12 presses or less.
 *   --gap <ms>       time between presses (default 175)
 *   --hold           do not wait for the app between presses, like a held remote button
 *   --settle <ms>    how long after a press still counts as motion (default 420)
 *   --runs <n>       how often to repeat all bursts (default 3)
 *   --route <hash>   open this route first, e.g. "#/home" (default: stay where the app is)
 *   --label <text>   name for this measurement in the output
 *   --out <file>     append one JSON line per burst to this file
 *   --hz-only        only measure the display refresh rate
 *   --force          measure even when the display is not at ~60 Hz
 *   --trace <file>   analyse a saved trace ({ traceEvents: [...] }) instead of connecting
 *   --save <prefix>  save every burst's trace as <prefix>-<run>-<burst>.json
 * ============================================================================
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const CATEGORIES = ['toplevel', 'viz', 'benchmark', 'devtools.timeline', 'disabled-by-default-devtools.timeline.frame'];
const KEYS = {
    d: ['ArrowDown', 40],
    u: ['ArrowUp', 38],
    l: ['ArrowLeft', 37],
    r: ['ArrowRight', 39]
};
/** Frame events that mark a new image, best first. Older engines lack the first two. */
const FRAME_EVENTS = ['SwapEndToPresentationCompositorFrame', 'Display::DrawAndSwap', 'DrawFrame'];
/** Main-thread task events, best first (names differ between Chromium versions). */
const TASK_EVENTS = [
    'ThreadControllerImpl::RunTask',
    'TaskQueueManager::ProcessTaskFromWorkQueue',
    'MessageLoop::RunTask'
];
const LONG_TASK_US = 50000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pct = (part, whole) => (whole ? ((100 * part) / whole).toFixed(1) + '%' : '-');

/**
 * Timestamps (us) of the frames the trace shows, deduplicated and sorted.
 * Presentation events come from several clients with the same timestamp.
 * @param {Array<Object>} events
 * @returns {{ name: string|null, times: number[] }}
 */
export function frameTimes(events) {
    for (const name of FRAME_EVENTS) {
        const times = new Set();
        for (const e of events) {
            if (e.name !== name) continue;
            if (name === 'SwapEndToPresentationCompositorFrame' ? e.ph === 'e' : e.ph === 'X' || e.ph === 'I') {
                times.add(e.ts);
            }
        }
        if (times.size > 1) return { name, times: [...times].sort((a, b) => a - b) };
    }
    return { name: null, times: [] };
}

/**
 * Keydown dispatch events in the page (us), sorted.
 * @param {Array<Object>} events
 * @returns {Array<Object>}
 */
export function keyEvents(events) {
    return events
        .filter((e) => e.name === 'EventDispatch' && e.args && e.args.data && e.args.data.type === 'keydown')
        .sort((a, b) => a.ts - b.ts);
}

/**
 * Motion windows: from 30 ms after each press until `settleMs` after it, merged.
 * Frames outside them are idle time, not hitches.
 * @param {number[]} keyTimes - us
 * @param {number} settleMs
 * @returns {Array<[number, number]>}
 */
export function motionWindows(keyTimes, settleMs) {
    const windows = [];
    for (const k of keyTimes) {
        const start = k + 30000;
        const end = k + settleMs * 1000;
        const last = windows[windows.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else windows.push([start, end]);
    }
    return windows;
}

/**
 * Display rate from frame intervals between 10 and 30 ms (median), in Hz; 0 when unknown.
 * @param {number[]} times - us
 * @returns {number}
 */
export function displayHz(times) {
    const gaps = [];
    for (let i = 1; i < times.length; i++) {
        const d = times[i] - times[i - 1];
        if (d > 10000 && d < 30000) gaps.push(d);
    }
    if (gaps.length < 10) return 0;
    gaps.sort((a, b) => a - b);
    return Math.round(1e6 / gaps[gaps.length >> 1]);
}

/**
 * Counts what the screen showed inside the motion windows.
 *
 * Presentation times line up with the display refresh, so each one maps to a
 * refresh slot. A slot without a new frame between two presented frames means
 * the screen showed the previous image again: a visible hitch.
 *
 * @param {Array<Object>} events - trace events
 * @param {Array<[number, number]>} windows - us
 * @param {number} [hz=60] - display rate the slots are counted at
 * @returns {Object}
 */
export function analyse(events, windows, hz = 60) {
    const inWindow = (ts) => windows.some(([a, b]) => ts >= a && ts <= b);
    const { name: frameEvent, times } = frameTimes(events);
    const period = 1e6 / hz;
    const slot = (ts) => Math.round((ts - (times[0] || 0)) / period);
    let slots = 0;
    let repeats = 0;
    let worst = 1;
    for (let i = 1; i < times.length; i++) {
        if (!inWindow(times[i - 1])) continue;
        const gap = slot(times[i]) - slot(times[i - 1]);
        // 0: two frames in one slot (the next slot shows up as empty); > 6: idle, not motion
        if (gap <= 0 || gap > 6) continue;
        slots += gap;
        if (gap >= 2) {
            repeats += gap - 1;
            worst = Math.max(worst, gap);
        }
    }

    // Chrome's own verdict per frame (newer engines): dropped = never shown, partial = without the main-thread update
    let verdicts = 0;
    let dropped = 0;
    let partial = 0;
    for (const e of events) {
        if (e.name !== 'PipelineReporter' || e.ph !== 'b' || !inWindow(e.ts)) continue;
        const state = e.args && e.args.chrome_frame_reporter && e.args.chrome_frame_reporter.state;
        if (!state || state === 'STATE_NO_UPDATE_DESIRED') continue;
        verdicts++;
        if (state === 'STATE_DROPPED') dropped++;
        else if (state === 'STATE_PRESENTED_PARTIAL') partial++;
    }

    // Long main-thread tasks: the main thread is the one that handled the key presses
    const keys = keyEvents(events);
    const main = keys[0];
    const longTasks = [];
    if (main) {
        const taskName = TASK_EVENTS.find((n) => events.some((e) => e.name === n && e.tid === main.tid));
        for (const e of events) {
            if (e.name !== taskName || e.ph !== 'X' || e.pid !== main.pid || e.tid !== main.tid) continue;
            if (e.dur > LONG_TASK_US && inWindow(e.ts)) longTasks.push(Math.round(e.dur / 1000));
        }
    }

    return {
        frameEvent,
        keys: keys.length,
        slots,
        repeats,
        worst,
        verdicts,
        dropped,
        partial,
        longTasks: longTasks.length,
        longestTask: longTasks.length ? Math.max(...longTasks) : 0,
        hzInMotion: displayHz(times)
    };
}

/**
 * One line of output for a result.
 * @param {Object} r
 * @returns {string}
 */
export function describe(r) {
    const source =
        r.frameEvent === 'SwapEndToPresentationCompositorFrame' ? '' : ` [from ${r.frameEvent || 'no frame events'}]`;
    const chrome = r.verdicts
        ? `chrome dropped ${pct(r.dropped, r.verdicts)} partial ${pct(r.partial, r.verdicts)}`
        : 'chrome verdicts n/a';
    const longs = r.longTasks ? `${r.longTasks} (longest ${r.longestTask} ms)` : '0';
    return (
        `keys ${r.keys} | repeated ${r.repeats}/${r.slots} slots = ${pct(r.repeats, r.slots)}, worst ${r.worst} in a row` +
        ` | ${chrome} | long tasks ${longs} | ${r.hzInMotion || '?'} Hz${source}`
    );
}

/** Adds result `r` into the running total `sum`. */
function addUp(sum, r) {
    for (const k of ['keys', 'slots', 'repeats', 'verdicts', 'dropped', 'partial', 'longTasks'])
        sum[k] = (sum[k] || 0) + r[k];
    sum.worst = Math.max(sum.worst || 1, r.worst);
    sum.longestTask = Math.max(sum.longestTask || 0, r.longestTask);
    sum.hzInMotion = sum.hzInMotion ? Math.min(sum.hzInMotion, r.hzInMotion || sum.hzInMotion) : r.hzInMotion;
    sum.frameEvent = sum.frameEvent || r.frameEvent;
    return sum;
}

/**
 * Minimal CDP client over Node's built-in WebSocket.
 * @param {Object} opts
 * @returns {Promise<Object>}
 */
async function connect({ host, port, target }) {
    if (typeof WebSocket !== 'function') throw new Error('Node 22 or newer is needed (built-in WebSocket).');
    const list = await (await fetch(`http://${host}:${port}/json/list`)).json();
    const page = list.find((p) => p.type === 'page' && (!target || p.url.includes(target)));
    if (!page) throw new Error(`No page found on ${host}:${port}` + (target ? ` with "${target}" in its URL` : ''));
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error('Could not open the DevTools connection (is DevTools open elsewhere?)'));
    });
    let id = 0;
    const pending = new Map();
    const cdp = { events: [], traceDone: null, url: page.url };
    ws.onmessage = (msg) => {
        const d = JSON.parse(msg.data);
        if (d.id && pending.has(d.id)) {
            pending.get(d.id)(d);
            pending.delete(d.id);
        }
        if (d.method === 'Tracing.dataCollected') for (const e of d.params.value) cdp.events.push(e);
        if (d.method === 'Tracing.tracingComplete' && cdp.traceDone) cdp.traceDone();
    };
    cdp.send = (method, params = {}) =>
        new Promise((resolve) => {
            const i = ++id;
            pending.set(i, resolve);
            ws.send(JSON.stringify({ id: i, method, params }));
        });
    cdp.evaluate = async (expression) => {
        const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        return r.result && r.result.result ? r.result.result.value : undefined;
    };
    cdp.press = async (key, wait) => {
        const [name, code] = KEYS[key];
        const base = { key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
        const down = cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
        const up = cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        if (wait) await Promise.all([down, up]);
    };
    cdp.startTrace = async () => {
        cdp.events = [];
        const config = {
            transferMode: 'ReportEvents',
            traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: CATEGORIES }
        };
        let r = await cdp.send('Tracing.start', config);
        if (r.error) {
            // A trace from an earlier, interrupted run is still going: end it and start again
            await cdp.stopTrace();
            r = await cdp.send('Tracing.start', config);
            if (r.error) throw new Error('Tracing.start failed: ' + r.error.message);
        }
        await sleep(300);
    };
    cdp.stopTrace = async () => {
        const done = new Promise((resolve) => (cdp.traceDone = resolve));
        await cdp.send('Tracing.end');
        await Promise.race([done, sleep(45000)]);
        cdp.traceDone = null;
        return cdp.events;
    };
    cdp.close = () => ws.close();
    return cdp;
}

/**
 * Display refresh rate while a tiny element moves on the compositor for 1.5 s.
 * The app's own requestAnimationFrame cannot see this: on Samsung TVs it says 60 at 50 Hz too.
 * @param {Object} cdp
 * @returns {Promise<number>}
 */
async function measureHz(cdp) {
    await cdp.evaluate(`(function () {
        var d = document.createElement('div');
        d.id = '__framecheck-probe';
        d.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;pointer-events:none;' +
            'z-index:2147483647;will-change:transform';
        document.body.appendChild(d);
        var frames = [{ transform: 'translateX(0)' }, { transform: 'translateX(1px)' }];
        if (typeof d.animate === 'function') {
            d.animate(frames, { duration: 500, iterations: Infinity, direction: 'alternate' });
        } else {
            var s = document.createElement('style');
            s.id = '__framecheck-style';
            s.textContent = '@keyframes __framecheck { from { transform: translateX(0) } to { transform: translateX(1px) } }';
            document.head.appendChild(s);
            d.style.animation = '__framecheck 0.5s linear infinite alternate';
        }
        return 1;
    })()`);
    await cdp.startTrace();
    await sleep(1500);
    const events = await cdp.stopTrace();
    await cdp.evaluate(`(function () {
        ['__framecheck-probe', '__framecheck-style'].forEach(function (id) {
            var n = document.getElementById(id);
            if (n) n.parentNode.removeChild(n);
        });
        return 1;
    })()`);
    const { times } = frameTimes(events);
    return times.length > 10 ? +(((times.length - 1) * 1e6) / (times[times.length - 1] - times[0])).toFixed(1) : 0;
}

/** Parses "d10,u10" into [['d', 10], ['u', 10]]. */
function parseBursts(spec) {
    return spec.split(',').map((token) => {
        const m = /^([dulr])(\d+)$/.exec(token.trim());
        if (!m) throw new Error(`Bad --keys entry "${token}": use d, u, l or r followed by a count, e.g. d10`);
        return [m[1], +m[2]];
    });
}

async function main() {
    const { values: o } = parseArgs({
        options: {
            port: { type: 'string', default: '9222' },
            host: { type: 'string', default: '127.0.0.1' },
            target: { type: 'string' },
            keys: { type: 'string', default: 'd10,u10' },
            gap: { type: 'string', default: '175' },
            hold: { type: 'boolean', default: false },
            settle: { type: 'string', default: '420' },
            runs: { type: 'string', default: '3' },
            route: { type: 'string' },
            label: { type: 'string', default: '' },
            out: { type: 'string' },
            'hz-only': { type: 'boolean', default: false },
            force: { type: 'boolean', default: false },
            trace: { type: 'string' },
            save: { type: 'string' }
        }
    });
    const settle = +o.settle;

    if (o.trace) {
        const data = JSON.parse(readFileSync(o.trace, 'utf8'));
        const events = Array.isArray(data) ? data : data.traceEvents;
        const keys = keyEvents(events).map((e) => e.ts);
        if (!keys.length) throw new Error('The trace has no keydown events (devtools.timeline category missing?)');
        console.log(`${o.trace}: ${describe(analyse(events, motionWindows(keys, settle)))}`);
        return;
    }

    const cdp = await connect({ host: o.host, port: +o.port, target: o.target });
    try {
        const hz = await measureHz(cdp);
        console.log(`Display: ${hz ? hz + ' Hz' : 'unknown (no frame events in the trace)'} | ${cdp.url}`);
        if (o['hz-only']) return;
        if (hz && hz < 56 && !o.force) {
            console.log(
                'The display is not at 60 Hz, so every number would be off by ~17%. On Samsung TVs: play any' +
                    ' 24/30/60 fps video (or enable "Keep the Display at 60 Hz") and try again, or pass --force.'
            );
            process.exitCode = 1;
            return;
        }
        if (o.route) {
            await cdp.evaluate(`(location.hash = ${JSON.stringify(o.route)}, 1)`);
            await sleep(5000);
        }

        const bursts = parseBursts(o.keys);
        const total = {};
        for (let run = 1; run <= +o.runs; run++) {
            for (let b = 0; b < bursts.length; b++) {
                const [key, count] = bursts[b];
                await cdp.startTrace();
                for (let i = 0; i < count; i++) {
                    await cdp.press(key, !o.hold);
                    await sleep(+o.gap);
                }
                await sleep(settle + 200);
                const events = await cdp.stopTrace();
                if (o.save) writeFileSync(`${o.save}-${run}-${b + 1}.json`, JSON.stringify({ traceEvents: events }));
                const keyTimes = keyEvents(events).map((e) => e.ts);
                const r = analyse(events, motionWindows(keyTimes, settle));
                console.log(`run ${run} ${key}${count}: ${describe(r)}`);
                addUp(total, r);
                if (o.out) {
                    const line = {
                        at: new Date().toISOString(),
                        label: o.label,
                        run,
                        burst: `${key}${count}`,
                        hz,
                        ...r
                    };
                    appendFileSync(o.out, JSON.stringify(line) + '\n');
                }
                // Ending a trace makes the app stutter for a moment: let that pass before the next burst
                await sleep(1500);
            }
        }
        console.log(`\n${o.label || 'total'}: ${describe(total)}`);
    } finally {
        cdp.close();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error(err.message);
        process.exitCode = 1;
    });
}
