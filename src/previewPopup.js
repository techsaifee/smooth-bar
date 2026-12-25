// Live hover & click window preview cards (Clutter.Clone of Meta.WindowActor) and tooltip.
// Reliable multi-window picker: stable card order, active window highlight, tight 6px gap,
// generous 320ms hover grace, and smooth horizontal spring glide between app icons.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { GlassSurface } from './glass.js';
import { Animated, nowSec } from './motion.js';

const THUMB_W = 216;
const THUMB_H = 128;
const POPUP_PAD = 10;
const POPUP_GAP = 6; // tight gap so pointer glides straight onto cards without closing

export class PreviewPopup {
    constructor({ loop, getMotion, getPalette, getEdge, onActivateWindow, onCloseWindow }) {
        this._loop = loop;
        this._getMotion = getMotion;
        this._getPalette = getPalette;
        this._getEdge = getEdge;
        this._onActivateWindow = onActivateWindow;
        this._onCloseWindow = onCloseWindow;

        this._glass = new GlassSurface({
            cornerRadius: 18,
            styleClass: 'smooth-bar-preview-popup',
            reactive: true,
            blurEnabled: false,
        });
        this._glass.visible = false;
        this._glass.opacity = 0;

        this._row = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 8px;',
        });
        this._glass.setContent(this._row);

        this._tooltip = new St.Label({
            style_class: 'smooth-bar-tooltip',
            visible: false,
            opacity: 0,
            reactive: false,
        });

        this._hovered = false;
        this._isOpen = false;
        this._hideTimerId = 0;
        this._showTimerId = 0;
        this._currentAppId = null;
        this._animTaskId = 0;

        this._posX = new Animated(0);
        this._posY = new Animated(0);
        this._scale = new Animated(0.95);
        this._opacity = new Animated(0);
        this._destroyed = false;

        this._glass.connect('enter-event', () => {
            this._hovered = true;
            this._cancelHide();
            return Clutter.EVENT_PROPAGATE;
        });
        this._glass.connect('leave-event', () => {
            this._hovered = false;
            this.scheduleHide(260);
            return Clutter.EVENT_PROPAGATE;
        });

        Main.uiGroup.add_child(this._glass);
        Main.uiGroup.add_child(this._tooltip);
    }

    isHovered() {
        return this._hovered;
    }

    isOpen() {
        return this._isOpen;
    }

    isOpenFor(appId) {
        return this._isOpen && this._currentAppId === appId;
    }

    setPalette(palette) {
        if (!palette || this._destroyed)
            return;
        this._glass.setPalette(palette);
        this._tooltip.set_style(`
            background-color: ${palette.tintBottom.alpha(0.94).toRgbaCss()};
            color: ${palette.text.toRgbaCss()};
            border: 1px solid ${palette.rim.toRgbaCss()};
            box-shadow: 0 6px 18px rgba(0, 0, 0, ${palette.dark ? 0.44 : 0.16});
        `);
    }

    showTooltip(text, anchorStageX, anchorTopY, anchorBottomY, monitor) {
        if (this._destroyed || !text)
            return;
        this._tooltip.set_text(text);
        this.setPalette(this._getPalette());
        this._tooltip.show();
        const [, natW] = this._tooltip.get_preferred_width(-1);
        const [, natH] = this._tooltip.get_preferred_height(natW);
        const edge = this._getEdge();
        let x = Math.round(anchorStageX - natW / 2);
        x = Math.max(monitor.x + 8, Math.min(monitor.x + monitor.width - natW - 8, x));
        const y = edge === 'bottom'
            ? Math.round(anchorTopY - natH - 10)
            : Math.round(anchorBottomY + 10);

        this._tooltip.set_position(x, y);
        this._tooltip.remove_all_transitions();
        this._tooltip.ease({
            opacity: 255,
            duration: Math.max(60, this._getMotion().popoverMs()),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    hideTooltip() {
        if (this._destroyed || this._tooltip.is_destroyed?.())
            return;
        this._tooltip.remove_all_transitions();
        this._tooltip.opacity = 0;
        this._tooltip.visible = false;
    }

    openImmediate(app, windows, anchorStageX, anchorTopY, anchorBottomY, monitor) {
        this._cancelShow();
        this._cancelHide();
        if (!windows || windows.length === 0)
            return;
        this._openPreviews(
            app.get_id(),
            windows,
            anchorStageX,
            anchorTopY,
            anchorBottomY,
            monitor,
            this._isOpen
        );
    }

    scheduleShow(app, windows, anchorStageX, anchorTopY, anchorBottomY, monitor, showPreviews) {
        this._cancelShow();
        this._cancelHide();

        const appId = app.get_id();
        if (!showPreviews || windows.length === 0) {
            this.hide(false);
            this._showTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                this._showTimerId = 0;
                if (!this._destroyed)
                    this.showTooltip(app.get_name(), anchorStageX, anchorTopY, anchorBottomY, monitor);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        // Debounce rapid sweeps across running icons (zero lag when whipping cursor fast!)
        if (this._isOpen) {
            if (this._currentAppId === appId)
                return;
            this._showTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 85, () => {
                this._showTimerId = 0;
                if (!this._destroyed)
                    this._openPreviews(appId, windows, anchorStageX, anchorTopY, anchorBottomY, monitor, true);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        this._showTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
            this._showTimerId = 0;
            if (!this._destroyed)
                this._openPreviews(appId, windows, anchorStageX, anchorTopY, anchorBottomY, monitor, false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _openPreviews(appId, windows, anchorStageX, anchorTopY, anchorBottomY, monitor, glide) {
        this.hideTooltip();
        const pal = this._getPalette();
        this._currentAppId = appId;
        this._row.remove_all_children();
        // Reset explicit size so Clutter NEVER caches a wider width from a previous 2+ card popup!
        this._row.set_size(-1, -1);

        // Keep windows in stable order by id so cards never swap unexpectedly
        const ordered = [...windows].sort((a, b) => a.get_id() - b.get_id());
        const shown = ordered.slice(0, 6);
        const focusWin = global.display.focus_window;
        const activeWsIdx = global.workspace_manager.get_active_workspace_index();

        for (const win of shown) {
            const isFocused = win === focusWin;
            const ws = win.get_workspace?.();
            const wsIdx = ws ? ws.index() : activeWsIdx;
            const badge = win.minimized
                ? 'Minimized'
                : (wsIdx !== activeWsIdx ? `Desktop ${wsIdx + 1}` : (isFocused ? 'Active' : ''));
            const card = this._buildCard(win, pal, isFocused, badge);
            this._row.add_child(card);
        }

        // Compute exact width directly from card count (zero stale cached width ever!)
        const cardOuterW = THUMB_W + 20; // THUMB_W + padding (8*2) + border (~4)
        const spacing = 8;
        const exactRowW = shown.length * cardOuterW + Math.max(0, shown.length - 1) * spacing;
        const [, natH] = this._row.get_preferred_height(exactRowW);
        const rowH = Math.max(THUMB_H + 40, Math.round(natH));
        const w = Math.round(exactRowW + POPUP_PAD * 2);
        const h = Math.round(rowH + POPUP_PAD * 2);

        this._row.set_position(POPUP_PAD, POPUP_PAD);
        this._row.set_size(exactRowW, rowH);
        this._glass.setPalette(pal);
        this._glass.setSize(w, h);

        const edge = this._getEdge();
        let targetX = Math.round(anchorStageX - w / 2);
        targetX = Math.max(monitor.x + 10, Math.min(monitor.x + monitor.width - w - 10, targetX));
        const targetY = edge === 'bottom'
            ? Math.round(anchorTopY - h - POPUP_GAP)
            : Math.round(anchorBottomY + POPUP_GAP);

        this._glass.set_pivot_point(0.5, edge === 'bottom' ? 1.0 : 0.0);

        const motion = this._getMotion();
        const now = nowSec();
        const slideOffset = edge === 'bottom' ? 8 : -8;

        if (glide && this._isOpen) {
            this._posX.go(targetX, motion.follow(), { now });
            this._posY.go(targetY, motion.follow(), { now });
            this._scale.go(1.0, motion.feedback(), { now });
            this._opacity.go(255, motion.feedback(), { now });
            this._row.opacity = 130;
            this._row.remove_all_transitions();
            this._row.ease({
                opacity: 255,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._posX.set(targetX);
            this._posY.go(targetY, motion.retreat(), { from: targetY + slideOffset, now });
            this._scale.go(1.0, motion.retreat(), { from: 0.95, now });
            this._opacity.go(255, motion.feedback(), { from: 0, now });
            this._row.opacity = 255;
            this._glass.set_position(targetX, targetY + slideOffset);
            this._glass.scale_x = 0.95;
            this._glass.scale_y = 0.95;
            this._glass.opacity = 0;
            this._glass.show();
            Main.uiGroup.set_child_above_sibling(this._glass, null);
        }

        this._isOpen = true;
        this._runAnim();
    }

    _buildCard(win, pal, isFocused, badge) {
        const baseBorder = isFocused
            ? pal.accent.alpha(0.85).toRgbaCss()
            : pal.line.toRgbaCss();
        const baseBg = isFocused ? pal.raised.toRgbaCss() : pal.card.toRgbaCss();

        const card = new St.Button({
            style_class: 'smooth-bar-preview-card',
            reactive: true,
            can_focus: false,
            style: `background-color: ${baseBg}; border: 1.5px solid ${baseBorder};`,
        });

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'spacing: 6px;',
            width: THUMB_W,
        });
        card.set_child(box);

        const header = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 6px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({
            text: win.get_title() || 'Window',
            style_class: 'smooth-bar-preview-title',
            style: `color: ${pal.text.toRgbaCss()};`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(title);

        if (badge) {
            const badgeLabel = new St.Label({
                text: badge,
                style: `
                    font-size: 10px;
                    font-weight: 600;
                    padding: 1px 6px;
                    border-radius: 99px;
                    color: ${isFocused ? '#ffffff' : pal.dim.toRgbaCss()};
                    background-color: ${isFocused ? pal.accent.alpha(0.75).toRgbaCss() : pal.track.toRgbaCss()};
                `,
                y_align: Clutter.ActorAlign.CENTER,
            });
            header.add_child(badgeLabel);
        }

        let closingWindow = false;
        const closeBtn = new St.Button({
            style_class: 'smooth-bar-preview-close',
            label: '×',
            reactive: true,
            can_focus: false,
            style: `color: ${pal.dim.toRgbaCss()}; background-color: transparent;`,
        });
        closeBtn.connect('enter-event', () => {
            closeBtn.set_style(`color: #ffffff; background-color: ${pal.bad.toRgbaCss()};`);
            return Clutter.EVENT_PROPAGATE;
        });
        closeBtn.connect('leave-event', () => {
            closeBtn.set_style(`color: ${pal.dim.toRgbaCss()}; background-color: transparent;`);
            return Clutter.EVENT_PROPAGATE;
        });
        closeBtn.connect('clicked', () => {
            closingWindow = true;
            this._onCloseWindow(win);
            this.hide(true);
        });
        header.add_child(closeBtn);
        box.add_child(header);

        const thumbWrap = new Clutter.Actor({
            width: THUMB_W,
            height: THUMB_H,
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
        });
        thumbWrap.add_child(new St.Widget({
            style_class: 'smooth-bar-preview-thumb-wrap',
            x_expand: true,
            y_expand: true,
            style: `background-color: rgba(0, 0, 0, ${pal.dark ? 0.28 : 0.07});`,
        }));

        try {
            const actor = win.get_compositor_private();
            if (actor && !actor.is_destroyed?.() && actor.width > 0 && actor.height > 0) {
                const scale = Math.min(THUMB_W / actor.width, THUMB_H / actor.height);
                thumbWrap.add_child(new Clutter.Clone({
                    source: actor,
                    width: Math.max(1, Math.round(actor.width * scale)),
                    height: Math.max(1, Math.round(actor.height * scale)),
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
        } catch (_e) {}
        box.add_child(thumbWrap);

        card.connect('enter-event', () => {
            card.set_style(`
                background-color: ${pal.raised.toRgbaCss()};
                border: 1.5px solid ${pal.accent.alpha(0.9).toRgbaCss()};
            `);
            return Clutter.EVENT_PROPAGATE;
        });
        card.connect('leave-event', () => {
            card.set_style(`background-color: ${baseBg}; border: 1.5px solid ${baseBorder};`);
            return Clutter.EVENT_PROPAGATE;
        });
        // Primary click reliably activates the exact chosen window!
        card.connect('clicked', () => {
            if (closingWindow)
                return;
            this._onActivateWindow(win);
            this.hide(true);
        });
        // Middle click closes that specific window directly
        card.connect('button-press-event', (_btn, event) => {
            if (event.get_button() === Clutter.BUTTON_MIDDLE) {
                closingWindow = true;
                this._onCloseWindow(win);
                this.hide(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        return card;
    }

    scheduleHide(delayMs = 320) {
        this._cancelShow();
        this.hideTooltip();
        if (this._hideTimerId || !this._isOpen)
            return;
        this._hideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._hideTimerId = 0;
            if (!this._hovered && !this._destroyed)
                this.hide(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    hide(immediate = false) {
        this._cancelShow();
        this._cancelHide();
        this.hideTooltip();
        if (!this._isOpen && !this._glass.visible)
            return;
        this._isOpen = false;

        if (immediate) {
            this._loop.remove(this._animTaskId);
            this._animTaskId = 0;
            this._glass.visible = false;
            this._glass.opacity = 0;
            this._row.remove_all_children();
            this._currentAppId = null;
            return;
        }

        const motion = this._getMotion();
        const now = nowSec();
        const edge = this._getEdge();
        const slideOffset = edge === 'bottom' ? 6 : -6;
        this._posY.go(this._posY.target + slideOffset, motion.retreat(), { now });
        this._scale.go(0.95, motion.retreat(), { now });
        this._opacity.go(0, motion.retreat(), { now });
        this._runAnim(() => {
            if (!this._isOpen && !this._glass.is_destroyed?.()) {
                this._glass.visible = false;
                this._row.remove_all_children();
                this._currentAppId = null;
            }
        });
    }

    _runAnim(onSettled = null) {
        this._loop.remove(this._animTaskId);
        this._animTaskId = this._loop.add(now => {
            if (this._destroyed || this._glass.is_destroyed?.())
                return false;
            const x = Math.round(this._posX.value(now));
            const y = Math.round(this._posY.value(now));
            const s = this._scale.value(now);
            const o = Math.max(0, Math.min(255, Math.round(this._opacity.value(now))));

            if (this._glass.x !== x || this._glass.y !== y)
                this._glass.set_position(x, y);
            this._glass.scale_x = s;
            this._glass.scale_y = s;
            this._glass.opacity = o;

            const done = this._posX.settled(now) && this._posY.settled(now) &&
                this._scale.settled(now) && this._opacity.settled(now);
            if (done) {
                this._animTaskId = 0;
                onSettled?.();
            }
            return !done;
        });
    }

    _cancelShow() {
        if (this._showTimerId) {
            GLib.Source.remove(this._showTimerId);
            this._showTimerId = 0;
        }
    }

    _cancelHide() {
        if (this._hideTimerId) {
            GLib.Source.remove(this._hideTimerId);
            this._hideTimerId = 0;
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancelShow();
        this._cancelHide();
        this._loop.remove(this._animTaskId);
        this._animTaskId = 0;
        if (!this._glass.is_destroyed?.())
            this._glass.destroy();
        if (!this._tooltip.is_destroyed?.())
            this._tooltip.destroy();
    }
}
