// Floating glass surface integrated with Blur My Shell (blur-my-shell@aunetx) pipelines.
//
// Supports any Blur My Shell pipeline/theme (Default, Dock, Backdrop, Liquid Glass,
// Vapor Glass, Classic Dark/Light, and any custom user pipeline) using
// create_background_with_effect() inside Clutter.FixedLayout with explicit setSize()
// so there is zero recursive BinLayout + notify::allocation lag.

import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

let cachedBmsPipeline = null;
let bmsLoadPromise = null;

async function loadBmsDynamicPipeline() {
    const bms = global.blur_my_shell;
    if (!bms || !bms._effects_manager || !bms._pipelines_manager || !bms.dir)
        return null;
    if (cachedBmsPipeline)
        return cachedBmsPipeline;
    if (!bmsLoadPromise) {
        const uri = bms.dir.get_child('render').get_child('dynamic_surface.js').get_uri();
        bmsLoadPromise = import(uri)
            .then(mod => {
                cachedBmsPipeline = mod.DynamicPipeline || null;
                return cachedBmsPipeline;
            })
            .catch(() => null)
            .finally(() => {
                bmsLoadPromise = null;
            });
    }
    return bmsLoadPromise;
}

export const GlassSurface = GObject.registerClass(
class GlassSurface extends St.Widget {
    _init({
        cornerRadius = 22,
        styleClass = 'smooth-bar-island',
        reactive = true,
        blurEnabled = true,
        pipelineId = 'pipeline_dock',
    } = {}) {
        super._init({
            style_class: styleClass,
            layout_manager: new Clutter.FixedLayout(),
            reactive,
            clip_to_allocation: false,
        });

        this._cornerRadius = cornerRadius;
        this._palette = null;
        this._blurEnabled = blurEnabled;
        this._pipelineId = pipelineId || 'pipeline_dock';
        this._bms = null;
        this._bmsSeq = 0;
        this._destroyed = false;
        this._w = 0;
        this._h = 0;
        this._lastStyleKey = '';

        this._blurWrap = new Clutter.Actor({
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: true,
        });
        Shell.util_set_hidden_from_pick(this._blurWrap, true);
        this.add_child(this._blurWrap);

        this._tintLayer = new St.Widget({
            style_class: 'smooth-bar-glass-tint',
            reactive: false,
        });
        Shell.util_set_hidden_from_pick(this._tintLayer, true);
        this.add_child(this._tintLayer);

        this._content = new Clutter.Actor({
            reactive: false,
            clip_to_allocation: false,
        });
        this.add_child(this._content);

        this._extStateId = Main.extensionManager.connect('extension-state-changed', (_mgr, ext) => {
            if (ext?.uuid === 'blur-my-shell@aunetx' && !this._destroyed)
                this._syncBlur(true);
        });
        this._syncBlur(true);
    }

    setSize(w, h) {
        const iw = Math.max(1, Math.round(w));
        const ih = Math.max(1, Math.round(h));
        if (iw === this._w && ih === this._h)
            return;
        this._w = iw;
        this._h = ih;
        this.set_size(iw, ih);
        this._blurWrap.set_size(iw, ih);
        if (this._bms?.actor && !this._bms.actor.is_destroyed?.())
            this._bms.actor.set_size(iw, ih);
        this._tintLayer.set_size(iw, ih);
        this._content.set_size(iw, ih);
    }

    setBlurEnabled(enabled) {
        const next = Boolean(enabled);
        if (next === this._blurEnabled)
            return;
        this._blurEnabled = next;
        this._syncBlur(true);
        this._applyPalette();
    }

    setBlurPaused(paused) {
        if (this._destroyed || this._blurWrap.is_destroyed?.())
            return;
        this._blurWrap.visible = !paused;
    }

    setPipelineId(pipelineId) {
        const next = pipelineId || 'pipeline_dock';
        if (next === this._pipelineId)
            return;
        this._pipelineId = next;
        this._syncBlur(true);
        this._applyPalette();
    }

    setCornerRadius(r) {
        const next = Math.max(4, Math.round(r));
        if (next === this._cornerRadius)
            return;
        this._cornerRadius = next;
        if (this._bms?.pipeline)
            this._bms.pipeline.set_corner_radius(next);
        this._applyPalette();
    }

    setPalette(palette) {
        this._palette = palette;
        this._applyPalette();
    }

    setContent(actor) {
        this._content.remove_all_children();
        this._content.add_child(actor);
    }

    _destroyBlur() {
        this._bmsSeq++;
        if (this._bms) {
            try {
                this._bms.pipeline.destroy();
            } catch (_e) {}
            try {
                if (this._bms.actor && !this._bms.actor.is_destroyed?.())
                    this._bms.actor.destroy();
            } catch (_e) {}
            this._bms = null;
        }
        if (!this._blurWrap.is_destroyed?.())
            this._blurWrap.remove_all_children();
    }

    _syncBlur(recreate = false) {
        const bms = global.blur_my_shell;
        if (!this._blurEnabled || !bms || !bms._effects_manager || !bms._pipelines_manager) {
            this._destroyBlur();
            this._applyPalette();
            return;
        }
        if (this._bms && !recreate && this._bms.pipelineId === this._pipelineId) {
            this._bms.pipeline.set_corner_radius(this._cornerRadius);
            return;
        }

        // Resolve requested pipeline; fall back safely if the user deleted a custom pipeline
        const pipelines = bms._pipelines_manager.pipelines || {};
        const resolvedId = Object.hasOwn(pipelines, this._pipelineId)
            ? this._pipelineId
            : (Object.hasOwn(pipelines, 'pipeline_dock') ? 'pipeline_dock' : 'pipeline_default');

        if (this._bms && this._bms.pipelineId === resolvedId) {
            this._bms.pipeline.set_corner_radius(this._cornerRadius);
            return;
        }

        this._destroyBlur();
        const seq = ++this._bmsSeq;
        loadBmsDynamicPipeline().then(DynamicPipeline => {
            if (this._destroyed || seq !== this._bmsSeq || !DynamicPipeline || !this._blurEnabled)
                return;
            const activeBms = global.blur_my_shell;
            if (!activeBms?._effects_manager || !activeBms?._pipelines_manager)
                return;
            try {
                const pipeline = new DynamicPipeline(
                    activeBms._effects_manager,
                    activeBms._pipelines_manager,
                    resolvedId,
                    {
                        corner_radius: this._cornerRadius,
                        get_corners: () => 0,
                    }
                );
                // create_background_with_effect avoids recursive notify::allocation loops
                const [actor] = pipeline.create_background_with_effect(
                    this._blurWrap,
                    'smooth-bar-bms-backdrop'
                );
                Shell.util_set_hidden_from_pick(actor, true);
                if (this._w > 0 && this._h > 0)
                    actor.set_size(this._w, this._h);
                this._bms = { pipeline, actor, pipelineId: resolvedId };
                this._applyPalette();
            } catch (_e) {
                this._bms = null;
                this._applyPalette();
            }
        });
    }

    _isThemedBmsPipeline() {
        // Pipelines with their own color/refraction/wave effects look best with a light rim & subtle tint
        // so Blur My Shell's own theme shines through cleanly.
        const id = this._bms?.pipelineId || '';
        return id && id !== 'pipeline_backdrop' && id !== 'pipeline_default';
    }

    _applyPalette() {
        if (!this._palette || this._destroyed || this._tintLayer.is_destroyed?.())
            return;
        const p = this._palette;
        const r = this._cornerRadius;
        const hasBlur = Boolean(this._bms);
        const themedBms = hasBlur && this._isThemedBmsPipeline();
        const key = `${r}|${hasBlur}|${themedBms}|${p.dark}|${p.tintTop.toRgbaCss()}|${p.tintBottom.toRgbaCss()}|${p.rim.toRgbaCss()}`;
        if (key === this._lastStyleKey)
            return;
        this._lastStyleKey = key;

        const tintMul = themedBms ? 0.22 : (hasBlur ? 0.72 : 1.0);
        const addBody = hasBlur ? 0.0 : 0.16;
        const topCol = p.tintTop.alpha(Math.min(0.95, p.tintTop.a * tintMul + addBody));
        const botCol = p.tintBottom.alpha(Math.min(0.96, p.tintBottom.a * tintMul + addBody));
        const shadow = p.dark
            ? '0 10px 30px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.26)'
            : '0 10px 26px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.10)';
        const inset = p.dark
            ? `inset 0 1px 0 ${p.rim.toRgbaCss()}, inset 0 -1px 0 ${p.rimBottom.toRgbaCss()}`
            : `inset 0 1px 0 ${p.rim.toRgbaCss()}`;

        this.set_style(`border-radius: ${r}px;`);
        this._tintLayer.set_style(`
            border-radius: ${r}px;
            background-gradient-direction: vertical;
            background-gradient-start: ${topCol.toRgbaCss()};
            background-gradient-end: ${botCol.toRgbaCss()};
            border: 1px solid ${p.rim.toRgbaCss()};
            box-shadow: ${shadow}, ${inset};
        `);
    }

    destroy() {
        this._destroyed = true;
        if (this._extStateId) {
            try { Main.extensionManager.disconnect(this._extStateId); } catch (_e) {}
            this._extStateId = 0;
        }
        this._destroyBlur();
        super.destroy();
    }
});

/**
 * Soft circular click light bloom strictly hugging the icon itself (no square box).
 */
export function spawnBloom(parent, { size, color, durationMs }) {
    if (durationMs <= 0 || !parent || parent.is_destroyed?.())
        return;

    const diam = Math.max(16, Math.round(size * 1.18));
    const area = new St.DrawingArea({
        reactive: false,
        x: Math.round((size - diam) / 2),
        y: Math.round((size - diam) / 2),
        width: diam,
        height: diam,
        opacity: 0,
        scale_x: 0.35,
        scale_y: 0.35,
    });
    Shell.util_set_hidden_from_pick(area, true);
    area.set_pivot_point(0.5, 0.5);
    area.connect('repaint', da => {
        const cr = da.get_context();
        const [w, h] = da.get_surface_size();
        const cx = w / 2;
        const cy = h / 2;
        const rad = Math.min(w, h) / 2;
        const pat = new Cairo.RadialGradient(cx, cy, 0, cx, cy, rad);
        pat.addColorStopRGBA(0.0, color.r, color.g, color.b, color.a * 0.9);
        pat.addColorStopRGBA(0.45, color.r, color.g, color.b, color.a * 0.45);
        pat.addColorStopRGBA(0.8, color.r, color.g, color.b, color.a * 0.10);
        pat.addColorStopRGBA(1.0, color.r, color.g, color.b, 0.0);
        cr.setSource(pat);
        cr.arc(cx, cy, rad, 0, 2 * Math.PI);
        cr.fill();
        cr.$dispose();
    });

    parent.add_child(area);
    area.queue_repaint();

    area.ease({
        scale_x: 1.0,
        scale_y: 1.0,
        opacity: 210,
        duration: Math.max(50, Math.round(durationMs * 0.24)),
        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        onComplete: () => {
            if (area.is_destroyed?.())
                return;
            area.ease({
                opacity: 0,
                duration: Math.max(90, Math.round(durationMs * 0.76)),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!area.is_destroyed?.())
                        area.destroy();
                },
            });
        },
    });
}

/**
 * Soft radial accent glow along the screen edge when the pointer wakes an auto-hidden bar.
 */
export const EdgeTouchGlow = GObject.registerClass(
class EdgeTouchGlow extends St.DrawingArea {
    _init(width = 520, height = 130) {
        super._init({
            reactive: false,
            width,
            height,
            opacity: 0,
            visible: false,
        });
        Shell.util_set_hidden_from_pick(this, true);
        this.set_pivot_point(0.5, 0.5);
        this._color = { r: 0.49, g: 0.55, b: 1.0, a: 0.45 };
        this.connect('repaint', da => {
            const cr = da.get_context();
            const [w, h] = da.get_surface_size();
            cr.save();
            cr.translate(w / 2, h / 2);
            cr.scale(w / 2, h / 2);
            const pat = new Cairo.RadialGradient(0, 0, 0, 0, 0, 1);
            const c = this._color;
            pat.addColorStopRGBA(0.0, c.r, c.g, c.b, c.a);
            pat.addColorStopRGBA(0.35, c.r, c.g, c.b, c.a * 0.62);
            pat.addColorStopRGBA(0.7, c.r, c.g, c.b, c.a * 0.18);
            pat.addColorStopRGBA(1.0, c.r, c.g, c.b, 0.0);
            cr.setSource(pat);
            cr.arc(0, 0, 1, 0, 2 * Math.PI);
            cr.fill();
            cr.restore();
            cr.$dispose();
        });
    }

    setColor(color) {
        this._color = { r: color.r, g: color.g, b: color.b, a: 0.48 };
        if (!this.is_destroyed?.())
            this.queue_repaint();
    }

    pulseAt(stageX, stageY, durationMs) {
        if (durationMs <= 0 || this.is_destroyed?.())
            return;
        this.remove_all_transitions();
        this.set_position(Math.round(stageX - this.width / 2), Math.round(stageY - this.height / 2));
        this.scale_x = 0.35;
        this.scale_y = 0.35;
        this.opacity = 0;
        this.visible = true;
        this.queue_repaint();

        this.ease({
            scale_x: 1.0,
            scale_y: 1.0,
            opacity: 255,
            duration: Math.max(60, Math.round(durationMs * 0.22)),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this.is_destroyed?.())
                    return;
                this.ease({
                    opacity: 0,
                    duration: Math.max(120, Math.round(durationMs * 0.78)),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        if (!this.is_destroyed?.())
                            this.visible = false;
                    },
                });
            },
        });
    }
});
