/**
 * ============================================================================
 * Litefin - CameraAnimator (compositor-driven scroll motion)
 * ============================================================================
 * Moves page and row content with Web Animations on `transform`, which the
 * browser runs on the compositor thread. The motion keeps going at full frame
 * rate while the main thread is busy with a focus change, a row render or an
 * image load — the work that made JS-driven scrolling (a requestAnimationFrame
 * loop writing scrollTop / scrollLeft / transforms) drop frames on every TV.
 *
 * ScrollController decides WHERE content goes and HOW it moves: it runs the
 * user's scroll engine (spring by default, or easing / chase / rail / fling)
 * offline, one step per 60 Hz frame, exactly like its requestAnimationFrame
 * loop would. This module plays that trajectory back as keyframes, so the
 * motion is the same as before — it just no longer depends on the main thread.
 *
 * Retargeting (a new key press mid-glide) continues from the position and
 * velocity the content will have when the new glide reaches the screen. The
 * glide only takes over after the main thread finishes the current frame, so
 * that moment is predicted with the measured start latency of recent glides;
 * this keeps a busy main thread from making the content skip back.
 * ============================================================================
 */

/** Trajectory sample spacing (ms): one 60 Hz frame. */
export const CAMERA_FRAME_MS = 1000 / 60;

// Start-latency estimate bounds (ms): time from glide() to the first compositor frame
const LATENCY_DEFAULT_MS = 20;
const LATENCY_MAX_MS = 120;

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

// Transitions that may be held until the glide ends: the focus scale of cards and
// badges. Not opacity: a library grid has dozens of image fade-ins running, and
// re-stretching them on every glide cost 80-150 ms per press on the TV.
const HOLD_PROPERTIES = { transform: true, '-webkit-transform': true };
// Samples of the original curve in a hold easing; enough for sub-pixel accuracy
const HOLD_SAMPLES = 24;
// Margin past the glide end: a pending transition starts a frame or two after we see it
const HOLD_MARGIN_MS = 2 * CAMERA_FRAME_MS;

const EASING_KEYWORDS = {
    linear: [0, 0, 1, 1],
    ease: [0.25, 0.1, 0.25, 1],
    'ease-in': [0.42, 0, 1, 1],
    'ease-out': [0, 0, 0.58, 1],
    'ease-in-out': [0.42, 0, 0.58, 1]
};

/**
 * Output of a cubic-bezier timing function at input progress `p`.
 * @param {number} p - 0..1
 * @param {number[]} c - [x1, y1, x2, y2]
 * @returns {number}
 */
function cubicBezierAt(p, c) {
    const [x1, y1, x2, y2] = c;
    const bx = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
    const by = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
    let lo = 0;
    let hi = 1;
    let t = p;
    for (let i = 0; i < 32; i++) {
        t = (lo + hi) / 2;
        if (bx(t) < p) lo = t;
        else hi = t;
    }
    return by(t);
}

/**
 * Easing that plays `easing` over the first `fraction` of an animation and then
 * holds the end value: a transition stretched to 1/fraction of its duration
 * with this easing looks exactly like the original one, it just ends later.
 * Returns null for easings it cannot reproduce (steps(), linear(...)).
 *
 * @param {string} easing - Timing easing of the original animation
 * @param {number} fraction - Original duration / new duration (0..1]
 * @returns {string|null}
 */
export function holdEasing(easing, fraction) {
    let c = EASING_KEYWORDS[easing] || null;
    if (!c) {
        const m = /^cubic-bezier\(([^)]+)\)$/.exec(String(easing).trim());
        if (!m) return null;
        c = m[1].split(',').map(Number);
        if (c.length !== 4 || c.some((v) => !isFinite(v))) return null;
    }
    const f = Math.max(0, Math.min(1, fraction));
    const points = ['0'];
    for (let i = 1; i <= HOLD_SAMPLES; i++) {
        const p = i / HOLD_SAMPLES;
        const y = i === HOLD_SAMPLES ? 1 : cubicBezierAt(p, c);
        points.push(`${Number(y.toFixed(4))} ${Number((p * f * 100).toFixed(3))}%`);
    }
    points.push('1 100%');
    return `linear(${points.join(', ')})`;
}

let holdSupportCache = null;

/**
 * True when running transitions can be stretched (Document.getAnimations and
 * the linear() easing: Chromium 113+, e.g. Tizen 9, webOS 24+).
 * @returns {boolean}
 */
function isHoldSupported() {
    if (holdSupportCache === null) {
        try {
            holdSupportCache =
                typeof document !== 'undefined' &&
                typeof document.getAnimations === 'function' &&
                typeof requestAnimationFrame === 'function' &&
                typeof CSS !== 'undefined' &&
                typeof CSS.supports === 'function' &&
                CSS.supports('transition-timing-function', 'linear(0, 1)');
        } catch (_) {
            holdSupportCache = false;
        }
    }
    return holdSupportCache;
}

/**
 * True when this engine can run the camera (Web Animations with Element.animate).
 * Chromium 36+ (every Tizen 3+ and webOS 3+ engine); not WebKit 538 (Tizen 2.x).
 * @returns {boolean}
 */
export function isCameraSupported() {
    return typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
}

/**
 * One moving thing (a page scroller or a row track) and its in-flight glide.
 */
export class CameraChannel {
    constructor() {
        this.xs = [0];
        this.vs = [0];
        this.animations = [];
        this.startTime = null; // timeline ms once the compositor started the glide
        this.predictedStart = 0;
        this.onFinish = null;
        // Owner-defined extras (engine parameters for velocity-continuous retargets)
        this.meta = null;
    }

    /** @returns {boolean} True while a glide is in flight */
    get active() {
        return this.animations.length > 0;
    }

    /** @returns {number} Final value of the current (or last) glide */
    get end() {
        return this.xs[this.xs.length - 1];
    }

    /**
     * Fractional trajectory index at time `t`.
     * @param {number} t
     * @returns {number}
     * @private
     */
    _index(t) {
        const start = this.startTime !== null ? this.startTime : this.predictedStart;
        const idx = (t - start) / CAMERA_FRAME_MS;
        return Math.max(0, Math.min(this.xs.length - 1, idx));
    }

    /**
     * Visual position and engine velocity at time `t` (performance.now() clock).
     * @param {number} [t]
     * @returns {{x: number, v: number, index: number}}
     */
    stateAt(t = now()) {
        if (!this.active) return { x: this.end, v: 0, index: this.xs.length - 1 };
        const idx = this._index(t);
        const i = Math.floor(idx);
        const f = idx - i;
        const x = i + 1 < this.xs.length ? this.xs[i] + (this.xs[i + 1] - this.xs[i]) * f : this.xs[i];
        return { x, v: this.vs[i] || 0, index: i };
    }

    /** Stop immediately; elements fall back to their static transform. */
    cancel() {
        const anims = this.animations;
        this.animations = [];
        for (let i = 0; i < anims.length; i++) {
            try {
                anims[i].onfinish = null;
                anims[i].cancel();
            } catch (_) {
                // Element may already be detached
            }
        }
    }
}

class CameraAnimator {
    constructor() {
        this._latency = LATENCY_DEFAULT_MS;
        // Latest end (performance.now() clock) of the glides in flight
        this._holdUntil = 0;
        this._holdFrame = null;
        // Original timing of the transitions we stretched
        this._heldTiming = typeof WeakMap === 'function' ? new WeakMap() : null;
    }

    /**
     * Keep short transform transitions running until the glides end.
     *
     * When an animation ends while a glide is still moving, Chromium (seen on
     * Tizen 9 / Chromium 120) services every running animation on the main
     * thread for the rest of the glide: a full main-thread frame and commit on
     * every frame, which drops frames at the end of the move. A focus change
     * starts exactly such animations with every glide (the 200 ms card scale,
     * the badge scale), so they are stretched to end with the glide. The
     * visible curve stays the same: the original easing plays over the
     * original duration and then holds the end value (see holdEasing).
     *
     * Runs at the start of the next frame: FocusManager changes the focus
     * classes right after starting the glide, and getAnimations() computes that
     * frame's style early, so the new transitions are stretched before they are
     * handed to the compositor (no restart).
     *
     * @param {number} end - Glide end time (performance.now() clock)
     * @private
     */
    _holdTransitionsUntil(end) {
        if (!isHoldSupported() || !this._heldTiming) return;
        this._holdUntil = this._holdUntil > now() ? Math.max(this._holdUntil, end) : end;
        if (this._holdFrame) return;
        this._holdFrame = requestAnimationFrame(() => {
            this._holdFrame = null;
            this._stretchTransitions();
        });
    }

    /** @private */
    _stretchTransitions() {
        const end = this._holdUntil + HOLD_MARGIN_MS;
        if (end <= now()) return;
        let animations;
        try {
            animations = document.getAnimations();
        } catch (_) {
            return;
        }
        const timelineNow =
            document.timeline && typeof document.timeline.currentTime === 'number'
                ? document.timeline.currentTime
                : now();
        for (let i = 0; i < animations.length; i++) {
            const a = animations[i];
            if (!a.transitionProperty || !HOLD_PROPERTIES[a.transitionProperty]) continue;
            if (a.playState !== 'running' || !a.effect) continue;
            try {
                const timing = a.effect.getTiming();
                const base = this._heldTiming.get(a) || { duration: timing.duration, easing: timing.easing };
                if (typeof base.duration !== 'number' || base.duration <= 0 || timing.delay > 0) continue;
                const start = typeof a.startTime === 'number' ? a.startTime : timelineNow;
                const needed = end - start;
                if (needed <= timing.duration + 4) continue;
                const easing = holdEasing(base.easing, base.duration / needed);
                if (!easing) continue;
                a.effect.updateTiming({ duration: needed, easing });
                this._heldTiming.set(a, base);
            } catch (_) {
                // Transition finished or was replaced meanwhile
            }
        }
    }

    /**
     * Predicted delay (ms) between starting a glide and its first frame on screen.
     * @returns {number}
     */
    get latency() {
        return this._latency;
    }

    /**
     * Time at which a glide started now is expected to take effect.
     * @returns {number}
     */
    takeoverTime() {
        return now() + this._latency;
    }

    /**
     * Play a trajectory on a channel's elements.
     *
     * @param {CameraChannel} channel
     * @param {HTMLElement[]} elements - Elements that carry the transform
     * @param {number[]} xs - Positions, one per CAMERA_FRAME_MS (first = visible now)
     * @param {number[]} vs - Engine velocity per sample (for retargets)
     * @param {(x: number) => string} toTransform - Maps a position to a CSS transform
     * @param {() => void} [onFinish]
     */
    glide(channel, elements, xs, vs, toTransform, onFinish) {
        channel.cancel();
        const callTime = now();
        channel.xs = xs;
        channel.vs = vs;
        channel.startTime = null;
        channel.predictedStart = callTime + this._latency;
        channel.onFinish = onFinish || null;

        const finish = () => {
            const cb = channel.onFinish;
            channel.onFinish = null;
            if (cb) cb();
        };
        if (xs.length < 2) {
            finish();
            return;
        }

        const keyframes = new Array(xs.length);
        for (let i = 0; i < xs.length; i++) keyframes[i] = { transform: toTransform(xs[i]) };
        const timing = { duration: (xs.length - 1) * CAMERA_FRAME_MS, easing: 'linear', fill: 'none' };
        const anims = [];
        for (let i = 0; i < elements.length; i++) {
            try {
                anims.push(elements[i].animate(keyframes, timing));
            } catch (_) {
                // Detached or unsupported element — it simply jumps
            }
        }
        channel.animations = anims;
        if (!anims.length) {
            finish();
            return;
        }

        this._holdTransitionsUntil(channel.predictedStart + timing.duration);

        const lead = anims[0];
        lead.onfinish = () => {
            if (channel.animations[0] !== lead) return;
            channel.animations = [];
            finish();
        };

        // Learn the real start latency (main-thread frame + commit) for the next prediction
        if (lead.ready && typeof lead.ready.then === 'function') {
            lead.ready.then(
                () => {
                    if (channel.animations[0] !== lead || lead.startTime === null) return;
                    channel.startTime = lead.startTime;
                    const measured = lead.startTime - callTime;
                    if (measured >= 0 && measured < LATENCY_MAX_MS) {
                        this._latency = this._latency * 0.7 + measured * 0.3;
                    }
                },
                () => {}
            );
        }
    }
}

export const cameraAnimator = new CameraAnimator();
export default cameraAnimator;
