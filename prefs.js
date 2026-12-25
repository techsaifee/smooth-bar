// GTK4 / Adwaita preferences window for Smooth Bar.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function loadBmsPipelineOptions() {
    const options = [['auto', 'Follow Blur My Shell (Dock theme)']];
    try {
        const schemaDir = GLib.build_filenamev([
            GLib.get_home_dir(),
            '.local/share/gnome-shell/extensions/blur-my-shell@aunetx/schemas',
        ]);
        const source = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir,
            Gio.SettingsSchemaSource.get_default(),
            false
        );
        const schema = source.lookup('org.gnome.shell.extensions.blur-my-shell', true);
        if (!schema)
            return options;
        const bmsSettings = new Gio.Settings({ settings_schema: schema });
        const pipelines = bmsSettings.get_value('pipelines').recursiveUnpack();
        for (const [id, desc] of Object.entries(pipelines || {})) {
            const label = desc?.name || id;
            options.push([id, label]);
        }
    } catch (_e) {
        // Fallback known pipeline IDs if BMS schema isn't present
        options.push(
            ['pipeline_dock', 'Dock'],
            ['pipeline_dock_light', 'Dock (Light mode)'],
            ['pipeline_liquid_glass', 'Liquid Glass'],
            ['pipeline_vapor_glass', 'Vapor Glass'],
            ['pipeline_backdrop', 'Backdrop'],
            ['pipeline_default', 'Default']
        );
    }
    return options;
}

function addComboRow(group, settings, key, title, subtitle, options) {
    const model = new Gtk.StringList();
    for (const [, label] of options)
        model.append(label);

    const row = new Adw.ComboRow({ title, subtitle, model });
    const current = settings.get_string(key);
    const idx = Math.max(0, options.findIndex(([val]) => val === current));
    row.selected = idx;

    row.connect('notify::selected', () => {
        const chosen = options[row.selected];
        if (chosen)
            settings.set_string(key, chosen[0]);
    });
    group.add(row);
    return row;
}

function addSwitchRow(group, settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({ title, subtitle });
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return row;
}

function addScaleRow(group, settings, key, title, subtitle, min, max, step, isInt = false) {
    const row = new Adw.ActionRow({ title, subtitle });
    const initial = isInt ? settings.get_int(key) : settings.get_double(key);
    const adj = new Gtk.Adjustment({
        lower: min,
        upper: max,
        step_increment: step,
        page_increment: step * 2,
        value: initial,
    });
    const scale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL,
        adjustment: adj,
        hexpand: false,
        width_request: 180,
        valign: Gtk.Align.CENTER,
        draw_value: true,
        digits: isInt ? 0 : 2,
    });
    adj.connect('value-changed', () => {
        if (isInt)
            settings.set_int(key, Math.round(adj.get_value()));
        else
            settings.set_double(key, adj.get_value());
    });
    row.add_suffix(scale);
    group.add(row);
    return row;
}

export default class SmoothBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(560, 680);

        const page = new Adw.PreferencesPage({
            title: 'Smooth Bar',
            icon_name: 'preferences-desktop-display-symbolic',
        });
        window.add(page);

        const barGroup = new Adw.PreferencesGroup({
            title: 'Taskbar',
            description: 'Floating glass island position, icon size, and visibility.',
        });
        page.add(barGroup);

        addComboRow(barGroup, settings, 'position', 'Position', 'Screen edge for the taskbar island', [
            ['bottom', 'Bottom'],
            ['top', 'Top'],
        ]);
        addScaleRow(barGroup, settings, 'bar-offset', 'Edge Offset (Up / Down)', 'Exact distance in pixels from the screen edge (0 = flush)', 0, 120, 1, true);
        addComboRow(barGroup, settings, 'autohide', 'Auto-hide', 'Hide automatically when not needed', [
            ['never', 'Always Visible'],
            ['intellihide', 'Smart Hide (when a window reaches the bar)'],
            ['always', 'Auto-Hide'],
        ]);
        addScaleRow(barGroup, settings, 'icon-size', 'Icon Size', 'Size of app icons in pixels (the bar scales to match)', 24, 64, 2, true);
        addScaleRow(barGroup, settings, 'bar-scale', 'Spacing Scale', 'Padding and slot spacing around each icon', 0.85, 1.35, 0.05);
        addSwitchRow(barGroup, settings, 'show-apps-button', 'Show Applications Button', 'Show the rotating 4-square button to open the App Grid');
        addSwitchRow(barGroup, settings, 'show-previews', 'Window Previews', 'Show live window thumbnails on hover');
        addSwitchRow(barGroup, settings, 'multi-monitor', 'All Monitors', 'Display the bar on every connected screen');
        addSwitchRow(barGroup, settings, 'hide-overview-dash', 'Hide Default GNOME Dock', 'Hide the built-in GNOME Overview dash so only Smooth Bar is shown');

        const animGroup = new Adw.PreferencesGroup({
            title: 'Animations & Physics',
            description: 'VSync-synced interruptible spring curves from fursonek/smooth.',
        });
        page.add(animGroup);

        addComboRow(animGroup, settings, 'motion-style', 'Motion Style', 'Springy bounces softly; Calm settles without overshoot', [
            ['springy', 'Springy'],
            ['calm', 'Calm'],
        ]);
        addComboRow(animGroup, settings, 'motion-speed', 'Animation Speed', 'Overall responsiveness of springs and transitions', [
            ['relaxed', 'Relaxed'],
            ['normal', 'Normal'],
            ['snappy', 'Snappy'],
        ]);
        addSwitchRow(animGroup, settings, 'magnify', 'Icon Magnification on Hover', 'Grow icons under the pointer as you slide across the taskbar');
        addSwitchRow(animGroup, settings, 'hover-bounce', 'Hover & Slide Bounce Effect', 'Turn off to keep icons flat and still (stops hover bulging, hop, dip & click bounce)');
        addScaleRow(animGroup, settings, 'magnify-scale', 'Magnification Peak', 'Maximum scale factor under the cursor', 1.1, 1.6, 0.05);
        addSwitchRow(animGroup, settings, 'scroll-switch-workspace', 'Swipe / Scroll to Switch Desktop', 'Two-finger swipe up/down or scroll on the taskbar to switch workspaces');
        addSwitchRow(animGroup, settings, 'window-animations', 'Window Open / Minimize Animations', 'Smooth pop-in on open and dock-icon minimize/restore');

        const glassGroup = new Adw.PreferencesGroup({
            title: 'Glass & Theme',
            description: 'Colours adapt automatically to your current wallpaper.',
        });
        page.add(glassGroup);

        addComboRow(glassGroup, settings, 'theme-mode', 'Theme', 'Match system dark/light preference or override', [
            ['auto', 'Follow System'],
            ['dark', 'Dark Glass'],
            ['light', 'Light Glass'],
        ]);
        addScaleRow(glassGroup, settings, 'glass-strength', 'Glass Tint Opacity', 'Higher values give the glass more body', 0.35, 0.92, 0.02);
        addSwitchRow(glassGroup, settings, 'glass-blur', 'Blur My Shell Integration', 'Enable Blur My Shell rounded pipeline themes behind the bar');
        addComboRow(glassGroup, settings, 'bms-pipeline', 'Blur My Shell Theme', 'Apply any Blur My Shell pipeline (Liquid Glass, Vapor Glass, Dock, custom…)', loadBmsPipelineOptions());
    }
}
