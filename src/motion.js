// Exact port of fursonek/smooth's crates/motion/src/lib.rs
// Interruptible analytic mass-1 springs, motion tokens, and VSync-synced FrameLoop.

import GLib from 'gi://GLib';

export function nowSec() {
    return GLib.get_monotonic_time() / 1e6;
}

/**
 * A mass-1 damped harmonic oscillator.
 * `omega`: undamped angular frequency in rad/s
 * `zeta`: damping ratio (<1 underdamped/bouncy, =1 critical, >1 overdamped)
 */
export class Spring {
    constructor(omega, zeta) {
        this.omega = omega;
        this.zeta = zeta;
    }

    sample(x0, v0, target, t) {
        const w = this.omega;
        const z = this.zeta;
        const d = x0 - target;
        if (t <= 0)
            return [x0, v0];

        if (Math.abs(z - 1.0) < 1e-3) {
            const c = v0 + w * d;
            const e = Math.exp(-w * t);
            return [target + (d + c * t) * e, (c - w * (d + c * t)) * e];
        }

        if (z < 1.0) {
            const wd = w * Math.sqrt(1.0 - z * z);
            const e = Math.exp(-z * w * t);
            const b = (v0 + z * w * d) / wd;
            const s = Math.sin(wd * t);
            const c = Math.cos(wd * t);
            const x = e * (d * c + b * s);
            const v = -z * w * x + e * wd * (b * c - d * s);
            return [target + x, v];
        }

        const q = w * Math.sqrt(z * z - 1.0);
        const r1 = -z * w + q;
        const r2 = -z * w - q;
        const c2 = (v0 - r1 * d) / (r2 - r1);
        const c1 = d - c2;
        const e1 = Math.exp(r1 * t);
        const e2 = Math.exp(r2 * t);
        return [target + c1 * e1 + c2 * e2, c1 * r1 * e1 + c2 * r2 * e2];
    }

    settle(eps = 0.0005) {
        const decay = this.zeta <= 1.0
            ? this.zeta * this.omega
            : this.omega * (this.zeta - Math.sqrt(this.zeta * this.zeta - 1.0));
        return -Math.log(eps) / Math.max(decay, 1e-4);
    }

    overshoot() {
        if (this.zeta >= 1.0)
            return 0;
        return Math.exp(-this.zeta * Math.PI / Math.sqrt(1.0 - this.zeta * this.zeta));
    }
}

/**
 * A single animated scalar that preserves exact position & velocity when interrupted.
 */
export class Animated {
    constructor(value = 0) {
        this.spring = new Spring(15.0, 1.0);
        this.from = value;
        this.velocity = 0;
        this.target = value;
        this.start = nowSec();
        this.delay = 0;
        this.instant = true;
    }

    at(now = nowSec()) {
        if (this.instant)
            return [this.target, 0];
        const t = now - this.start - this.delay;
        if (t <= 0)
            return [this.from, this.velocity];
        if (t > this.spring.settle(0.0005))
            return [this.target, 0];
        return this.spring.sample(this.from, this.velocity, this.target, t);
    }

    value(now = nowSec()) {
        return this.at(now)[0];
    }

    settled(now = nowSec()) {
        if (this.instant)
            return true;
        const t = now - this.start - this.delay;
        return t > this.spring.settle(0.0005);
    }

    set(value) {
        this.from = value;
        this.velocity = 0;
        this.target = value;
        this.delay = 0;
        this.instant = true;
    }

    go(target, spring, { from = null, velocity = null, delay = 0, now = nowSec() } = {}) {
        if (!spring) {
            this.set(target);
            return 0;
        }
        const [curX, curV] = this.at(now);
        const x = from !== null ? from : curX;
        const v = velocity !== null ? velocity : (from !== null ? 0 : curV);
        this.spring = spring;
        this.from = x;
        this.velocity = v;
        this.target = target;
        this.start = now;
        this.delay = Math.max(0, delay);
        this.instant = Math.abs(x - target) < 1e-4 && Math.abs(v) < 1e-3 && this.delay === 0;
        return v;
    }
}

/**
 * Motion tokens matching Smooth's exact spring frequencies and damping ratios.
 */
export class Motion {
    constructor({ style = 'springy', speed = 'normal', reduced = false } = {}) {
        this.style = style;
        this.speed = speed;
        this.reduced = reduced;
    }

    k() {
        switch (this.speed) {
        case 'relaxed': return 0.72;
        case 'snappy': return 1.4;
        default: return 1.0;
        }
    }

    spring(omega, zeta) {
        if (this.reduced)
            return null;
        const z = this.style === 'calm' ? 1.0 : zeta;
        return new Spring(omega * this.k(), z);
    }

    timeMs(ms) {
        if (this.reduced)
            return 0;
        return Math.round(ms / this.k());
    }

    panel() { return this.spring(18.0, 0.80); }
    retreat() { return this.spring(24.0, 1.0); }
    follow() { return this.spring(26.0, 0.84); }
    emerge(near) { return this.spring(25.0 + 4.0 * near, 0.78 - 0.22 * near); }
    sink() { return this.spring(26.0, 1.0); }
    waveSec(far) {
        if (this.reduced)
            return 0;
        return Math.max(0, Math.min(100, far / 9.0)) / 1000.0 / this.k();
    }
    bounce() { return this.spring(28.0, 0.46); }
    swing() { return this.spring(15.0, 0.52); }
    feedback() { return this.spring(36.0, 1.0); }
    hopMs() { return this.style === 'calm' ? 0 : this.timeMs(420); }
    bloomMs() { return this.timeMs(340); }
    contentInMs() { return this.timeMs(120); }
    contentOutMs() { return this.timeMs(70); }
    popoverMs() { return this.timeMs(115); }
}

function cubicBezierY(t, p1x, p1y, p2x, p2y) {
    const sampleX = u => ((1 - 3 * p2x + 3 * p1x) * u + (3 * p2x - 6 * p1x)) * u * u + 3 * p1x * u;
    const derivX = u => (3 * (1 - 3 * p2x + 3 * p1x) * u + 2 * (3 * p2x - 6 * p1x)) * u + 3 * p1x;
    const sampleY = u => ((1 - 3 * p2y + 3 * p1y) * u + (3 * p2y - 6 * p1y)) * u * u + 3 * p1y * u;

    let u = t;
    for (let i = 0; i < 6; i++) {
        const err = sampleX(u) - t;
        const d = derivX(u);
        if (Math.abs(err) < 1e-4 || Math.abs(d) < 1e-5)
            break;
        u = Math.max(0, Math.min(1, u - err / d));
    }
    return sampleY(u);
}

function evalKeyframes(keys, t) {
    if (t <= keys[0][0])
        return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
        const [t1, v1, ease] = keys[i];
        const [t0, v0] = keys[i - 1];
        if (t <= t1) {
            const local = (t - t0) / Math.max(t1 - t0, 1e-5);
            const k = ease ? cubicBezierY(local, ease[0], ease[1], ease[2], ease[3]) : local;
            return v0 + (v1 - v0) * k;
        }
    }
    return keys[keys.length - 1][1];
}

const HOP_RISE = [0.2, 0.75, 0.45, 1.0];
const HOP_FALL = [0.55, 0.0, 0.8, 0.25];

export function sampleHop(t, upPx) {
    const y = evalKeyframes([
        [0.0, 0, null],
        [0.08, 0, HOP_FALL],
        [0.36, -upPx, HOP_RISE],
        [0.64, 0, HOP_FALL],
        [0.80, -upPx * 0.16, HOP_RISE],
        [1.0, 0, HOP_FALL],
    ], t);
    const sx = evalKeyframes([
        [0.0, 1.0, null],
        [0.08, 1.08, HOP_FALL],
        [0.24, 0.95, HOP_RISE],
        [0.60, 0.98, HOP_FALL],
        [0.70, 1.10, HOP_RISE],
        [1.0, 1.0, HOP_RISE],
    ], t);
    const sy = evalKeyframes([
        [0.0, 1.0, null],
        [0.08, 0.88, HOP_FALL],
        [0.24, 1.07, HOP_RISE],
        [0.60, 1.02, HOP_FALL],
        [0.70, 0.88, HOP_RISE],
        [1.0, 1.0, HOP_RISE],
    ], t);
    return { y, sx, sy };
}

/**
 * Compositor VSync-synced animation loop.
 * Uses a Clutter.Timeline attached to global.stage so ticks align strictly with Mutter's
 * refresh rate (zero tearing, zero fighting with compositor, 0% CPU when idle).
 */
export class FrameLoop {
    constructor(timelineFactory = null) {
        this._tasks = new Map();
        this._nextId = 1;
        this._running = false;
        this._destroyed = false;
        this._sourceId = 0;
        this._timeline = null;
        this._frameId = 0;
        this._timelineFactory = timelineFactory;
    }

    _tick() {
        if (this._destroyed || this._tasks.size === 0) {
            this._stop();
            return false;
        }
        const now = nowSec();
        for (const [id, entry] of [...this._tasks]) {
            if (!this._tasks.has(id))
                continue;
            let keep = false;
            try {
                keep = Boolean(entry.callback(now));
            } catch (e) {
                logError(e, 'smooth-bar: frame loop callback failed');
                keep = false;
            }
            if (!keep)
                this._tasks.delete(id);
        }
        if (this._tasks.size === 0) {
            this._stop();
            return false;
        }
        return true;
    }

    add(callback, tag = null) {
        if (this._destroyed)
            return 0;
        if (tag !== null) {
            for (const [id, entry] of this._tasks) {
                if (entry.tag === tag)
                    this._tasks.delete(id);
            }
        }
        const id = this._nextId++;
        this._tasks.set(id, { callback, tag });
        this._ensureRunning();
        return id;
    }

    remove(id) {
        if (!id)
            return;
        this._tasks.delete(id);
        if (this._tasks.size === 0)
            this._stop();
    }

    _ensureRunning() {
        if (this._running || this._destroyed)
            return;
        this._running = true;

        if (this._timelineFactory) {
            if (!this._timeline) {
                this._timeline = this._timelineFactory();
                this._frameId = this._timeline.connect('new-frame', () => {
                    this._tick();
                });
            }
            this._timeline.start();
            return;
        }

        // Fallback (used only in standalone non-Shell tests)
        this._sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const keep = this._tick();
            if (!keep)
                this._sourceId = 0;
            return keep ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
    }

    _stop() {
        this._running = false;
        if (this._timeline)
            this._timeline.stop();
        if (this._sourceId) {
            GLib.Source.remove(this._sourceId);
            this._sourceId = 0;
        }
    }

    destroy() {
        this._destroyed = true;
        this._tasks.clear();
        this._stop();
        if (this._timeline) {
            if (this._frameId)
                this._timeline.disconnect(this._frameId);
            this._frameId = 0;
            this._timeline.run_dispose?.();
            this._timeline = null;
        }
    }
}
