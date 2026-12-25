// Rock-solid window open & minimize/restore animations using GNOME 51's native compositor.
//
// Zero monkey-patching of Main.wm._*WindowDone and zero per-window JS timeout loops,
// which completely eliminates ghost windows after closing and keeps everything GPU-smooth:
//   - Minimize / Unminimize: feeds exact Smooth Bar icon coordinates via win.set_icon_geometry()
//     so Mutter's GPU compositor glides windows smoothly straight into and out of the bar icon.
//   - Open (map): applies a crisp, non-blocking GPU ease (EASE_OUT_BACK / EASE_OUT_CUBIC).
//   - Close (destroy): handled completely natively by Mutter so closed windows NEVER linger.

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

export class WindowEffects {
    constructor({ getMotion, getEnabled, getIconStageRect }) {
        this._getMotion = getMotion;
        this._getEnabled = getEnabled;
        this._getIconStageRect = getIconStageRect;
        this._tracker = Shell.WindowTracker.get_default();
        this._destroyed = false;

        const wm = global.window_manager;
        this._signalIds = [
            [wm, wm.connect('map', (_wm, actor) => this._onMap(actor))],
            [wm, wm.connect('minimize', (_wm, actor) => this._syncIconGeometry(actor))],
            [wm, wm.connect('unminimize', (_wm, actor) => this._syncIconGeometry(actor))],
            [global.display, global.display.connect('notify::focus-window', () => {
                const win = global.display.focus_window;
                if (win)
                    this._syncWindowIconGeometry(win);
            })],
        ];
    }

    _syncIconGeometry(actor) {
        if (!actor || this._destroyed)
            return;
        const win = actor.get_meta_window?.();
        if (win)
            this._syncWindowIconGeometry(win);
    }

    _syncWindowIconGeometry(win) {
        if (!win || this._destroyed)
            return;
        try {
            const type = win.get_window_type();
            if (type !== Meta.WindowType.NORMAL && type !== Meta.WindowType.DIALOG)
                return;
            const app = this._tracker.get_window_app(win);
            if (!app)
                return;
            const rect = this._getIconStageRect(app.get_id(), win.get_monitor());
            if (!rect)
                return;
            const mtkRect = new Mtk.Rectangle({
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.max(1, Math.round(rect.width)),
                height: Math.max(1, Math.round(rect.height)),
            });
            win.set_icon_geometry(mtkRect);
        } catch (_e) {
            // Window may already be unmanaging
        }
    }

    syncAllWindows() {
        if (this._destroyed)
            return;
        for (const actor of global.get_window_actors()) {
            const win = actor.get_meta_window?.();
            if (win)
                this._syncWindowIconGeometry(win);
        }
    }

    _onMap(actor) {
        if (!actor || this._destroyed || !this._getEnabled())
            return;
        const motion = this._getMotion();
        if (motion.reduced)
            return;
        const win = actor.get_meta_window?.();
        if (!win)
            return;
        this._syncWindowIconGeometry(win);

        const type = win.get_window_type();
        if (type !== Meta.WindowType.NORMAL)
            return;

        // Fast, crisp GPU-only pop on open (never blocks or alters completed_map).
        const duration = Math.max(120, Math.round(185 / motion.k()));
        const mode = motion.style === 'calm'
            ? Clutter.AnimationMode.EASE_OUT_QUAD
            : Clutter.AnimationMode.EASE_OUT_CUBIC;

        actor.set_pivot_point(0.5, 0.5);
        actor.scale_x = 0.94;
        actor.scale_y = 0.94;
        actor.translation_y = 10;
        actor.opacity = 40;

        actor.ease({
            scale_x: 1.0,
            scale_y: 1.0,
            translation_y: 0,
            opacity: 255,
            duration,
            mode,
            onStopped: () => {
                if (!actor.is_destroyed?.()) {
                    actor.scale_x = 1.0;
                    actor.scale_y = 1.0;
                    actor.translation_y = 0;
                    actor.opacity = 255;
                }
            },
        });
    }

    destroy() {
        this._destroyed = true;
        for (const [obj, id] of this._signalIds) {
            try { obj.disconnect(id); } catch (_e) {}
        }
        this._signalIds = [];
    }
}
