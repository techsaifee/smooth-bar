// Floating glass Smooth taskbar island per monitor.
// Exact Smooth aesthetics & spring physics with Dash-to-Dock stability:
//   - Lens hover magnification with crisp retina icons (downsampled from high-res textures)
//   - Pure St.Widget slots (zero square St.Button hover/active/focus boxes)
//   - Circular click bloom hugging the icon itself
//   - Side divider slot cleanly separating pinned apps from unpinned open apps
//   - Reliable intellihide / auto-hide tracking window moves, resizes, and maximize
//   - Gliding hover window previews, drag-to-reorder, hop/dip launch & minimize feedback

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { EdgeTouchGlow, GlassSurface, spawnBloom } from './glass.js';
import { Animated, Motion, nowSec, sampleHop, Spring } from './motion.js';
import { PreviewPopup } from './previewPopup.js';

const LEAP = 14;
const STEP = 6;
const START_KEY = '__smooth_start__';

function createStartMarkIcon(size, color) {
    const area = new St.DrawingArea({
        width: size,
        height: size,
        reactive: false,
    });
    let currentColor = color;
    area._setColor = c => {
        currentColor = c;
        if (!area.is_destroyed?.())
            area.queue_repaint();
    };
    area.connect('repaint', da => {
        const cr = da.get_context();
        const [w, h] = da.get_surface_size();
        const gap = Math.max(2, Math.round(w * 0.14));
        const cell = (w - gap * 3) / 2;
        const rad = Math.max(2, cell * 0.34);

        const roundedRect = (x, y, rw, rh, r) => {
            cr.newSubPath();
            cr.arc(x + rw - r, y + r, r, -Math.PI / 2, 0);
            cr.arc(x + rw - r, y + rh - r, r, 0, Math.PI / 2);
            cr.arc(x + r, y + rh - r, r, Math.PI / 2, Math.PI);
            cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
            cr.closePath();
        };

        const positions = [
            [gap, gap, 0.96],
            [gap * 2 + cell, gap, 0.64],
            [gap, gap * 2 + cell, 0.64],
            [gap * 2 + cell, gap * 2 + cell, 0.96],
        ];
        for (const [x, y, alpha] of positions) {
            cr.setSourceRGBA(currentColor.r, currentColor.g, currentColor.b, alpha);
            roundedRect(x, y, cell, cell, rad);
            cr.fill();
        }
        cr.$dispose();
    });
    return area;
}

/**
 * Create a razor-sharp high-resolution app icon that stays crisp even at 1.5x hover magnification.
 */
function createCrispAppIcon(app, displaySize, magnifyScale) {
    const uiScale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
    const needed = Math.ceil(displaySize * Math.max(1.2, magnifyScale) * uiScale);
    // Snap up to standard icon theme sizes for the sharpest possible raster/SVG rendering
    const texSize = [96, 128, 192, 256].find(s => s >= needed) || 256;

    const icon = app.create_icon_texture(texSize);
    if (icon.set_icon_size)
        icon.set_icon_size(texSize);
    icon.set_size(displaySize, displaySize);
    // Prefer trilinear / linear downsampling when available
    try {
        if (icon.set_minification_filter)
            icon.set_minification_filter(Clutter.ScalingFilter.TRILINEAR);
        if (icon.set_magnification_filter)
            icon.set_magnification_filter(Clutter.ScalingFilter.LINEAR);
    } catch (_e) {}
    return icon;
}

class BarMenu {
    constructor(getPalette, onClose = null) {
        this._getPalette = getPalette;
        this._onClose = onClose;
        this._backdrop = new St.Widget({
            reactive: true,
            visible: false,
            x: 0,
            y: 0,
        });
        this._backdrop.connect('button-press-event', () => {
            this.close(false);
            return Clutter.EVENT_STOP;
        });

        this._glass = new GlassSurface({
            cornerRadius: 16,
            styleClass: 'smooth-bar-menu-box',
            reactive: true,
            blurEnabled: false,
        });
        this._glass.visible = false;
        this._glass.opacity = 0;

        this._scroll = new St.ScrollView({
            overlay_scrollbars: true,
            enable_mouse_scrolling: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'spacing: 2px;',
            x_expand: true,
        });
        this._scroll.set_child(this._box);
        this._glass.setContent(this._scroll);

        this._captureId = 0;
        this._focusId = 0;
        this._overviewId = 0;
        this._open = false;
        Main.uiGroup.add_child(this._backdrop);
        Main.uiGroup.add_child(this._glass);
    }

    get isOpen() {
        return this._open;
    }

    open(items, stageX, anchorTopY, anchorBottomY, monitor, edge, motion) {
        this.close(true);
        const pal = this._getPalette();
        // Richer opaque tint so underlying window text never bleeds through menu items
        const menuPal = {
            ...pal,
            tintTop: pal.tintTop.alpha(pal.dark ? 0.94 : 0.96),
            tintBottom: pal.tintBottom.alpha(pal.dark ? 0.96 : 0.98),
        };
        this._glass.setPalette(menuPal);
        this._box.remove_all_children();

        for (const item of items) {
            if (item.separator) {
                this._box.add_child(new St.Widget({
                    style_class: 'smooth-bar-menu-sep',
                    style: `background-color: ${pal.line.toRgbaCss()};`,
                }));
                continue;
            }
            if (item.header) {
                this._box.add_child(new St.Label({
                    text: item.header,
                    style_class: 'smooth-bar-menu-title',
                    x_align: Clutter.ActorAlign.START,
                    style: `color: ${pal.dim.toRgbaCss()};`,
                }));
                continue;
            }
            const btn = new St.Button({
                label: item.label,
                style_class: 'smooth-bar-menu-item',
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                reactive: true,
                can_focus: false,
                style: `color: ${item.danger ? pal.bad.toRgbaCss() : pal.text.toRgbaCss()}; background-color: transparent; text-align: left;`,
            });
            if (btn.child)
                btn.child.x_align = Clutter.ActorAlign.START;
            btn.connect('enter-event', () => {
                btn.set_style(`color: ${item.danger ? pal.bad.toRgbaCss() : pal.text.toRgbaCss()}; background-color: ${pal.raised.toRgbaCss()}; text-align: left;`);
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('leave-event', () => {
                btn.set_style(`color: ${item.danger ? pal.bad.toRgbaCss() : pal.text.toRgbaCss()}; background-color: transparent; text-align: left;`);
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('clicked', () => {
                this.close(true);
                item.action?.();
            });
            this._box.add_child(btn);
        }

        const pad = 6;
        this._box.set_size(-1, -1);
        const [, natW] = this._box.get_preferred_width(-1);
        const contentW = Math.max(210, Math.min(280, Math.round(natW + 12)));
        const [, natH] = this._box.get_preferred_height(contentW);
        const maxContentH = Math.max(160, Math.min(460, monitor.height - 110));
        const contentH = Math.min(Math.round(natH), maxContentH);
        const w = contentW + pad * 2;
        const h = contentH + pad * 2;

        this._scroll.set_position(pad, pad);
        this._scroll.set_size(contentW, contentH);
        this._glass.setSize(w, h);

        let x = Math.round(stageX - w / 2);
        x = Math.max(monitor.x + 8, Math.min(monitor.x + monitor.width - w - 8, x));
        let y = edge === 'bottom'
            ? Math.round(anchorTopY - h - 8)
            : Math.round(anchorBottomY + 8);
        y = Math.max(monitor.y + 8, Math.min(monitor.y + monitor.height - h - 8, y));

        // Full-monitor transparent click-catcher guarantees clicking ANYWHERE outside closes menu!
        this._backdrop.set_position(monitor.x, monitor.y);
        this._backdrop.set_size(monitor.width, monitor.height);
        this._backdrop.show();
        Main.uiGroup.set_child_above_sibling(this._backdrop, null);

        this._glass.set_position(x, y);
        this._glass.set_pivot_point(0.5, edge === 'bottom' ? 1.0 : 0.0);
        this._glass.scale_x = 0.94;
        this._glass.scale_y = 0.94;
        this._glass.opacity = 0;
        this._glass.show();
        Main.uiGroup.set_child_above_sibling(this._glass, this._backdrop);
        this._open = true;

        this._glass.remove_all_transitions();
        this._glass.ease({
            scale_x: 1.0,
            scale_y: 1.0,
            opacity: 255,
            duration: Math.max(80, motion.popoverMs()),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._captureId = global.stage.connect('captured-event', (_stage, ev) => {
            if (!this._open)
                return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close(false);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._focusId = global.display.connect('notify::focus-window', () => {
            if (this._open)
                this.close(false);
        });
        this._overviewId = Main.overview.connect('showing', () => {
            if (this._open)
                this.close(true);
        });
    }

    close(immediate = false) {
        if (this._captureId) {
            try { global.stage.disconnect(this._captureId); } catch (_e) {}
            this._captureId = 0;
        }
        if (this._focusId) {
            try { global.display.disconnect(this._focusId); } catch (_e) {}
            this._focusId = 0;
        }
        if (this._overviewId) {
            try { Main.overview.disconnect(this._overviewId); } catch (_e) {}
            this._overviewId = 0;
        }
        if (!this._backdrop.is_destroyed?.())
            this._backdrop.hide();
        if (!this._open)
            return;
        this._open = false;
        this._onClose?.();
        if (this._glass.is_destroyed?.())
            return;
        this._glass.remove_all_transitions();
        if (immediate) {
            this._glass.visible = false;
            this._glass.opacity = 0;
            return;
        }
        this._glass.ease({
            scale_x: 0.96,
            scale_y: 0.96,
            opacity: 0,
            duration: 80,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._open && !this._glass.is_destroyed?.())
                    this._glass.visible = false;
            },
        });
    }

    destroy() {
        this.close(true);
        if (!this._backdrop.is_destroyed?.())
            this._backdrop.destroy();
        if (!this._glass.is_destroyed?.())
            this._glass.destroy();
    }
}

export class SmoothBar {
    constructor({ monitor, settings, loop, getMotion, getPalette, getPipelineId, onOpenPrefs, onLayoutSettled }) {
        this.monitor = monitor;
        this._settings = settings;
        this._loop = loop;
        this._getMotion = getMotion;
        this._getPalette = getPalette;
        this._getPipelineId = getPipelineId;
        this._onOpenPrefs = onOpenPrefs;
        this._onLayoutSettled = onLayoutSettled;

        this._appSystem = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._favorites = AppFavorites.getAppFavorites();

        this._slots = new Map();
        this._order = [];
        this._starting = new Map();
        this._leaving = new Set();
        this._watchedWindows = new Map(); // Meta.Window -> array of signal ids
        this._destroyed = false;

        this._lastW = -1;
        this._lastH = -1;
        this._lastX = -1;
        this._lastY = -1;

        this._lensX = new Animated(0);
        this._lensXTarget = 0;
        this._lensK = new Animated(0);
        this._lensActive = false;
        this._pointerInside = false;

        this._barWidth = new Animated(120);
        this._carrierY = new Animated(0);
        this._carrierScale = new Animated(1);
        this._carrierOp = new Animated(255);
        this._markAngle = new Animated(0);

        // Side divider separating pinned apps from unpinned open apps
        this._dividerX = new Animated(0);
        this._dividerOp = new Animated(0);
        this._dividerVisible = false;

        this._hidden = false;
        this._revealed = false;
        this._fullscreen = false;
        this._hideTimerId = 0;
        this._edgeTimerId = 0;
        this._pointerWatchId = 0;
        this._syncIdleId = 0;
        this._dragging = null;
        this._autoHideCheckId = 0;
        this._animTaskId = 0;

        // Touchpad two-finger swipe / scroll workspace switching state
        this._scrollAccum = 0;
        this._scrollCooldownUntil = 0;
        this._scrollResetId = 0;
        try {
            this._touchpadSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.peripherals.touchpad' });
        } catch (_e) {
            this._touchpadSettings = null;
        }

        this._buildActors();
        this._previews = new PreviewPopup({
            loop: this._loop,
            getMotion: this._getMotion,
            getPalette: this._getPalette,
            getEdge: () => this._settings.get_string('position'),
            onActivateWindow: win => Main.activateWindow(win),
            onCloseWindow: win => win.delete(global.get_current_time()),
        });
        this._menu = new BarMenu(this._getPalette, () => {
            if (!this._destroyed && !this._pointerIsOverBar()) {
                this._resetLens();
                this._scheduleAutoHide();
            }
        });

        this._connectSignals();
        this.applyPalette();
        this.rebuildGeometry();
        this._syncApps(true);
        this._updateAutoHide();
    }

    _metrics() {
        const icon = Math.max(24, Math.min(64, this._settings.get_int('icon-size') || 38));
        const space = Math.max(0.85, Math.min(1.35, this._settings.get_double('bar-scale') || 1.0));
        const padV = Math.round(9 * space);
        const h = icon + padV * 2;
        const slot = Math.round(icon + 18 * space);
        const padX = Math.round(7 * space);
        const margin = Math.max(0, Math.min(120, this._settings.get_int('bar-offset')));
        const dividerW = Math.round(14 * space);
        return {
            scale: icon / 28,
            h,
            slot,
            icon,
            padX,
            margin,
            dividerW,
            radius: Math.round(h / 2),
        };
    }

    _edge() {
        return this._settings.get_string('position') === 'top' ? 'top' : 'bottom';
    }

    _buildActors() {
        this._strutActor = new Clutter.Actor({
            reactive: false,
            x: this.monitor.x,
            y: this.monitor.y,
            width: this.monitor.width,
            height: 1,
        });
        Shell.util_set_hidden_from_pick(this._strutActor, true);
        Main.layoutManager.addChrome(this._strutActor, {
            affectsStruts: this._settings.get_string('autohide') === 'never',
            trackFullscreen: true,
        });

        this._touchGlow = new EdgeTouchGlow(520, 130);
        Main.layoutManager.addChrome(this._touchGlow, {
            affectsStruts: false,
            trackFullscreen: true,
        });

        this._edgeTrigger = new St.Widget({
            reactive: true,
            track_hover: true,
            visible: false,
            x: this.monitor.x,
            y: this.monitor.y,
            width: this.monitor.width,
            height: 6,
        });
        this._edgeTrigger.connect('enter-event', () => {
            this._onEdgeEnter();
            return Clutter.EVENT_PROPAGATE;
        });
        this._edgeTrigger.connect('motion-event', () => {
            if (!this._revealed && this._hidden)
                this._onEdgeEnter();
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(this._edgeTrigger, {
            affectsStruts: false,
            trackFullscreen: true,
        });

        this._carrier = new Clutter.Actor({
            reactive: false,
            clip_to_allocation: false,
        });
        this._glass = new GlassSurface({
            cornerRadius: 28,
            styleClass: 'smooth-bar-island',
            reactive: true,
            blurEnabled: this._settings.get_boolean('glass-blur'),
            pipelineId: this._getPipelineId?.() || 'pipeline_dock',
        });
        this._glass.track_hover = true;
        this._carrier.add_child(this._glass);

        this._stage = new Clutter.Actor({
            layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: false,
            reactive: false,
        });
        this._glass.setContent(this._stage);

        // Sleek vertical divider between pinned apps and unpinned open apps
        this._divider = new St.Widget({
            style_class: 'smooth-bar-divider',
            reactive: false,
            width: 2,
            height: 24,
            opacity: 0,
            visible: false,
        });
        Shell.util_set_hidden_from_pick(this._divider, true);
        this._stage.add_child(this._divider);

        this._glass.connect('enter-event', (_actor, event) => {
            this._pointerInside = true;
            this._cancelHideTimer();
            const [ex] = event.get_coords();
            this._updateLensTarget(ex, true);
            return Clutter.EVENT_PROPAGATE;
        });
        this._glass.connect('motion-event', (_actor, event) => {
            const [ex] = event.get_coords();
            this._updateLensTarget(ex, true);
            return Clutter.EVENT_PROPAGATE;
        });
        this._glass.connect('leave-event', () => {
            this._pointerInside = false;
            this._lensActive = false;
            this._lensK.go(0, this._hoverMotion().feedback(), { now: nowSec() });
            this._kickAnim();
            this._previews.scheduleHide(320);
            this._scheduleAutoHide();
            return Clutter.EVENT_PROPAGATE;
        });
        this._glass.connect('scroll-event', (_actor, event) => {
            return this._onBarScroll(event);
        });
        this._glass.connect('button-release-event', (_actor, event) => {
            if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                const target = global.stage.get_event_actor(event);
                if (target === this._glass || target === this._stage || target === this._glass._tintLayer) {
                    const [ex] = event.get_coords();
                    this._openBarMenu(ex);
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        Main.layoutManager.addChrome(this._carrier, {
            affectsStruts: false,
            trackFullscreen: true,
        });
        if (Main.layoutManager.overviewGroup) {
            try {
                Main.layoutManager.uiGroup.set_child_above_sibling(
                    this._edgeTrigger,
                    Main.layoutManager.overviewGroup
                );
                Main.layoutManager.uiGroup.set_child_above_sibling(
                    this._carrier,
                    this._edgeTrigger
                );
            } catch (_e) {}
        }
    }

    _connectSignals() {
        this._signals = [];
        const add = (obj, sig, fn) => {
            const id = obj.connect(sig, fn);
            this._signals.push([obj, id]);
        };

        add(this._favorites, 'changed', () => this._queueSync());
        add(this._appSystem, 'app-state-changed', () => this._queueSync());
        add(this._tracker, 'notify::focus-app', () => this._queueSync());
        add(global.display, 'notify::focus-window', () => {
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.display, 'window-created', (_disp, win) => {
            this._watchWindow(win);
            this._onWindowCreated(win);
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.display, 'window-demands-attention', () => this._queueSync());
        add(global.display, 'window-marked-urgent', () => this._queueSync());
        add(global.display, 'in-fullscreen-changed', () => this._updateFullscreen());
        add(global.display, 'restacked', () => this._queueAutoHideCheck());
        add(global.window_manager, 'switch-workspace', () => {
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.window_manager, 'minimize', () => {
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.window_manager, 'unminimize', () => {
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.window_manager, 'map', (_wm, actor) => {
            const win = actor?.get_meta_window?.();
            if (win)
                this._watchWindow(win);
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.window_manager, 'destroy', () => {
            this._queueSync();
            this._queueAutoHideCheck();
        });
        add(global.window_manager, 'size-changed', () => this._queueAutoHideCheck());
        add(Main.overview, 'showing', () => {
            this._markAngle.go(90, this._getMotion().panel(), { now: nowSec() });
            this._kickAnim();
            this._previews.hide(true);
            this._menu.close(true);
            this._updateAutoHide();
        });
        add(Main.overview, 'hiding', () => {
            this._markAngle.go(0, this._getMotion().panel(), { now: nowSec() });
            this._kickAnim();
            this._updateAutoHide();
        });

        this._settingsIds = [
            this._settings.connect('changed::position', () => {
                this.rebuildGeometry();
                this._syncApps(true);
                this._updateAutoHide();
            }),
            this._settings.connect('changed::autohide', () => {
                this._revealed = false;
                this._updateStrut();
                this._updateAutoHide();
            }),
            this._settings.connect('changed::icon-size', () => {
                this.rebuildGeometry();
                this._rebuildAllIcons();
                this._syncApps(true);
            }),
            this._settings.connect('changed::bar-scale', () => {
                this.rebuildGeometry();
                this._syncApps(true);
            }),
            this._settings.connect('changed::bar-offset', () => {
                this.rebuildGeometry();
                this._onLayoutSettled?.();
            }),
            this._settings.connect('changed::show-apps-button', () => {
                this._syncApps(false);
            }),
            this._settings.connect('changed::magnify', () => {
                if (!this._settings.get_boolean('magnify'))
                    this._resetLens();
                this._kickAnim();
            }),
            this._settings.connect('changed::hover-bounce', () => {
                if (!this._settings.get_boolean('hover-bounce')) {
                    this._resetLens();
                    for (const slot of this._slots.values()) {
                        slot.hop = null;
                        slot.dipY.set(0);
                    }
                }
                this._kickAnim();
            }),
            this._settings.connect('changed::magnify-scale', () => {
                this._rebuildAllIcons();
                this._kickAnim();
            }),
        ];
    }

    _watchWindow(win) {
        if (!win || this._watchedWindows.has(win) || this._destroyed)
            return;
        const ids = [
            win.connect('unmanaged', () => {
                this._unwatchWindow(win);
                this._queueSync();
                this._queueAutoHideCheck();
            }),
            win.connect('position-changed', () => this._queueAutoHideCheck()),
            win.connect('size-changed', () => this._queueAutoHideCheck()),
            win.connect('notify::maximized-horizontally', () => this._queueAutoHideCheck()),
            win.connect('notify::maximized-vertically', () => this._queueAutoHideCheck()),
            win.connect('notify::fullscreen', () => this._updateFullscreen()),
        ];
        this._watchedWindows.set(win, ids);
    }

    _unwatchWindow(win) {
        const ids = this._watchedWindows.get(win);
        if (!ids)
            return;
        this._watchedWindows.delete(win);
        for (const id of ids) {
            try { win.disconnect(id); } catch (_e) {}
        }
    }

    setBlurEnabled(enabled) {
        if (!this._destroyed && !this._glass.is_destroyed?.())
            this._glass.setBlurEnabled(enabled);
    }

    setPipelineId(pipelineId) {
        if (!this._destroyed && !this._glass.is_destroyed?.())
            this._glass.setPipelineId(pipelineId);
    }

    _updateStrut() {
        if (this._destroyed || this._strutActor.is_destroyed?.())
            return;
        const m = this._metrics();
        const edge = this._edge();
        const reserve = this._settings.get_string('autohide') === 'never';
        const stripH = m.h + m.margin * 2 - 4;
        this._strutActor.set_position(
            this.monitor.x,
            edge === 'bottom' ? this.monitor.y + this.monitor.height - stripH : this.monitor.y
        );
        this._strutActor.set_size(this.monitor.width, stripH);

        Main.layoutManager.untrackChrome(this._strutActor);
        Main.layoutManager.addChrome(this._strutActor, {
            affectsStruts: reserve,
            trackFullscreen: true,
        });
    }

    rebuildGeometry() {
        if (this._destroyed)
            return;
        const m = this._metrics();
        const edge = this._edge();
        this._glass.setCornerRadius(m.radius);
        this._lastW = -1;
        this._lastH = -1;
        this._lastX = -1;
        this._lastY = -1;

        this._carrier.set_pivot_point(0.5, edge === 'bottom' ? 1.0 : 0.0);
        this._edgeTrigger.set_position(
            this.monitor.x,
            edge === 'bottom' ? this.monitor.y + this.monitor.height - 6 : this.monitor.y
        );
        this._edgeTrigger.set_size(this.monitor.width, 6);

        const divH = Math.round(m.h * 0.54);
        this._divider.set_size(2, divH);
        this._divider.y = Math.round((m.h - divH) / 2);

        this._updateStrut();
        this._positionCarrier();
    }

    _positionCarrier() {
        if (this._destroyed || this._carrier.is_destroyed?.())
            return;
        const m = this._metrics();
        const edge = this._edge();
        const w = Math.max(m.slot, Math.round(this._barWidth.value()));
        const h = m.h;

        if (w !== this._lastW || h !== this._lastH) {
            this._lastW = w;
            this._lastH = h;
            this._glass.setSize(w, h);
            this._stage.set_size(w, h);
            this._carrier.set_size(w, h);
        }

        const baseX = Math.round(this.monitor.x + (this.monitor.width - w) / 2);
        const baseY = Math.round(edge === 'bottom'
            ? this.monitor.y + this.monitor.height - m.margin - h
            : this.monitor.y + m.margin);

        if (baseX !== this._lastX || baseY !== this._lastY) {
            this._lastX = baseX;
            this._lastY = baseY;
            this._carrier.set_position(baseX, baseY);
        }
    }

    applyPalette() {
        if (this._destroyed)
            return;
        const pal = this._getPalette();
        this._glass.setPalette(pal);
        this._previews.setPalette(pal);
        this._touchGlow.setColor(pal.accent);
        this._divider.set_style(`background-color: ${pal.rim.alpha(pal.dark ? 0.24 : 0.30).toRgbaCss()}; border-radius: 999px;`);

        const startSlot = this._slots.get(START_KEY);
        if (startSlot?.iconActor?._setColor)
            startSlot.iconActor._setColor(pal.text);

        for (const slot of this._slots.values()) {
            if (!slot.isStart)
                this._updateDotAppearance(slot, false);
        }
    }

    _rebuildAllIcons() {
        if (this._destroyed)
            return;
        const m = this._metrics();
        const maxMag = Math.max(1.0, Math.min(1.6, this._settings.get_double('magnify-scale') || 1.35));
        for (const slot of this._slots.values()) {
            if (slot.iconWrap.is_destroyed?.())
                continue;
            slot.iconWrap.remove_all_children();
            if (slot.isStart) {
                const iconSize = Math.max(20, m.icon - 6);
                slot.iconActor = createStartMarkIcon(iconSize, this._getPalette().text);
                slot.iconActor.set_position(
                    Math.round((m.icon - iconSize) / 2),
                    Math.round((m.icon - iconSize) / 2)
                );
            } else {
                slot.iconActor = createCrispAppIcon(slot.app, m.icon, maxMag);
            }
            slot.iconWrap.add_child(slot.iconActor);
        }
    }

    _queueSync() {
        if (this._syncIdleId || this._destroyed)
            return;
        this._syncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncIdleId = 0;
            if (!this._destroyed)
                this._syncApps(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _getAppWindows(app) {
        if (!app)
            return [];
        return app.get_windows().filter(w =>
            !w.skip_taskbar &&
            w.get_window_type() !== Meta.WindowType.DESKTOP &&
            w.get_window_type() !== Meta.WindowType.DOCK
        );
    }

    _onWindowCreated(win) {
        if (!win)
            return;
        const app = this._tracker.get_window_app(win);
        if (!app)
            return;
        const id = app.get_id();
        const entry = this._starting.get(id);
        if (entry && this._getAppWindows(app).length > entry.had)
            this._stopHopping(id);
    }

    _syncApps(first = false) {
        if (this._destroyed)
            return;
        const m = this._metrics();
        const motion = this._getMotion();
        const now = nowSec();
        const edge = this._edge();

        const favMap = this._favorites.getFavoriteMap() || {};
        const favIds = new Set(Object.keys(favMap));
        const favApps = this._favorites.getFavorites();
        const runningApps = this._appSystem.get_running().filter(a => this._getAppWindows(a).length > 0);

        const ordered = [];
        const seen = new Set();

        if (this._settings.get_boolean('show-apps-button')) {
            ordered.push({ key: START_KEY, isStart: true, app: null, pinned: true });
            seen.add(START_KEY);
        }

        for (const app of favApps) {
            const id = app.get_id();
            if (seen.has(id))
                continue;
            seen.add(id);
            ordered.push({ key: id, isStart: false, app, pinned: true });
        }

        const pinnedEndIdx = ordered.length; // where unpinned open apps begin
        let unpinnedCount = 0;

        for (const app of runningApps) {
            const id = app.get_id();
            if (seen.has(id))
                continue;
            seen.add(id);
            ordered.push({ key: id, isStart: false, app, pinned: favIds.has(id) });
            unpinnedCount++;
        }

        const hasDivider = unpinnedCount > 0 && pinnedEndIdx > 0;
        const focusApp = this._tracker.focus_app;
        const newKeys = new Set(ordered.map(x => x.key));

        for (const [key, slot] of [...this._slots]) {
            if (!newKeys.has(key) && !this._leaving.has(key)) {
                this._leaving.add(key);
                this._slots.delete(key);
                if (!slot.holder.is_destroyed?.()) {
                    slot.pic.reactive = false;
                    const outMs = motion.popoverMs() || 1;
                    slot.holder.remove_all_transitions();
                    slot.pic.remove_all_transitions();
                    slot.pic.ease({
                        scale_x: 0.38,
                        scale_y: 0.38,
                        duration: outMs,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                    slot.holder.ease({
                        opacity: 0,
                        duration: outMs,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: () => {
                            this._leaving.delete(key);
                            if (!slot.holder.is_destroyed?.())
                                slot.holder.destroy();
                        },
                    });
                } else {
                    this._leaving.delete(key);
                }
            }
        }

        this._order = ordered.map(x => x.key);

        const targetW = m.padX * 2 + ordered.length * m.slot + (hasDivider ? m.dividerW : 0);
        if (first)
            this._barWidth.set(targetW);
        else
            this._barWidth.go(targetW, motion.follow(), { now });

        // Position vertical divider cleanly between pinned apps and unpinned open apps
        if (hasDivider) {
            const divTargetX = m.padX + pinnedEndIdx * m.slot + Math.round((m.dividerW - 2) / 2);
            this._divider.visible = true;
            if (first || !this._dividerVisible) {
                this._dividerX.set(divTargetX);
                this._divider.x = divTargetX;
            } else {
                this._dividerX.go(divTargetX, motion.follow(), { now });
            }
            if (first)
                this._dividerOp.set(255);
            else
                this._dividerOp.go(255, motion.feedback(), { now });
            this._dividerVisible = true;
        } else {
            this._dividerVisible = false;
            if (first) {
                this._dividerOp.set(0);
                this._divider.visible = false;
            } else {
                this._dividerOp.go(0, motion.retreat(), { now });
            }
        }

        ordered.forEach((item, idx) => {
            const extra = (hasDivider && idx >= pinnedEndIdx) ? m.dividerW : 0;
            const targetX = m.padX + idx * m.slot + extra;
            let slot = this._slots.get(item.key);
            const isFresh = !slot;

            if (isFresh) {
                slot = this._createSlot(item, m, edge);
                this._slots.set(item.key, slot);
                this._stage.add_child(slot.holder);
                slot.x.set(targetX);
                slot.holder.set_position(Math.round(targetX), 0);

                if (!first) {
                    const enterSpring = this._settings.get_boolean('hover-bounce')
                        ? motion.bounce()
                        : motion.feedback();
                    slot.appearScale.go(1.0, enterSpring, { from: this._settings.get_boolean('hover-bounce') ? 0.35 : 0.85, now });
                    slot.holder.opacity = 0;
                    slot.holder.ease({
                        opacity: 255,
                        duration: motion.contentInMs() || 1,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                } else {
                    slot.appearScale.set(1.0);
                    slot.holder.opacity = 255;
                }
            } else {
                slot.app = item.app;
                slot.pinned = item.pinned;
                if (slot.slotSize !== m.slot || slot.iconSize !== m.icon || slot.edge !== edge || slot.barH !== m.h)
                    this._relayoutSlot(slot, m, edge);
                if (this._dragging?.key !== item.key)
                    slot.x.go(targetX, first ? null : motion.follow(), { now });
            }

            if (!item.isStart) {
                const windows = this._getAppWindows(item.app);
                windows.forEach(w => this._watchWindow(w));
                const isActive = focusApp && focusApp.get_id() === item.key && windows.length > 0;
                const isAlert = windows.some(w => w.demands_attention);
                slot.windows = windows;
                slot.isActive = Boolean(isActive);
                slot.isAlert = isAlert;
                this._updateDotAppearance(slot, !first && !isFresh);

                const startInfo = this._starting.get(item.key);
                if (startInfo && windows.length > startInfo.had)
                    this._stopHopping(item.key);
            }
        });

        this._positionCarrier();
        this._kickAnim();
        if (first)
            this._onLayoutSettled?.();
    }

    _createSlot(item, m, edge) {
        const holder = new Clutter.Actor({
            width: m.slot,
            height: m.h,
            reactive: false,
            clip_to_allocation: false,
        });
        const groundY = edge === 'bottom' ? 1.0 : 0.0;
        holder.set_pivot_point(0.5, groundY);

        // Pure St.Widget (NOT St.Button) so GNOME's theme never draws a square hover/active/focus box!
        const pic = new St.Widget({
            style_class: 'smooth-bar-slot',
            layout_manager: new Clutter.FixedLayout(),
            reactive: true,
            can_focus: false,
            width: m.slot,
            height: m.h,
            clip_to_allocation: false,
        });
        pic.set_pivot_point(0.5, item.isStart ? 0.5 : groundY);

        const iconWrap = new Clutter.Actor({
            layout_manager: new Clutter.FixedLayout(),
            width: m.icon,
            height: m.icon,
            reactive: false,
            clip_to_allocation: false,
            x: Math.round((m.slot - m.icon) / 2),
            y: Math.round((m.h - m.icon) / 2 - (edge === 'bottom' ? 1 : -1)),
        });

        const maxMag = Math.max(1.0, Math.min(1.6, this._settings.get_double('magnify-scale') || 1.35));
        let iconActor;
        if (item.isStart) {
            const iconSize = Math.max(20, m.icon - 6);
            iconActor = createStartMarkIcon(iconSize, this._getPalette().text);
            iconActor.set_position(
                Math.round((m.icon - iconSize) / 2),
                Math.round((m.icon - iconSize) / 2)
            );
        } else {
            iconActor = createCrispAppIcon(item.app, m.icon, maxMag);
        }
        iconWrap.add_child(iconActor);
        pic.add_child(iconWrap);
        holder.add_child(pic);

        const dotH = Math.max(3, Math.round(3.5 * Math.min(1.3, m.scale)));
        const dot = new St.Widget({
            style_class: 'smooth-bar-dot',
            reactive: false,
            height: dotH,
            width: 0,
            opacity: 0,
            y: edge === 'bottom' ? Math.round(m.h - dotH - 2) : 2,
        });
        if (!item.isStart)
            holder.add_child(dot);

        const slot = {
            key: item.key,
            isStart: item.isStart,
            app: item.app,
            pinned: item.pinned,
            holder,
            pic,
            iconWrap,
            iconActor,
            dot,
            windows: [],
            isActive: false,
            isAlert: false,
            slotSize: m.slot,
            iconSize: m.icon,
            barH: m.h,
            edge,
            x: new Animated(0),
            appearScale: new Animated(1),
            pressScale: new Animated(1),
            emergeY: new Animated(0),
            emergeScale: new Animated(1),
            dipY: new Animated(0),
            dotW: new Animated(0),
            dotOp: new Animated(0),
            hop: null,
            pressed: false,
        };

        this._wireSlotEvents(slot);
        return slot;
    }

    _relayoutSlot(slot, m, edge) {
        const groundY = edge === 'bottom' ? 1.0 : 0.0;
        slot.slotSize = m.slot;
        slot.iconSize = m.icon;
        slot.barH = m.h;
        slot.edge = edge;

        slot.holder.set_size(m.slot, m.h);
        slot.holder.set_pivot_point(0.5, groundY);
        slot.pic.set_size(m.slot, m.h);
        slot.pic.set_pivot_point(0.5, slot.isStart ? 0.5 : groundY);
        slot.iconWrap.set_size(m.icon, m.icon);
        slot.iconWrap.set_position(
            Math.round((m.slot - m.icon) / 2),
            Math.round((m.h - m.icon) / 2 - (edge === 'bottom' ? 1 : -1))
        );
        const dotH = Math.max(3, Math.round(3.5 * Math.min(1.3, m.scale)));
        slot.dot.height = dotH;
        slot.dot.y = edge === 'bottom' ? Math.round(m.h - dotH - 2) : 2;
    }

    _wireSlotEvents(slot) {
        slot.pic.connect('enter-event', (_actor, event) => {
            this._pointerInside = true;
            this._cancelHideTimer();
            const [ex] = event.get_coords();
            this._updateLensTarget(ex, true);

            if (!this._dragging && !this._menu.isOpen) {
                const [sx] = slot.holder.get_transformed_position();
                const centerX = sx + slot.holder.width / 2;
                const topY = this._carrier.y;
                const botY = this._carrier.y + this._carrier.height;
                if (slot.isStart) {
                    this._previews.hide(false);
                    this._previews.showTooltip('All Applications', centerX, topY, botY, this.monitor);
                } else {
                    this._previews.scheduleShow(
                        slot.app,
                        slot.windows,
                        centerX,
                        topY,
                        botY,
                        this.monitor,
                        this._settings.get_boolean('show-previews')
                    );
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        slot.pic.connect('leave-event', () => {
            if (slot.pressed) {
                slot.pressed = false;
                slot.pressScale.go(1.0, this._hoverMotion().bounce(), { now: nowSec() });
                this._kickAnim();
            }
            this._previews.scheduleHide(320);
            return Clutter.EVENT_PROPAGATE;
        });

        slot.pic.connect('button-press-event', (_actor, event) => {
            const button = event.get_button();
            const motion = this._getMotion();
            const [ex] = event.get_coords();

            if (button === Clutter.BUTTON_PRIMARY) {
                slot.pressed = true;
                slot.pressScale.go(0.80, motion.feedback(), { now: nowSec() });
                this._kickAnim();

                // Soft circular glow tightly around the icon itself (no square box!)
                spawnBloom(slot.iconWrap, {
                    size: slot.iconSize,
                    color: this._getPalette().glow,
                    durationMs: motion.bloomMs(),
                });

                if (!slot.isStart && slot.pinned)
                    this._beginPotentialDrag(slot, ex);

                return Clutter.EVENT_STOP;
            }

            if (button === Clutter.BUTTON_SECONDARY) {
                this._previews.hide(true);
                if (slot.isStart)
                    this._openBarMenu(ex);
                else
                    this._openAppMenu(slot, ex);
                return Clutter.EVENT_STOP;
            }

            if (button === Clutter.BUTTON_MIDDLE && !slot.isStart) {
                this._launchApp(slot.app);
                return Clutter.EVENT_STOP;
            }

            return Clutter.EVENT_PROPAGATE;
        });

        slot.pic.connect('button-release-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;

            const wasDragged = this._dragging?.moved;
            this._endDrag();

            if (!slot.pressed)
                return Clutter.EVENT_STOP;
            slot.pressed = false;
            const relSpring = this._settings.get_boolean('hover-bounce')
                ? this._hoverMotion().bounce()
                : this._hoverMotion().feedback();
            slot.pressScale.go(1.0, relSpring, { now: nowSec() });
            this._kickAnim();

            if (wasDragged)
                return Clutter.EVENT_STOP;

            if (slot.isStart) {
                this._previews.hide(true);
                if (Main.overview.visible)
                    Main.overview.hide();
                else
                    Main.overview.showApps();
            } else {
                this._activateApp(slot);
            }

            return Clutter.EVENT_STOP;
        });
    }

    _beginPotentialDrag(slot, startX) {
        this._endDrag();
        const favIds = this._favorites.getFavorites().map(a => a.get_id());
        const drag = {
            key: slot.key,
            slot,
            startX,
            origSlotX: slot.x.target,
            moved: false,
            captureId: 0,
            favIds,
        };
        drag.captureId = global.stage.connect('captured-event', (_stage, ev) => {
            if (this._dragging !== drag)
                return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.MOTION) {
                const [mx] = ev.get_coords();
                const dx = mx - drag.startX;
                if (!drag.moved && Math.abs(dx) < 8)
                    return Clutter.EVENT_PROPAGATE;
                drag.moved = true;
                this._previews.hide(true);
                const m = this._metrics();
                const startOffset = this._settings.get_boolean('show-apps-button') ? 1 : 0;
                const minX = m.padX + startOffset * m.slot;
                const maxX = Math.max(minX, minX + Math.max(0, drag.favIds.length - 1) * m.slot);
                const clampedX = Math.max(minX, Math.min(maxX, drag.origSlotX + dx));
                slot.x.set(clampedX);
                slot.holder.x = Math.round(clampedX);
                this._stage.set_child_above_sibling(slot.holder, null);
                this._maybeSwapPinned(drag, clampedX + m.slot / 2);
                return Clutter.EVENT_STOP;
            }
            if (ev.type() === Clutter.EventType.BUTTON_RELEASE) {
                const moved = drag.moved;
                this._endDrag();
                if (moved) {
                    slot.pressed = false;
                    const relSpring = this._settings.get_boolean('hover-bounce')
                        ? this._hoverMotion().bounce()
                        : this._hoverMotion().feedback();
                    slot.pressScale.go(1.0, relSpring, { now: nowSec() });
                    this._commitDragOrder(drag);
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._dragging = drag;
    }

    _maybeSwapPinned(drag, centerX) {
        const m = this._metrics();
        const startOffset = this._settings.get_boolean('show-apps-button') ? 1 : 0;
        const pinnedCount = this._favorites.getFavorites().length;
        const targetIdx = Math.max(
            startOffset,
            Math.min(startOffset + pinnedCount - 1, Math.floor((centerX - m.padX) / m.slot))
        );
        const curIdx = this._order.indexOf(drag.key);
        if (curIdx < 0 || curIdx === targetIdx)
            return;

        this._order.splice(curIdx, 1);
        this._order.splice(targetIdx, 0, drag.key);

        const motion = this._getMotion();
        const now = nowSec();
        this._order.forEach((key, idx) => {
            if (key === drag.key)
                return;
            const s = this._slots.get(key);
            if (s && s.pinned)
                s.x.go(m.padX + idx * m.slot, motion.follow(), { now });
        });
        this._kickAnim();
    }

    _commitDragOrder(drag) {
        const startOffset = this._settings.get_boolean('show-apps-button') ? 1 : 0;
        const favSet = new Set(drag.favIds);
        const newFavs = this._order.slice(startOffset).filter(k => favSet.has(k));
        if (newFavs.length === drag.favIds.length) {
            const changed = newFavs.some((k, i) => k !== drag.favIds[i]);
            if (changed) {
                const map = this._favorites.getFavoriteMap();
                newFavs.forEach((id, pos) => {
                    if (map[id])
                        this._favorites.moveFavoriteToPos(id, pos);
                });
            }
        }
        this._syncApps(false);
    }

    _endDrag() {
        if (!this._dragging)
            return;
        const drag = this._dragging;
        this._dragging = null;
        if (drag.captureId)
            global.stage.disconnect(drag.captureId);
    }

    _activateApp(slot) {
        const app = slot.app;
        const windows = this._getAppWindows(app);
        if (windows.length === 0) {
            this._previews.hide(true);
            this._launchApp(app);
            return;
        }

        // Stable order by window id so cycling & previews never jump around
        const ordered = [...windows].sort((a, b) => a.get_id() - b.get_id());
        const focusWin = global.display.focus_window;
        const frontIdx = ordered.findIndex(w => w === focusWin);
        const isAway = frontIdx >= 0 && ordered[frontIdx].minimized;

        if (ordered.length === 1) {
            this._previews.hide(true);
            if (frontIdx >= 0 && !isAway) {
                this._dipSlot(slot);
                ordered[0].minimize();
            } else {
                this._hopSlot(slot, STEP);
                Main.activateWindow(ordered[0]);
            }
            return;
        }

        // Multiple windows open for this app:
        // First click opens the live preview picker immediately so the user can choose any window.
        // Clicking again while it is open cycles cleanly to the next window.
        if (this._settings.get_boolean('show-previews') && !this._previews.isOpenFor(slot.key)) {
            const [sx] = slot.holder.get_transformed_position();
            this._previews.openImmediate(
                app,
                ordered,
                sx + slot.holder.width / 2,
                this._carrier.y,
                this._carrier.y + this._carrier.height,
                this.monitor
            );
            return;
        }

        this._previews.hide(true);
        const nextIdx = frontIdx >= 0 ? (frontIdx + 1) % ordered.length : 0;
        this._hopSlot(slot, STEP);
        Main.activateWindow(ordered[nextIdx]);
    }

    _launchApp(app) {
        const id = app.get_id();
        const had = this._getAppWindows(app).length;
        this._startHopping(id, had);
        app.open_new_window(-1);
    }

    _startHopping(appId, had) {
        this._stopHopping(appId);
        const maxHops = had > 0 ? 2 : 6;
        const state = { had, left: maxHops, timerId: 0 };
        this._starting.set(appId, state);

        const tick = () => {
            const cur = this._starting.get(appId);
            if (!cur || this._destroyed)
                return;
            const slot = this._slots.get(appId);
            const count = slot?.app ? this._getAppWindows(slot.app).length : 0;
            if (cur.left <= 0 || count > cur.had) {
                this._stopHopping(appId);
                return;
            }
            cur.left--;
            if (slot)
                this._hopSlot(slot, LEAP);

            const hopMs = this._getMotion().hopMs();
            if (hopMs > 0 && cur.left > 0) {
                cur.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, hopMs + 30, () => {
                    cur.timerId = 0;
                    tick();
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                this._stopHopping(appId);
            }
        };
        tick();
    }

    _stopHopping(appId) {
        const state = this._starting.get(appId);
        if (!state)
            return;
        if (state.timerId)
            GLib.Source.remove(state.timerId);
        this._starting.delete(appId);
    }

    _hopSlot(slot, heightPx) {
        if (!this._settings.get_boolean('hover-bounce'))
            return;
        const motion = this._getMotion();
        const baseMs = motion.hopMs();
        if (baseMs <= 0) {
            slot.pressScale.go(1.0, motion.bounce(), { now: nowSec() });
            this._kickAnim();
            return;
        }
        const durationSec = (baseMs / 1000) * Math.min(1.0, Math.sqrt(heightPx / LEAP));
        slot.hop = {
            start: nowSec(),
            durationSec,
            upPx: heightPx * Math.min(1.25, this._metrics().scale),
        };
        this._kickAnim();
    }

    _dipSlot(slot) {
        if (!this._settings.get_boolean('hover-bounce'))
            return;
        const motion = this._getMotion();
        const spring = motion.bounce();
        if (!spring)
            return;
        const down = 7.0 * Math.min(1.25, this._metrics().scale);
        slot.dipY.go(0, spring, {
            from: 0,
            velocity: down * spring.omega * 1.7,
            now: nowSec(),
        });
        this._kickAnim();
    }

    _updateDotAppearance(slot, animate) {
        if (this._destroyed || !slot || slot.dot.is_destroyed?.())
            return;
        const pal = this._getPalette();
        const scale = Math.min(1.3, this._metrics().scale);
        const count = slot.windows.length;
        const targetW = count === 0 ? 0 : Math.round((slot.isActive ? 16 : (count > 1 ? 9 : 4)) * scale);
        const targetOp = count === 0 ? 0 : 255;
        const color = slot.isAlert ? pal.warn : (slot.isActive ? pal.accent : pal.faint);

        const nextStyle = `background-color: ${color.toRgbaCss()}; border-radius: 999px;`;
        if (slot._dotStyle !== nextStyle) {
            slot._dotStyle = nextStyle;
            slot.dot.set_style(nextStyle);
        }

        const now = nowSec();
        const motion = this._getMotion();
        if (animate) {
            slot.dotW.go(targetW, motion.follow(), { now });
            slot.dotOp.go(targetOp, count > 0 ? motion.feedback() : motion.retreat(), { now });
        } else {
            slot.dotW.set(targetW);
            slot.dotOp.set(targetOp);
            slot.dot.width = targetW;
            slot.dot.x = Math.round((slot.slotSize - targetW) / 2);
            slot.dot.opacity = targetOp;
        }
    }

    _openAppMenu(slot, stageX) {
        const app = slot.app;
        const windows = slot.windows;
        const items = [{ header: app.get_name() }];
        items.push({ label: 'New Window', action: () => this._launchApp(app) });
        items.push({
            label: slot.pinned ? 'Unpin from Bar' : 'Pin to Bar',
            action: () => {
                const id = app.get_id();
                if (this._favorites.isFavorite(id))
                    this._favorites.removeFavorite(id);
                else
                    this._favorites.addFavorite(id);
            },
        });
        if (windows.length > 0) {
            items.push({ separator: true });
            const ordered = [...windows].sort((a, b) => a.get_id() - b.get_id());
            const focusWin = global.display.focus_window;
            if (ordered.length > 1) {
                items.push({ header: 'Open Windows' });
                for (const win of ordered) {
                    const active = win === focusWin;
                    const rawTitle = win.get_title() || 'Window';
                    const title = rawTitle.length > 34 ? rawTitle.slice(0, 33) + '…' : rawTitle;
                    items.push({
                        label: `${active ? '✓  ' : '•  '}${title}`,
                        action: () => {
                            this._hopSlot(slot, STEP);
                            Main.activateWindow(win);
                        },
                    });
                }
                items.push({ separator: true });
            }
            const anyVisible = windows.some(w => !w.minimized);
            items.push({
                label: anyVisible ? 'Minimize' : 'Restore',
                action: () => {
                    if (anyVisible) {
                        this._dipSlot(slot);
                        windows.forEach(w => { if (!w.minimized) w.minimize(); });
                    } else {
                        this._hopSlot(slot, STEP);
                        Main.activateWindow(ordered[0]);
                    }
                },
            });
            items.push({
                label: windows.length > 1 ? `Close All (${windows.length})` : 'Close Window',
                danger: true,
                action: () => {
                    const t = global.get_current_time();
                    windows.forEach(w => w.delete(t));
                },
            });
        }
        this._menu.open(items, stageX, this._carrier.y, this._carrier.y + this._carrier.height, this.monitor, this._edge(), this._getMotion());
    }

    _openBarMenu(stageX) {
        const autohide = this._settings.get_string('autohide');
        const position = this._edge();
        const style = this._settings.get_string('motion-style');
        const blurOn = this._settings.get_boolean('glass-blur');
        const hoverBounce = this._settings.get_boolean('hover-bounce');
        const swipeWs = this._settings.get_boolean('scroll-switch-workspace');
        const activePipeline = this._settings.get_string('bms-pipeline') || 'auto';
        const mark = cond => (cond ? '✓  ' : '    ');

        const items = [
            { header: 'Smooth Bar' },
            { label: `${mark(autohide === 'never')}Always Visible`, action: () => this._settings.set_string('autohide', 'never') },
            { label: `${mark(autohide === 'intellihide')}Smart Hide`, action: () => this._settings.set_string('autohide', 'intellihide') },
            { label: `${mark(autohide === 'always')}Auto-Hide`, action: () => this._settings.set_string('autohide', 'always') },
            { separator: true },
            { label: `${mark(position === 'bottom')}Position: Bottom`, action: () => this._settings.set_string('position', 'bottom') },
            { label: `${mark(position === 'top')}Position: Top`, action: () => this._settings.set_string('position', 'top') },
            { separator: true },
            { label: `${mark(style === 'springy')}Springy Motion`, action: () => this._settings.set_string('motion-style', 'springy') },
            { label: `${mark(style === 'calm')}Calm Motion`, action: () => this._settings.set_string('motion-style', 'calm') },
            { label: `${mark(hoverBounce)}Hover Bounce Effect`, action: () => this._settings.set_boolean('hover-bounce', !hoverBounce) },
            { label: `${mark(swipeWs)}Swipe to Switch Desktop`, action: () => this._settings.set_boolean('scroll-switch-workspace', !swipeWs) },
            { label: `${mark(blurOn)}Live Background Blur`, action: () => this._settings.set_boolean('glass-blur', !blurOn) },
        ];

        // Show quick theme switcher with the most popular Blur My Shell themes (full list in Settings!)
        const bms = global.blur_my_shell;
        if (bms?._pipelines_manager?.pipelines) {
            const avail = bms._pipelines_manager.pipelines;
            const preferred = [
                ['auto', 'Follow BMS Dock'],
                ['pipeline_dock', 'Dock'],
                ['pipeline_dock_light', 'Dock (Light)'],
                ['pipeline_liquid_glass', 'Liquid Glass'],
                ['pipeline_vapor_glass', 'Vapor Glass'],
                ['pipeline_backdrop', 'Backdrop'],
            ].filter(([id]) => id === 'auto' || Object.hasOwn(avail, id));
            if (preferred.length > 0) {
                items.push({ separator: true });
                items.push({ header: 'Blur My Shell Theme' });
                for (const [id, name] of preferred) {
                    items.push({
                        label: `${mark(activePipeline === id)}${name}`,
                        action: () => this._settings.set_string('bms-pipeline', id),
                    });
                }
            }
        }

        items.push({ separator: true });
        items.push({ label: 'Bar Settings…', action: () => this._onOpenPrefs?.() });
        this._menu.open(items, stageX, this._carrier.y, this._carrier.y + this._carrier.height, this.monitor, this._edge(), this._getMotion());
    }

    _hoverMotion() {
        const base = this._getMotion();
        if (!this._settings.get_boolean('hover-bounce')) {
            return new Motion({ style: 'calm', speed: base.speed, reduced: base.reduced });
        }
        return base;
    }

    _onBarScroll(event) {
        if (!this._settings.get_boolean('scroll-switch-workspace'))
            return Clutter.EVENT_PROPAGATE;

        const nowMs = GLib.get_monotonic_time() / 1000;
        const dir = event.get_scroll_direction();
        let step = 0;

        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
            step = dir === Clutter.ScrollDirection.UP ? 1 : -1;
        } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
            step = dir === Clutter.ScrollDirection.DOWN ? -1 : 1;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const natural = this._touchpadSettings
                ? this._touchpadSettings.get_boolean('natural-scroll')
                : true;
            // Two-finger swipe UP: dy > 0 when natural-scroll is true, dy < 0 when false
            const dominant = Math.abs(dy) >= Math.abs(dx) ? (natural ? dy : -dy) : (natural ? dx : -dx);
            this._scrollAccum += dominant;

            if (this._scrollResetId)
                GLib.Source.remove(this._scrollResetId);
            this._scrollResetId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => {
                this._scrollResetId = 0;
                this._scrollAccum = 0;
                return GLib.SOURCE_REMOVE;
            });

            if (Math.abs(this._scrollAccum) >= 0.75) {
                step = this._scrollAccum > 0 ? 1 : -1;
                this._scrollAccum = 0;
            } else {
                return Clutter.EVENT_STOP;
            }
        } else {
            return Clutter.EVENT_PROPAGATE;
        }

        if (nowMs < this._scrollCooldownUntil)
            return Clutter.EVENT_STOP;

        const wsMgr = global.workspace_manager;
        const cur = wsMgr.get_active_workspace_index();
        const total = wsMgr.n_workspaces;
        const target = Math.max(0, Math.min(total - 1, cur + step));
        if (target !== cur) {
            this._scrollCooldownUntil = nowMs + 260;
            this._previews.hide(true);
            wsMgr.get_workspace_by_index(target)?.activate(global.get_current_time());
        }
        return Clutter.EVENT_STOP;
    }

    _resetLens() {
        this._pointerInside = false;
        this._lensActive = false;
        this._lensK.go(0, this._hoverMotion().feedback(), { now: nowSec() });
        this._kickAnim();
    }

    _updateLensTarget(stageX, active) {
        const motion = this._hoverMotion();
        const allowLens = this._settings.get_boolean('magnify') &&
            this._settings.get_boolean('hover-bounce') &&
            !motion.reduced;
        if (!allowLens) {
            if (this._lensActive)
                this._resetLens();
            return;
        }

        const localX = stageX - this._carrier.x;
        this._lensXTarget = localX;

        if (!active || !this._pointerInside || this._lensK.value(nowSec()) < 0.05)
            this._lensX.set(localX);

        // Only restart _lensK spring when active state actually flips (zero allocation on rapid mouse moves!)
        if (this._lensActive !== Boolean(active)) {
            this._lensActive = Boolean(active);
            this._lensK.go(active ? 1.0 : 0.0, motion.feedback(), { now: nowSec() });
        }
        this._kickAnim();
    }

    _pointerIsOverBar() {
        if (!this._carrier.visible || this._hidden)
            return false;
        const [px, py] = global.get_pointer();
        const m = this._metrics();
        const pad = 10;
        return px >= this._carrier.x - pad &&
            px <= this._carrier.x + this._carrier.width + pad &&
            py >= this._carrier.y - pad &&
            py <= this._carrier.y + m.h + pad;
    }

    _updateFullscreen() {
        this._fullscreen = Boolean(this.monitor.inFullscreen);
        this._updateAutoHide();
    }

    _queueAutoHideCheck() {
        if (this._autoHideCheckId || this._destroyed)
            return;
        this._autoHideCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 200, () => {
            this._autoHideCheckId = 0;
            if (!this._destroyed)
                this._updateAutoHide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _windowReachesBar() {
        const m = this._metrics();
        const edge = this._edge();
        const stripH = m.h + m.margin * 2;
        const barTop = edge === 'bottom'
            ? this.monitor.y + this.monitor.height - stripH
            : this.monitor.y;
        const barBottom = barTop + stripH;
        const ws = global.workspace_manager.get_active_workspace();

        for (const actor of global.get_window_actors()) {
            const win = actor.get_meta_window?.();
            if (!win || win.minimized || win.skip_taskbar)
                continue;
            const type = win.get_window_type();
            if (type !== Meta.WindowType.NORMAL && type !== Meta.WindowType.DIALOG)
                continue;
            if (!win.located_on_workspace(ws) && !win.is_on_all_workspaces())
                continue;
            if (win.get_monitor() !== this.monitor.index)
                continue;
            const r = win.get_frame_rect();
            if (r.y < barBottom && r.y + r.height > barTop &&
                r.x < this.monitor.x + this.monitor.width && r.x + r.width > this.monitor.x)
                return true;
        }
        return false;
    }

    _updateAutoHide() {
        if (this._destroyed)
            return;
        // Reconcile pointerInside against real pointer coords so it can never get stuck
        if (this._pointerInside && !this._pointerIsOverBar())
            this._pointerInside = false;

        const mode = this._settings.get_string('autohide');
        const overviewOpen = Main.overview.visible;
        const unwanted = this._fullscreen || (!overviewOpen && (
            mode === 'always' || (mode === 'intellihide' && this._windowReachesBar())
        ));

        this._edgeTrigger.visible = unwanted && !this._fullscreen;

        // Keep carrier hidden only in fullscreen (for direct scanout); otherwise keep mapped
        // so Blur My Shell's backdrop never flashes blank/black on reappear!
        if (this._fullscreen) {
            this._carrier.visible = false;
            return;
        }

        if (!unwanted || this._revealed || this._pointerInside || this._menu.isOpen ||
            this._previews.isHovered() || this._previews.isOpen() || this._dragging)
            this._setHidden(false);
        else
            this._setHidden(true);
    }

    _onEdgeEnter() {
        if (this._fullscreen || this._destroyed)
            return;
        this._revealed = true;
        this._setHidden(false);
        this._startPointerWatch();
    }

    _startPointerWatch() {
        if (this._pointerWatchId)
            return;
        this._pointerWatchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            if (this._destroyed || !this._revealed) {
                this._pointerWatchId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._pointerIsOverBar() || this._menu.isOpen || this._previews.isHovered() ||
                this._previews.isOpen() || this._dragging)
                return GLib.SOURCE_CONTINUE;

            const [, py] = global.get_pointer();
            const m = this._metrics();
            const edge = this._edge();
            const distFromEdge = edge === 'bottom'
                ? (this.monitor.y + this.monitor.height) - py
                : py - this.monitor.y;

            if (distFromEdge > m.h + m.margin + 72) {
                this._revealed = false;
                this._pointerInside = false;
                this._pointerWatchId = 0;
                this._updateAutoHide();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _scheduleAutoHide() {
        this._cancelHideTimer();
        this._hideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => {
            this._hideTimerId = 0;
            if (!this._destroyed && !this._pointerIsOverBar() && !this._menu.isOpen &&
                !this._previews.isHovered() && !this._previews.isOpen() && !this._dragging)
                this._updateAutoHide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHideTimer() {
        if (this._hideTimerId) {
            GLib.Source.remove(this._hideTimerId);
            this._hideTimerId = 0;
        }
    }

    _setHidden(hide) {
        if (this._hidden === hide || this._carrier.is_destroyed?.())
            return;
        this._hidden = hide;

        const m = this._metrics();
        const edge = this._edge();
        const motion = this._getMotion();
        // Slide completely off-screen cleanly with pure GPU translation_y:
        // NO scale (avoids re-running Blur My Shell shaders every frame!)
        // NO opacity fade (avoids Mutter offscreen FBO allocation lag on HD 4000!)
        // NO per-slot JS updates during hide/reveal!
        const awayY = edge === 'bottom' ? (m.h + m.margin + 28) : -(m.h + m.margin + 28);

        this._carrier.remove_all_transitions();
        this._carrier.scale_x = 1.0;
        this._carrier.scale_y = 1.0;
        this._carrier.opacity = 255;

        if (hide) {
            this._resetLens();
            this._previews.hide(true);
            this._menu.close(true);
            this._glass.reactive = false;
            const duration = motion.reduced ? 1 : Math.max(120, Math.round(190 / motion.k()));
            this._carrier.ease({
                translation_y: awayY,
                duration,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                onComplete: () => {
                    // Pause live blur shader while bar is completely off-screen (0 GPU/CPU work while hidden!)
                    if (!this._destroyed && this._hidden && !this._glass.is_destroyed?.())
                        this._glass.setBlurPaused(true);
                },
            });
        } else {
            this._glass.setBlurPaused(false);
            this._glass.reactive = true;
            this._carrier.visible = true;
            const duration = motion.reduced ? 1 : Math.max(140, Math.round(220 / motion.k()));
            this._carrier.ease({
                translation_y: 0,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => {
                    if (!this._destroyed && !this._hidden)
                        this._onLayoutSettled?.();
                },
            });
        }
    }

    _kickAnim() {
        if (this._animTaskId || this._destroyed)
            return;
        this._animTaskId = this._loop.add(now => {
            if (this._destroyed)
                return false;
            return this._stepAnimations(now);
        });
    }

    _stepAnimations(now) {
        if (this._destroyed || this._carrier.is_destroyed?.())
            return false;

        let moving = false;
        const m = this._metrics();
        const edge = this._edge();
        const dir = edge === 'bottom' ? 1 : -1;

        this._positionCarrier();
        if (!this._barWidth.settled(now)) {
            moving = true;
        }

        // Divider animation
        if (!this._divider.is_destroyed?.()) {
            const dx = Math.round(this._dividerX.value(now));
            const dop = Math.max(0, Math.min(255, Math.round(this._dividerOp.value(now))));
            if (this._divider.x !== dx)
                this._divider.x = dx;
            if (this._divider.opacity !== dop)
                this._divider.opacity = dop;
            if (!this._dividerX.settled(now) || !this._dividerOp.settled(now))
                moving = true;
            else if (!this._dividerVisible && dop === 0)
                this._divider.visible = false;
        }

        // Zero-allocation ultra-fast exponential smoothing for cursor lens tracking
        const allowLens = this._settings.get_boolean('magnify') &&
            this._settings.get_boolean('hover-bounce');
        let lensX = this._lensXTarget;
        if (allowLens) {
            const curLensX = this._lensX.target;
            const dxLens = this._lensXTarget - curLensX;
            if (Math.abs(dxLens) > 0.35) {
                lensX = curLensX + dxLens * 0.42;
                this._lensX.set(lensX);
                moving = true;
            } else {
                this._lensX.set(lensX);
            }
        }

        const lensK = allowLens ? this._lensK.value(now) : 0.0;
        const reach = m.slot * 2.25;
        const maxGrowth = Math.max(1.0, Math.min(1.6, this._settings.get_double('magnify-scale') || 1.35)) - 1.0;
        if (allowLens && !this._lensK.settled(now))
            moving = true;

        const markAngle = this._markAngle.value(now);
        if (!this._markAngle.settled(now))
            moving = true;

        for (const slot of this._slots.values()) {
            if (slot.holder.is_destroyed?.())
                continue;
            const x = slot.x.value(now);
            if (!slot.x.settled(now))
                moving = true;
            const rx = Math.round(x);
            if (slot.holder.x !== rx)
                slot.holder.x = rx;

            const cx = x + slot.slotSize / 2;
            const near = Math.max(0, 1.0 - Math.abs(cx - lensX) / reach);
            const lensScale = 1.0 + lensK * maxGrowth * near * near * (3.0 - 2.0 * near);
            if (Math.abs(slot.holder.scale_x - lensScale) > 0.001) {
                slot.holder.scale_x = lensScale;
                slot.holder.scale_y = lensScale;
            }

            const aS = slot.appearScale.value(now);
            const pS = slot.pressScale.value(now);
            const eS = slot.emergeScale.value(now);
            const eY = slot.emergeY.value(now);
            const dY = slot.dipY.value(now);

            if (!slot.appearScale.settled(now) || !slot.pressScale.settled(now) ||
                !slot.emergeScale.settled(now) || !slot.emergeY.settled(now) || !slot.dipY.settled(now))
                moving = true;

            let hopY = 0, hopSx = 1.0, hopSy = 1.0;
            if (slot.hop) {
                const t = (now - slot.hop.start) / Math.max(slot.hop.durationSec, 1e-4);
                if (t >= 1.0) {
                    slot.hop = null;
                } else {
                    const h = sampleHop(t, slot.hop.upPx);
                    hopY = h.y * dir;
                    hopSx = h.sx;
                    hopSy = h.sy;
                    moving = true;
                }
            }

            const totalS = aS * pS * eS;
            const sx = totalS * hopSx;
            const sy = totalS * hopSy;
            if (Math.abs(slot.pic.scale_x - sx) > 0.001)
                slot.pic.scale_x = sx;
            if (Math.abs(slot.pic.scale_y - sy) > 0.001)
                slot.pic.scale_y = sy;
            const ty = eY + dY * dir + hopY;
            if (Math.abs(slot.pic.translation_y - ty) > 0.05)
                slot.pic.translation_y = ty;

            if (slot.isStart && Math.abs(slot.pic.rotation_angle_z - markAngle) > 0.05)
                slot.pic.rotation_angle_z = markAngle;

            if (!slot.isStart && !slot.dot.is_destroyed?.()) {
                const dw = Math.round(slot.dotW.value(now));
                const dop = Math.max(0, Math.min(255, Math.round(slot.dotOp.value(now))));
                if (slot.dot.width !== dw) {
                    slot.dot.width = dw;
                    slot.dot.x = Math.round((slot.slotSize - dw) / 2);
                }
                if (slot.dot.opacity !== dop)
                    slot.dot.opacity = dop;
                if (!slot.dotW.settled(now) || !slot.dotOp.settled(now))
                    moving = true;
            }
        }

        if (!moving) {
            this._animTaskId = 0;
            this._onLayoutSettled?.();
        }
        return moving;
    }

    getIconStageRect(appId) {
        if (this._destroyed)
            return null;
        const slot = this._slots.get(appId);
        if (!slot || slot.holder.is_destroyed?.() || this._hidden || !this._carrier.visible)
            return null;
        const [x, y] = slot.holder.get_transformed_position();
        return {
            x,
            y,
            width: Math.max(1, slot.holder.width),
            height: Math.max(1, slot.holder.height),
        };
    }

    destroy() {
        this._destroyed = true;
        this._endDrag();
        this._cancelHideTimer();
        for (const key of ['_edgeTimerId', '_pointerWatchId', '_syncIdleId', '_autoHideCheckId', '_scrollResetId']) {
            if (this[key]) {
                GLib.Source.remove(this[key]);
                this[key] = 0;
            }
        }
        this._touchpadSettings = null;
        for (const id of [...this._starting.keys()])
            this._stopHopping(id);
        for (const [win, ids] of [...this._watchedWindows]) {
            for (const id of ids) {
                try { win.disconnect(id); } catch (_e) {}
            }
        }
        this._watchedWindows.clear();

        this._loop.remove(this._animTaskId);
        this._animTaskId = 0;

        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (_e) {}
        }
        this._signals = [];

        for (const id of this._settingsIds) {
            try { this._settings.disconnect(id); } catch (_e) {}
        }
        this._settingsIds = [];

        this._slots.clear();
        this._menu.destroy();
        this._previews.destroy();

        for (const actor of [this._carrier, this._edgeTrigger, this._touchGlow, this._strutActor]) {
            try { Main.layoutManager.removeChrome(actor); } catch (_e) {}
            try {
                if (actor && !actor.is_destroyed?.())
                    actor.destroy();
            } catch (_e) {}
        }
    }
}
