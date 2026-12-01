/**
 * Litefin perf lab — shared analysis of Chrome traces:
 *  - visual motion from the trace's per-frame screenshots (what the viewer sees),
 *  - Chrome's own frame verdicts,
 *  - long main-thread tasks with their main causes.
 */

/**
 * Decode screenshots inside a page and reduce each to 1-D luminance profiles
 * (vertical profile over the content strip, horizontal profile over the middle band).
 * @param {import('./lab.mjs').Lab} lab - any open page can do the decoding
 * @param {{data: string}[]} shots - base64 JPEG screenshots
 * @param {'y'|'x'|'xy'} axis
 */
export async function profiles(lab, shots, axis) {
    const out = [];
    for (let i = 0; i < shots.length; i += 20) {
        const batch = shots.slice(i, i + 20).map((s) => s.data);
        const res = await lab.eval(`(async () => {
            const imgs = ${JSON.stringify(batch)};
            const axis = ${JSON.stringify(axis)};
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
                const y = [], x = [];
                if (axis !== 'x') {
                    const x0 = Math.floor(W * 0.12), x1 = Math.floor(W * 0.95);
                    for (let r = 0; r < H; r++) { let s = 0; for (let k = x0; k < x1; k += 2) { const o = (r * W + k) * 4; s += d[o] + d[o+1] + d[o+2]; } y.push(s); }
                }
                if (axis !== 'y') {
                    const y0 = Math.floor(H * 0.35), y1 = Math.floor(H * 0.85);
                    for (let k = 0; k < W; k++) { let s = 0; for (let r = y0; r < y1; r += 2) { const o = (r * W + k) * 4; s += d[o] + d[o+1] + d[o+2]; } x.push(s); }
                }
                res.push({ w: W, h: H, prof: axis === 'x' ? x : y, y, x });
            }
            return res;
        })()`);
        out.push(...res);
    }
    return out;
}

export function shiftBetween(a, b, maxShift) {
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

const sameProfile = (a, b) => a.every((v, k) => Math.abs(v - b[k]) < 1);

/**
 * Motion statistics from consecutive frames.
 * @param {{ts: number, prof?: number[], y?: number[], x?: number[]}[]} frames - presentation order
 * @param {number} scale - screenshot px -> screen px
 * @param {boolean} [bothAxes=false] - use the larger of the vertical/horizontal shift
 */
export function analyse(frames, scale, bothAxes = false) {
    const steps = [];
    for (let i = 1; i < frames.length; i++) {
        let shift;
        if (bothAxes) {
            const sy = sameProfile(frames[i].y, frames[i - 1].y)
                ? 0
                : shiftBetween(frames[i - 1].y, frames[i].y, 60).shift;
            const sx = sameProfile(frames[i].x, frames[i - 1].x)
                ? 0
                : shiftBetween(frames[i - 1].x, frames[i].x, 60).shift;
            shift = Math.abs(sy) >= Math.abs(sx) ? sy : sx;
        } else {
            shift = sameProfile(frames[i].prof, frames[i - 1].prof)
                ? 0
                : shiftBetween(frames[i - 1].prof, frames[i].prof, 60).shift;
        }
        steps.push({ ts: frames[i].ts, dt: (frames[i].ts - frames[i - 1].ts) / 1000, shift: shift * scale });
    }
    // Motion segments: runs of non-zero shifts, allowing single zero steps inside
    let stalls = 0;
    let gaps = 0;
    let moving = 0;
    let jerkSum = 0;
    let stepSum = 0;
    const stallTimes = [];
    for (let i = 0; i < steps.length; i++) {
        const prev = steps[i - 1];
        const next = steps[i + 1];
        const isMoving = steps[i].shift !== 0;
        const inMotion = isMoving || (prev && next && prev.shift !== 0 && next.shift !== 0);
        if (!inMotion) continue;
        moving++;
        if (!isMoving) {
            stalls++;
            stallTimes.push(steps[i].ts);
        }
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
        jerk: stepSum ? +(jerkSum / stepSum).toFixed(2) : 0,
        stallTimes
    };
}

/**
 * Chrome's frame verdicts and long main-thread tasks with their main causes.
 * @param {object[]} ev - trace events
 */
export function frameAndTaskReport(ev) {
    const mainT = ev.find(
        (e) =>
            e.name === 'thread_name' &&
            e.args?.name === 'CrRendererMain' &&
            ev.some((x) => x.pid === e.pid && x.name === 'UpdateLayoutTree')
    );
    const onMain = (e) => mainT && e.pid === mainT.pid && e.tid === mainT.tid;
    const frames = ev.filter((e) => e.name === 'PipelineReporter' && e.ph === 'b' && e.args?.frame_reporter);
    const counted = frames.filter((e) => /PRESENTED|DROPPED/.test(e.args.frame_reporter.state));
    const dropped = counted.filter((e) => e.args.frame_reporter.state === 'STATE_DROPPED').length;
    // Loop, not Math.min(...array): traces have hundreds of thousands of events
    let t0 = Infinity;
    for (const e of ev) if (e.ts > 0 && e.ts < t0 && onMain(e)) t0 = e.ts;
    const tasks = ev
        .filter((e) => e.ph === 'X' && e.name === 'ThreadControllerImpl::RunTask' && onMain(e) && e.dur > 50000)
        .sort((a, b) => a.ts - b.ts);
    const long = tasks.map((t) => {
        const inner = ev.filter((e) => onMain(e) && e.ph === 'X' && e.ts >= t.ts && e.ts <= t.ts + t.dur && e !== t);
        const sum = {};
        for (const i of inner) {
            let k = null;
            if (i.name === 'UpdateLayoutTree') k = `style recalc (${i.args?.elementCount ?? '?'} el)`;
            else if (i.name === 'Layout') k = 'layout';
            else if (i.name === 'Paint') k = 'paint';
            else if (i.name === 'Layerize' || i.name === 'PaintArtifactCompositor::Update') k = 'layerize';
            else if (i.name === 'FunctionCall') {
                const d = i.args?.data || {};
                k = `JS ${d.functionName || '(anonymous)'} ${(d.url || '').split('/').pop().split('?')[0]}`;
            } else if (i.name === 'EvaluateScript') k = `script eval ${(i.args?.data?.url || '').split('/').pop()}`;
            else if (i.name === 'ParseHTML') k = 'parse HTML';
            else if (i.name === 'Decode Image' || i.name === 'ImageDecodeTask') k = 'image decode';
            else if (i.name === 'MajorGC' || i.name === 'MinorGC' || i.name === 'V8.GC_MARK_COMPACTOR')
                k = 'garbage collection';
            if (k) sum[k] = (sum[k] || 0) + i.dur / 1000;
        }
        const causes = Object.entries(sum)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([k, v]) => `${k} ${v.toFixed(0)}ms`);
        return { at: (t.ts - t0) / 1000, ms: t.dur / 1000, causes };
    });
    return {
        frames: counted.length,
        droppedPct: counted.length ? +((100 * dropped) / counted.length).toFixed(1) : 0,
        long,
        t0
    };
}

/**
 * Full session report (motion from screenshots + frame verdicts + long tasks) as text lines.
 * @param {import('./lab.mjs').Lab} lab - an open page used to decode screenshots
 * @param {object[]} ev - trace events
 * @returns {Promise<string[]>}
 */
export async function sessionReport(lab, ev) {
    const lines = [];
    const rep = frameAndTaskReport(ev);
    const shots = ev
        .filter((e) => e.name === 'Screenshot' && e.args?.snapshot)
        .map((e) => ({ ts: e.ts, data: e.args.snapshot }))
        .sort((a, b) => a.ts - b.ts);
    if (shots.length > 5) {
        const prof = await profiles(lab, shots, 'xy');
        const frames = shots.map((s, i) => ({ ts: s.ts, y: prof[i].y, x: prof[i].x }));
        const m = analyse(frames, 1080 / prof[0].h, true);
        lines.push(
            `Motion: ${m.motionFrames} moving frames, STALLED ${m.stallPct}% (frames shown twice while moving), jerk ${m.jerk}`
        );
        if (m.stallTimes.length) {
            lines.push(`  stalls at: ${m.stallTimes.map((t) => ((t - rep.t0) / 1e6).toFixed(1) + 's').join(', ')}`);
        }
    } else {
        lines.push('Motion: no screenshots in this trace');
    }
    lines.push(`Chrome frames: ${rep.frames}, dropped ${rep.droppedPct}%`);
    if (rep.long.length) {
        lines.push('Main-thread hitches > 50 ms:');
        for (const t of rep.long)
            lines.push(`  ${(t.at / 1000).toFixed(1)}s  ${t.ms.toFixed(0)} ms  ${t.causes.join(', ')}`);
    } else {
        lines.push('No main-thread hitches > 50 ms.');
    }
    return lines;
}
