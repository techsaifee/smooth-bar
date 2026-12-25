// Exact port of fursonek/smooth's crates/shapes/src/color.rs
// Extracts dominant vivid accent color from the current GNOME wallpaper and builds palettes.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';

export class Color {
    constructor(r, g, b, a = 1.0) {
        this.r = r;
        this.g = g;
        this.b = b;
        this.a = a;
    }

    static rgb(hex) {
        return new Color(
            ((hex >> 16) & 255) / 255.0,
            ((hex >> 8) & 255) / 255.0,
            (hex & 255) / 255.0,
            1.0
        );
    }

    static fromHsl(h, s, l) {
        const c = (1.0 - Math.abs(2.0 * l - 1.0)) * s;
        const hp = (((h % 360) + 360) % 360) / 60.0;
        const x = c * (1.0 - Math.abs((hp % 2.0) - 1.0));
        let r = 0, g = 0, b = 0;
        switch (Math.floor(hp)) {
        case 0: [r, g, b] = [c, x, 0]; break;
        case 1: [r, g, b] = [x, c, 0]; break;
        case 2: [r, g, b] = [0, c, x]; break;
        case 3: [r, g, b] = [0, x, c]; break;
        case 4: [r, g, b] = [x, 0, c]; break;
        default: [r, g, b] = [c, 0, x]; break;
        }
        const m = l - c / 2.0;
        return new Color(r + m, g + m, b + m, 1.0);
    }

    alpha(a) {
        return new Color(this.r, this.g, this.b, a);
    }

    mix(o, t) {
        return new Color(
            this.r + (o.r - this.r) * t,
            this.g + (o.g - this.g) * t,
            this.b + (o.b - this.b) * t,
            this.a + (o.a - this.a) * t
        );
    }

    luminance() {
        const f = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(this.r) + 0.7152 * f(this.g) + 0.0722 * f(this.b);
    }

    contrast(o) {
        const a = this.luminance();
        const b = o.luminance();
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }

    hsl() {
        const mx = Math.max(this.r, this.g, this.b);
        const mn = Math.min(this.r, this.g, this.b);
        const l = (mx + mn) / 2.0;
        const d = mx - mn;
        if (d < 1e-5)
            return [0, 0, l];
        const s = d / Math.max(1.0 - Math.abs(2.0 * l - 1.0), 1e-5);
        let h = 0;
        if (mx === this.r)
            h = (((this.g - this.b) / d) % 6 + 6) % 6;
        else if (mx === this.g)
            h = (this.b - this.r) / d + 2.0;
        else
            h = (this.r - this.g) / d + 4.0;
        return [h * 60.0, Math.min(1.0, s), l];
    }

    toRgbaCss() {
        const q = v => Math.round(Math.max(0, Math.min(1, v)) * 255);
        return `rgba(${q(this.r)}, ${q(this.g)}, ${q(this.b)}, ${this.a.toFixed(3)})`;
    }

    toHex() {
        const q = v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
        return `#${q(this.r)}${q(this.g)}${q(this.b)}`;
    }
}

const WHITE = Color.rgb(0xffffff);
const BLACK = Color.rgb(0x000000);
export const DEFAULT_ACCENT = Color.rgb(0x7c8cff);

export function vivid(c) {
    const [h, s, l] = c.hsl();
    let out = Color.fromHsl(h, Math.max(0.55, Math.min(0.85, s)), Math.max(0.58, Math.min(0.68, l)));
    const darkBase = Color.rgb(0x131318);
    for (let i = 0; i < 8; i++) {
        if (out.contrast(darkBase) >= 5.0)
            break;
        out = out.mix(WHITE, 0.08);
    }
    return out;
}

/**
 * Sample dominant vivid accent color from a wallpaper image file path.
 */
export function extractWallpaperAccent(uri) {
    try {
        if (!uri)
            return null;
        const file = uri.startsWith('file://') ? Gio.File.new_for_uri(uri) : Gio.File.new_for_path(uri);
        const path = file.get_path();
        if (!path || !file.query_exists(null))
            return null;

        const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 64, 64, false);
        const pixels = pixbuf.get_pixels();
        const channels = pixbuf.get_n_channels();
        const rowstride = pixbuf.get_rowstride();
        const width = pixbuf.get_width();
        const height = pixbuf.get_height();

        const weights = new Float32Array(36);
        const sumR = new Float32Array(36);
        const sumG = new Float32Array(36);
        const sumB = new Float32Array(36);
        let n = 0;

        for (let y = 0; y < height; y++) {
            const row = y * rowstride;
            for (let x = 0; x < width; x++) {
                const idx = row + x * channels;
                if (channels >= 4 && pixels[idx + 3] <= 128)
                    continue;
                const r = pixels[idx] / 255.0;
                const g = pixels[idx + 1] / 255.0;
                const b = pixels[idx + 2] / 255.0;
                const c = new Color(r, g, b, 1.0);
                const [h, s, l] = c.hsl();
                n += 1;
                const k = s * (Math.abs(1.0 - Math.abs(2.0 * l - 1.0)) ** 0.7);
                if (k < 0.06)
                    continue;
                const bucket = Math.floor(h / 10.0) % 36;
                weights[bucket] += k;
                sumR[bucket] += r * k;
                sumG[bucket] += g * k;
                sumB[bucket] += b * k;
            }
        }

        let bestIdx = -1;
        let bestScore = -1;
        for (let i = 0; i < 36; i++) {
            const score = weights[i] + 0.6 * (weights[(i + 1) % 36] + weights[(i + 35) % 36]);
            if (score > bestScore) {
                bestScore = score;
                bestIdx = i;
            }
        }
        if (bestIdx < 0 || weights[bestIdx] < n * 0.004 || weights[bestIdx] === 0)
            return null;

        const w = weights[bestIdx];
        return vivid(new Color(sumR[bestIdx] / w, sumG[bestIdx] / w, sumB[bestIdx] / w, 1.0));
    } catch (_e) {
        return null;
    }
}

export function buildPalette(dark, accent = DEFAULT_ACCENT, strength = 0.68) {
    const [h] = accent.hsl();
    const s = Math.max(0.3, Math.min(0.95, strength));
    if (dark) {
        const base = Color.fromHsl(h, 0.16, 0.075);
        const deep = Color.fromHsl(h, 0.20, 0.055);
        return {
            dark: true,
            text: Color.rgb(0xf6f6f8),
            dim: WHITE.alpha(0.66),
            faint: WHITE.alpha(0.45),
            card: WHITE.alpha(0.08),
            track: WHITE.alpha(0.14),
            raised: WHITE.alpha(0.17),
            glow: WHITE.alpha(0.22),
            line: WHITE.alpha(0.10),
            accent,
            tintTop: base.alpha(s),
            tintBottom: deep.alpha(Math.min(0.97, s + 0.08)),
            rim: WHITE.alpha(0.18),
            rimBottom: WHITE.alpha(0.08),
            warn: Color.rgb(0xfbbf24),
            bad: Color.rgb(0xf87171),
        };
    }

    const ls = 1.0 - (1.0 - s) * 0.62;
    const base = Color.fromHsl(h, 0.30, 0.97);
    let lightAccent = accent;
    for (let i = 0; i < 10 && lightAccent.contrast(WHITE) < 4.5; i++)
        lightAccent = lightAccent.mix(BLACK, 0.06);
    return {
        dark: false,
        text: Color.rgb(0x16161a),
        dim: BLACK.alpha(0.62),
        faint: BLACK.alpha(0.44),
        card: WHITE.alpha(0.52),
        track: BLACK.alpha(0.09),
        raised: WHITE.alpha(0.88),
        glow: BLACK.alpha(0.12),
        line: BLACK.alpha(0.09),
        accent: lightAccent,
        tintTop: base.alpha(ls),
        tintBottom: base.mix(Color.fromHsl(h, 0.35, 0.90), 0.6).alpha(Math.min(0.97, ls + 0.06)),
        rim: WHITE.alpha(0.75),
        rimBottom: BLACK.alpha(0.10),
        warn: Color.rgb(0xb45309),
        bad: Color.rgb(0xdc2626),
    };
}
