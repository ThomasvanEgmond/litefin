/**
 * Litefin perf lab — drive a built client in headless Chrome as if it were a TV.
 *
 * - Chrome runs with a Tizen user agent at 1920x1080, so platformInfo takes the TV paths.
 * - Keys are sent through the DevTools protocol (same events a remote produces).
 * - Two frame measurements per run:
 *     main     — requestAnimationFrame intervals on the main thread (JS-driven motion
 *                stalls when these are late),
 *     display  — gaps between Display::DrawAndSwap trace events while the screen is
 *                changing (what the viewer sees; compositor-driven motion keeps going
 *                even when the main thread is late).
 * - CPU throttling (--cpu 4) approximates older TVs (main thread only).
 *
 * Library usage: import { Lab } from './lab.mjs'. CLI: see scenarios.mjs.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CHROME_CANDIDATES = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
];
export const TIZEN_UA =
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36 (KHTML, like Gecko) 120.0.6099.5/9.0 TV Safari/537.36';

const KEYS = {
    left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    back: { key: 'XF86Back', code: '', keyCode: 10009 }
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.id = 0;
        this.pending = new Map();
        this.listeners = new Map();
        this.ready = new Promise((res, rej) => {
            this.ws.onopen = res;
            this.ws.onerror = rej;
        });
        this.ws.onmessage = (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { res, rej } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
            } else if (msg.method) {
                for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
            }
        };
    }
    send(method, params = {}) {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params }));
        return new Promise((res, rej) => this.pending.set(id, { res, rej }));
    }
    on(method, fn) {
        if (!this.listeners.has(method)) this.listeners.set(method, []);
        this.listeners.get(method).push(fn);
    }
    close() {
        try {
            this.ws.close();
        } catch {}
    }
}

export class Lab {
    constructor({ profileDir, debugPort = 9333, headless = true, cpu = 1, gpuRaster = false, appWindow = false } = {}) {
        this.appWindow = appWindow;
        this.gpuRaster = gpuRaster;
        this.profileDir = profileDir;
        this.debugPort = debugPort;
        this.headless = headless;
        this.cpu = cpu;
    }

    async launch(url) {
        const exe = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
        if (!exe) throw new Error('No Chrome/Edge found');
        fs.mkdirSync(this.profileDir, { recursive: true });
        const flags = [
            `--remote-debugging-port=${this.debugPort}`,
            `--user-data-dir=${this.profileDir}`,
            this.appWindow ? '--window-size=1920,1200' : '--window-size=1920,1080',
            '--force-device-scale-factor=1',
            `--user-agent=${TIZEN_UA}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions',
            '--autoplay-policy=no-user-gesture-required',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--hide-scrollbars'
        ];
        if (this.headless) flags.push('--headless=new');
        // TVs rasterize on the CPU (software raster); match that unless asked otherwise
        if (!this.gpuRaster) flags.push('--disable-gpu-rasterization');
        // Visible TV window: chromeless app window, maximized; otherwise a plain tab
        if (this.appWindow) flags.push('--start-maximized', `--app=${url || 'about:blank'}`);
        else flags.push(url || 'about:blank');
        this.proc = spawn(exe, flags, { stdio: 'ignore' });
        for (let i = 0; i < 50; i++) {
            try {
                const list = await (await fetch(`http://127.0.0.1:${this.debugPort}/json/list`)).json();
                const pageT = list.find((t) => t.type === 'page');
                if (pageT) {
                    this.cdp = new Cdp(pageT.webSocketDebuggerUrl);
                    await this.cdp.ready;
                    break;
                }
            } catch {}
            await sleep(200);
        }
        if (!this.cdp) throw new Error('Chrome did not expose a page target');
        await this.cdp.send('Page.enable');
        await this.cdp.send('Runtime.enable');
        await this.cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 1920,
            height: 1080,
            deviceScaleFactor: 1,
            mobile: false
        });
        await this.cdp.send('Emulation.setUserAgentOverride', { userAgent: TIZEN_UA });
        if (this.cpu > 1) await this.cdp.send('Emulation.setCPUThrottlingRate', { rate: this.cpu });
        this.consoleErrors = [];
        this.cdp.on('Runtime.exceptionThrown', (p) =>
            this.consoleErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text)
        );
        this.cdp.on('Runtime.consoleAPICalled', (p) => {
            if (p.type === 'error') this.consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' '));
        });
        return this;
    }

    async setCpu(rate) {
        this.cpu = rate;
        await this.cdp.send('Emulation.setCPUThrottlingRate', { rate });
    }

    async goto(url) {
        await this.cdp.send('Page.navigate', { url });
    }

    async eval(expr) {
        const r = await this.cdp.send('Runtime.evaluate', {
            expression: expr,
            awaitPromise: true,
            returnByValue: true
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
    }

    async waitFor(expr, timeoutMs = 20000, stepMs = 200) {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
            try {
                if (await this.eval(expr)) return true;
            } catch {}
            await sleep(stepMs);
        }
        return false;
    }

    async key(name) {
        const k = KEYS[name];
        const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
        await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
        await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    }

    async type(text) {
        await this.cdp.send('Input.insertText', { text });
    }

    async screenshot(file) {
        const r = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
        return file;
    }

    // ------------------------------------------------------------------
    // Measurement
    // ------------------------------------------------------------------
    async startRecorder() {
        await this.eval(`(() => {
            const R = window.__lab = { frames: [], keys: [], long: [] };
            const loop = (t) => { R.frames.push(t); R.raf = requestAnimationFrame(loop); };
            R.raf = requestAnimationFrame(loop);
            R.onKey = (e) => R.keys.push(performance.now());
            document.addEventListener('keydown', R.onKey, true);
            try {
                R.obs = new PerformanceObserver((l) => { for (const e of l.getEntries()) R.long.push([e.startTime, e.duration]); });
                R.obs.observe({ type: 'longtask', buffered: false });
            } catch (e) {}
            return true;
        })()`);
    }

    async stopRecorder() {
        return this.eval(`(() => {
            const R = window.__lab; cancelAnimationFrame(R.raf);
            document.removeEventListener('keydown', R.onKey, true);
            try { R.obs.disconnect(); } catch (e) {}
            return { frames: R.frames, keys: R.keys, long: R.long };
        })()`);
    }

    async startTrace() {
        this._traceEvents = [];
        this.cdp.on('Tracing.dataCollected', (p) => this._traceEvents.push(...p.value));
        await this.cdp.send('Tracing.start', {
            traceConfig: {
                includedCategories: ['viz', 'benchmark', 'devtools.timeline', 'toplevel'],
                recordMode: 'recordContinuously'
            },
            transferMode: 'ReportEvents'
        });
    }

    async stopTrace() {
        const done = new Promise((r) => this.cdp.on('Tracing.tracingComplete', r));
        await this.cdp.send('Tracing.end');
        await done;
        return this._traceEvents;
    }

    async close() {
        try {
            await this.cdp.send('Browser.close');
        } catch {}
        this.cdp?.close();
        try {
            this.proc?.kill();
        } catch {}
    }
}

/**
 * Summarise one measured window.
 * main.slow  = rAF intervals > 20 ms between the first key and 0.8 s after the last key.
 * display    = DrawAndSwap gaps > 25 ms inside the same window, counted only between
 *              consecutive swaps less than 120 ms apart (idle pauses are not misses).
 */
export function summarise(rec, traceEvents) {
    const t0 = rec.keys[0];
    const t1 = rec.keys[rec.keys.length - 1] + 800;
    const fr = rec.frames.filter((t) => t >= t0 && t <= t1);
    const d = [];
    for (let i = 1; i < fr.length; i++) d.push(fr[i] - fr[i - 1]);
    const slow = d.filter((x) => x > 20);
    const long = rec.long.filter(([s]) => s >= t0 && s <= t1);
    const out = {
        keys: rec.keys.length,
        mainFrames: d.length,
        mainSlowPct: d.length ? +((100 * slow.length) / d.length).toFixed(1) : 0,
        mainWorst: d.length ? +d.reduce((a, b) => Math.max(a, b), 0).toFixed(0) : 0,
        mainOver50: d.filter((x) => x > 50).length,
        longTasks: long.length,
        longWorst: long.length ? +long.reduce((a, l) => Math.max(a, l[1]), 0).toFixed(0) : 0
    };
    if (traceEvents && traceEvents.length) {
        const mainT = traceEvents.find((e) => e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
        const isMain = (e) => mainT && e.pid === mainT.pid && e.tid === mainT.tid;
        const keyTs = traceEvents
            .filter((e) => e.name === 'EventDispatch' && e.args?.data?.type === 'keydown' && e.ph === 'X')
            .map((e) => e.ts)
            .sort((a, b) => a - b);
        if (keyTs.length) {
            const w0 = keyTs[0];
            const w1 = keyTs[keyTs.length - 1] + 800000;
            // Display: Chrome's own frame verdicts (the DevTools "Frames" track). A dropped
            // frame is one the compositor wanted to show but could not produce in time.
            const frames = traceEvents.filter(
                (e) =>
                    e.name === 'PipelineReporter' && e.ph === 'b' && e.ts >= w0 && e.ts <= w1 && e.args?.frame_reporter
            );
            const counted = frames.filter((e) => /PRESENTED|DROPPED/.test(e.args.frame_reporter.state));
            const dropped = counted.filter((e) => e.args.frame_reporter.state === 'STATE_DROPPED');
            const partial = counted.filter((e) => e.args.frame_reporter.state === 'STATE_PRESENTED_PARTIAL');
            out.frames = counted.length;
            const janky = counted.filter((e) => e.args.frame_reporter.affects_smoothness);
            out.jankPct = counted.length ? +((100 * janky.length) / counted.length).toFixed(1) : 0;
            out.droppedPct = counted.length ? +((100 * dropped.length) / counted.length).toFixed(1) : 0;
            out.partialPct = counted.length ? +((100 * partial.length) / counted.length).toFixed(1) : 0;
            // Main-thread busy time per key press (top-level tasks within 100 ms after keydown)
            const tasks = traceEvents.filter(
                (e) => e.ph === 'X' && e.name === 'ThreadControllerImpl::RunTask' && isMain(e)
            );
            const perKey = keyTs.map(
                (k) =>
                    tasks.filter((t) => t.ts >= k - 1000 && t.ts <= k + 100000).reduce((acc, t) => acc + t.dur, 0) /
                    1000
            );
            const sorted = [...perKey].sort((a, b) => a - b);
            out.keyBusyMedian = +sorted[Math.floor(sorted.length / 2)].toFixed(1);
            out.keyBusyMax = +sorted[sorted.length - 1].toFixed(1);
        }
    }
    return out;
}
