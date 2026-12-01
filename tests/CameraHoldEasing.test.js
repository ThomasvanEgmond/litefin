import { test } from 'node:test';
import assert from 'node:assert/strict';

const { holdEasing } = await import('../src/ui/CameraAnimator.js');

// Parse "linear(0, y1 p1%, ..., 1 100%)" into [[progress, output], ...]
function points(easing) {
    const inner = /^linear\((.*)\)$/.exec(easing)[1];
    return inner.split(',').map((part, i, all) => {
        const [y, p] = part.trim().split(/\s+/);
        return [p === undefined ? (i === 0 ? 0 : i / (all.length - 1)) : parseFloat(p) / 100, Number(y)];
    });
}

// Output of a linear() easing at progress x
function sample(pts, x) {
    for (let i = 1; i < pts.length; i++) {
        if (x <= pts[i][0]) {
            const [x0, y0] = pts[i - 1];
            const [x1, y1] = pts[i];
            return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
        }
    }
    return pts[pts.length - 1][1];
}

// Reference cubic-bezier(0.2, 0, 0, 1) (the TV card focus scale)
function bezier(p, [x1, y1, x2, y2]) {
    const bx = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
    const by = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
    let lo = 0;
    let hi = 1;
    let t = p;
    for (let i = 0; i < 40; i++) {
        t = (lo + hi) / 2;
        if (bx(t) < p) lo = t;
        else hi = t;
    }
    return by(t);
}

test('holdEasing replays the original curve over the original duration, then holds', () => {
    const fraction = 200 / 380;
    const pts = points(holdEasing('cubic-bezier(0.2, 0, 0, 1)', fraction));
    // Within the original 200 ms: same output as the original transition (sub-pixel on a 1.05 scale)
    for (let ms = 0; ms <= 200; ms += 5) {
        const stretched = sample(pts, ms / 380);
        const original = bezier(ms / 200, [0.2, 0, 0, 1]);
        assert.ok(Math.abs(stretched - original) < 0.02, `at ${ms} ms: ${stretched} vs ${original}`);
    }
    // After it: the end value
    for (let ms = 205; ms <= 380; ms += 25) assert.equal(sample(pts, ms / 380), 1);
});

test('holdEasing handles keywords and refuses easings it cannot reproduce', () => {
    assert.match(holdEasing('ease', 0.5), /^linear\(0, .* 1 50%, 1 100%\)$/);
    assert.match(holdEasing('linear', 1), /1 100%, 1 100%\)$/);
    assert.equal(holdEasing('steps(4, end)', 0.5), null);
    assert.equal(holdEasing('linear(0, 1)', 0.5), null);
    assert.equal(holdEasing('cubic-bezier(0.2, 0, 0)', 0.5), null);
});
