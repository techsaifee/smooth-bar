// Smooth Bar — floating glass taskbar inspired by fursonek/smooth
// Manages monitors, VSync-synced FrameLoop, wallpaper palette extraction,
// Dash-to-Dock-style Overview dash hiding, and native window open/minimize animations.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { SmoothBar } from './src/bar.js';
import { FrameLoop, Motion } from './src/motion.js';
import { buildPalette, DEFAULT_ACCENT, extractWallpaperAccent } from './src/palette.js';
import { WindowEffects } from './src/windowEffects.js';

export default class SmoothBarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._bgSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.background' });
        this._ifaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });

        // Real VSync-synced Clutter.Timeline loop (zero fighting with Mutter, 0% CPU at rest)
        this._loop = new FrameLoop(() => new Clutter.Timeline({
            actor: global.stage,
            duration: 10000,
            repeat_count: -1,
        }));

        this._bars = [];
        this._accent = DEFAULT_ACCENT;
        this._palette = null;
        this._dashGuards = [];
        this._origDashState = null;
        this._origDashGetPreferredHeight = null;
        this._bmsDockSettings = this._loadBmsDockSettings();
        this._bmsSignals = [];

        this._refreshAccent();
        this._rebuildPalette();

        this._windowEffects = new WindowEffects({
            getMotion: () => this._getMotion(),
            getEnabled: () => this._settings.get_boolean('window-animations'),
            getIconStageRect: (appId, monitorIdx) => this._getIconStageRect(appId, monitorIdx),
        });

        this._rebuildBars();
        this._syncOverviewDash();

        this._signals = [
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => this._rebuildBars())],
            [this._bgSettings, this._bgSettings.connect('changed::picture-uri', () => this._onThemeSourceChanged())],
            [this._bgSettings, this._bgSettings.connect('changed::picture-uri-dark', () => this._onThemeSourceChanged())],
            [this._ifaceSettings, this._ifaceSettings.connect('changed::color-scheme', () => this._onThemeSourceChanged())],
            [this._settings, this._settings.connect('changed::theme-mode', () => this._onThemeSourceChanged())],
            [this._settings, this._settings.connect('changed::glass-strength', () => this._onThemeSourceChanged())],
            [this._settings, this._settings.connect('changed::glass-blur', () => this._onBlurChanged())],
            [this._settings, this._settings.connect('changed::bms-pipeline', () => this._onBmsPipelineChanged())],
            [this._settings, this._settings.connect('changed::multi-monitor', () => this._rebuildBars())],
            [this._settings, this._settings.connect('changed::hide-overview-dash', () => this._syncOverviewDash())],
            [this._settings, this._settings.connect('changed::position', () => this._refreshOverviewLayout())],
            [this._settings, this._settings.connect('changed::bar-offset', () => this._refreshOverviewLayout())],
            [this._settings, this._settings.connect('changed::icon-size', () => this._refreshOverviewLayout())],
            [this._settings, this._settings.connect('changed::bar-scale', () => this._refreshOverviewLayout())],
        ];

        if (this._bmsDockSettings) {
            for (const key of ['pipeline', 'pipeline-auto-mode', 'pipeline-dark', 'pipeline-light']) {
                const id = this._bmsDockSettings.connect(`changed::${key}`, () => this._onBmsPipelineChanged());
                this._bmsSignals.push([this._bmsDockSettings, id]);
            }
        }
    }

    _getMotion() {
        const reduced = !this._ifaceSettings.get_boolean('enable-animations');
        return new Motion({
            style: this._settings.get_string('motion-style'),
            speed: this._settings.get_string('motion-speed'),
            reduced,
        });
    }

    _isDark() {
        const mode = this._settings.get_string('theme-mode');
        if (mode === 'dark')
            return true;
        if (mode === 'light')
            return false;
        return this._ifaceSettings.get_string('color-scheme') !== 'prefer-light';
    }

    _refreshAccent() {
        const dark = this._isDark();
        const key = dark ? 'picture-uri-dark' : 'picture-uri';
        const uri = this._bgSettings.get_string(key) || this._bgSettings.get_string('picture-uri');
        const extracted = extractWallpaperAccent(uri);
        this._accent = extracted || DEFAULT_ACCENT;
    }

    _rebuildPalette() {
        const strength = this._settings.get_double('glass-strength') || 0.72;
        this._palette = buildPalette(this._isDark(), this._accent, strength);
    }

    _loadBmsDockSettings() {
        try {
            const bms = Main.extensionManager.lookup('blur-my-shell@aunetx');
            if (!bms?.dir)
                return null;
            const schemaDir = bms.dir.get_child('schemas');
            const source = Gio.SettingsSchemaSource.new_from_directory(
                schemaDir.get_path(),
                Gio.SettingsSchemaSource.get_default(),
                false
            );
            const schema = source.lookup('org.gnome.shell.extensions.blur-my-shell.dash-to-dock', true);
            return schema ? new Gio.Settings({ settings_schema: schema }) : null;
        } catch (_e) {
            return null;
        }
    }

    _resolveBmsPipeline() {
        const chosen = this._settings.get_string('bms-pipeline') || 'auto';
        if (chosen !== 'auto')
            return chosen;
        if (this._bmsDockSettings) {
            try {
                if (this._bmsDockSettings.get_boolean('pipeline-auto-mode')) {
                    const key = this._isDark() ? 'pipeline-dark' : 'pipeline-light';
                    return this._bmsDockSettings.get_string(key) || 'pipeline_dock';
                }
                return this._bmsDockSettings.get_string('pipeline') || 'pipeline_dock';
            } catch (_e) {}
        }
        return this._isDark() ? 'pipeline_dock' : 'pipeline_dock_light';
    }

    _onBmsPipelineChanged() {
        const id = this._resolveBmsPipeline();
        for (const bar of this._bars)
            bar.setPipelineId(id);
    }

    _onThemeSourceChanged() {
        this._refreshAccent();
        this._rebuildPalette();
        const pipelineId = this._resolveBmsPipeline();
        for (const bar of this._bars) {
            bar.applyPalette();
            bar.setPipelineId(pipelineId);
        }
    }

    _onBlurChanged() {
        const enabled = this._settings.get_boolean('glass-blur');
        for (const bar of this._bars)
            bar.setBlurEnabled(enabled);
    }

    _getOverviewReserveHeight() {
        // Reserve exact Smooth Bar height + edge offset at the bottom so GNOME 51's Overview
        // window previews and App Grid sit cleanly above the bar.
        if (this._settings.get_string('position') === 'top')
            return 0;
        const icon = Math.max(24, Math.min(64, this._settings.get_int('icon-size') || 38));
        const space = Math.max(0.85, Math.min(1.35, this._settings.get_double('bar-scale') || 1.0));
        const offset = Math.max(0, Math.min(120, this._settings.get_int('bar-offset')));
        const h = icon + Math.round(9 * space) * 2;
        return h + offset + 12;
    }

    _refreshOverviewLayout() {
        if (Main.overview.dash && this._origDashGetPreferredHeight)
            Main.overview.dash.queue_relayout();
    }

    /**
     * Hide GNOME's built-in Overview dash completely while reporting Smooth Bar's exact height
     * to OverviewControls.ControlsManagerLayout so recent-app previews & App Grid align cleanly.
     */
    _syncOverviewDash() {
        const dash = Main.overview.dash;
        if (!dash)
            return;

        if (this._settings.get_boolean('hide-overview-dash')) {
            if (!this._origDashState) {
                this._origDashState = {
                    visible: dash.visible,
                    opacity: dash.opacity,
                    reactive: dash.reactive,
                    height: dash.height,
                };
            }
            if (!this._origDashGetPreferredHeight) {
                this._origDashGetPreferredHeight = dash.get_preferred_height.bind(dash);
                dash.get_preferred_height = () => {
                    const h = this._getOverviewReserveHeight();
                    return [h, h];
                };
            }
            dash.hide();
            dash.opacity = 0;
            dash.reactive = false;

            if (this._dashGuards.length === 0) {
                this._dashGuards = [
                    dash.connect('notify::visible', () => {
                        if (dash.visible)
                            dash.hide();
                    }),
                ];
            }
            dash.queue_relayout();
        } else {
            this._restoreOverviewDash();
        }
    }

    _restoreOverviewDash() {
        const dash = Main.overview.dash;
        if (dash) {
            for (const id of this._dashGuards) {
                try { dash.disconnect(id); } catch (_e) {}
            }
            this._dashGuards = [];
            if (this._origDashGetPreferredHeight) {
                dash.get_preferred_height = this._origDashGetPreferredHeight;
                this._origDashGetPreferredHeight = null;
            }
            if (this._origDashState) {
                dash.opacity = this._origDashState.opacity;
                dash.reactive = this._origDashState.reactive;
                dash.visible = this._origDashState.visible;
                this._origDashState = null;
            }
            dash.queue_relayout();
        }
    }

    _rebuildBars() {
        for (const bar of this._bars)
            bar.destroy();
        this._bars = [];

        const monitors = this._settings.get_boolean('multi-monitor')
            ? Main.layoutManager.monitors
            : (Main.layoutManager.primaryMonitor ? [Main.layoutManager.primaryMonitor] : []);

        for (const monitor of monitors) {
            const bar = new SmoothBar({
                monitor,
                settings: this._settings,
                loop: this._loop,
                getMotion: () => this._getMotion(),
                getPalette: () => this._palette,
                getPipelineId: () => this._resolveBmsPipeline(),
                onOpenPrefs: () => this.openPreferences(),
                onLayoutSettled: () => this._windowEffects?.syncAllWindows(),
            });
            this._bars.push(bar);
        }
        this._windowEffects?.syncAllWindows();
    }

    _getIconStageRect(appId, monitorIdx) {
        const bar = this._bars.find(b => b.monitor.index === monitorIdx) || this._bars[0];
        return bar ? bar.getIconStageRect(appId) : null;
    }

    disable() {
        for (const [obj, id] of this._signals || []) {
            try { obj.disconnect(id); } catch (_e) {}
        }
        this._signals = [];

        for (const [obj, id] of this._bmsSignals || []) {
            try { obj.disconnect(id); } catch (_e) {}
        }
        this._bmsSignals = [];
        this._bmsDockSettings = null;

        this._windowEffects?.destroy();
        this._windowEffects = null;

        for (const bar of this._bars || [])
            bar.destroy();
        this._bars = [];

        this._restoreOverviewDash();

        this._loop?.destroy();
        this._loop = null;

        this._settings = null;
        this._bgSettings = null;
        this._ifaceSettings = null;
        this._palette = null;
    }
}
