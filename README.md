# Smooth Bar

A lightweight, floating glass taskbar/dock extension for **GNOME Shell 48–51**, inspired by [`fursonek/smooth`](https://github.com/fursonek/smooth) (Windows 11). It brings Smooth's interruptible spring physics, wallpaper-adaptive glass styling, crisp hover magnification, and tactile launch/minimize animations natively to Linux GNOME.

![Smooth Bar floating glass dock on Fedora GNOME](assets/screenshot-desktop.jpg)

## Demo

![Smooth Bar preview GIF](assets/demo-preview.gif)

**[Watch full 57-second HD screen recording (`assets/demo.mp4`)](assets/demo.mp4)**

### Right-Click Quick Menu & Blur My Shell Theme Switcher

![Smooth Bar context menu with Blur My Shell themes](assets/screenshot-menu.jpg)

---

## Why Smooth Bar Is Lighter & Faster

Measured directly on **Fedora 45 / GNOME Shell 51.2 (Wayland)** with **Intel HD Graphics 4000 (Ivy Bridge GT2, 350–1050 MHz)**:

### 1. Smooth Bar vs. Blur My Shell Live Backdrop Blur
When Blur My Shell's continuous live backdrop shader (`pipeline_backdrop`, `static-blur = false`) runs behind a dock, every screen repaint re-executes a Dual Kawase radius-30 shader pass on the GPU. Smooth Bar ships with its own **lightweight, wallpaper-adaptive translucent glass** that needs zero live shader capture — while still letting you opt into Blur My Shell themes whenever you want!

| Dock Rendering Mode | `gnome-shell` CPU (1 core) | Extra CPU Added | RAM Impact |
|---|---:|---:|---:|
| Baseline (Smooth Bar OFF, other extensions only) | 58.5% | — | 304 MB |
| **Smooth Bar ON — Built-in Glass (`glass-blur = false`)** | **62.0%** | **+~3.5%** | **~0 MB (303 MB)** |
| Smooth Bar ON — Blur My Shell Live Backdrop (`pipeline_backdrop`) | 84.8% | +~26.3% | ~0 MB (304 MB) |

> **~7.5× less CPU overhead** with Smooth Bar's built-in glass compared to running Blur My Shell's live Dual Kawase backdrop shader — while keeping the exact rounded frosted-pill aesthetic, luminous rim, and soft shadow. *(Want real blur with low GPU cost? Switch Blur My Shell's Dock setting to **Static blur**!)*

### 2. Smooth Bar vs. Dash to Dock
| Metric | Smooth Bar | Dash to Dock |
|---|---:|---:|
| Installed disk size | **196 KB** | 1.7 MB *(~9× larger)* |
| JavaScript codebase | **~4,209 lines** (8 files) | ~14,349 lines *(~3.4× more)* |
| Idle CPU loop | **0%** (`Clutter.Timeline` stops when settled) | Higher with extra features |
| Auto-hide animation | **Pure GPU `translation_y` slide** (no scale/FBO fade) | Slide / dodge |

### Key Performance Decisions
- **Zero idle polling:** Animations run on a VSync-synced `Clutter.Timeline` attached to `global.stage` that **stops immediately** once springs settle.
- **No recursive layout loops:** Uses `Clutter.FixedLayout` with explicit integer `setSize(w, h)` updates (avoiding `BinLayout` + `notify::allocation` feedback loops).
- **Pure GPU auto-hide:** Smart Hide / Auto-Hide animates only `translation_y` (no scaling or opacity offscreen FBO allocations) for tear-free motion even on older integrated GPUs like Intel HD 4000.
- **Zero-allocation cursor tracking:** Hover lens smoothing uses lightweight exponential smoothing and debounced thumbnail swapping (`85ms`) so whipping the pointer across icons stays silky smooth.
- **Native window close lifecycle:** Feeds exact bar icon geometry via `win.set_icon_geometry()` for native GPU minimize/restore and leaves window `destroy` untouched so closed apps never linger.

---

## Features

- **Exact Smooth motion physics (`src/motion.js`):** Interruptible analytic mass-1 damped harmonic oscillator ported from `fursonek/smooth/crates/motion` (`panel`, `retreat`, `follow`, `bounce`, `feedback`), with **Springy** / **Calm** styles and **Relaxed** / **Normal** / **Snappy** speeds.
- **Wallpaper-adaptive glass palettes (`src/palette.js`):** Automatically extracts the dominant vivid accent color from your current GNOME wallpaper (`org.gnome.desktop.background`) and follows GNOME's Dark/Light `color-scheme`.
- **Optional Blur My Shell integration (`src/glass.js`):** Dynamically discovers and live-applies any installed **Blur My Shell** pipeline (`Follow BMS Dock`, `Dock`, `Dock (Light)`, `Liquid Glass`, `Vapor Glass`, `Backdrop`, and custom pipelines) right from the context menu or Preferences.
- **Hover magnification & instant Bounce toggle:** Smoothly magnifies icons under the pointer using high-resolution `TRILINEAR`-downsampled textures (96–256 px). Toggle **Hover & Slide Bounce Effect** off anytime to keep icons completely flat and still.
- **Multi-window preview picker (`src/previewPopup.js`):** Hover (or click an app with 2+ open windows) to preview live `Clutter.Clone` thumbnails in a snug glass popup with `Active` / `Minimized` / `Desktop N` badges, middle-click or `×` close, and horizontal glide between apps. Right-click menus also list every open window by title.
- **Tactile feedback:** Pure `St.Widget` slots (no ugly rectangular GNOME button boxes), circular click light bloom hugging the icon, launch hop, focus step-hop, minimize dip, and morphing indicator pills (running dot / multi-window pill / active accent pill / urgent amber).
- **Side divider slot:** Automatically inserts a subtle translucent vertical divider separating pinned apps from open unpinned apps.
- **Intelligent Auto-Hide (`Smart Hide`) & Auto-Hide:** Tracks window moves, resizes, maximize, and fullscreen across workspaces; disables the edge trigger during fullscreen so videos and games own the edge.
- **Two-finger swipe to switch desktop:** Touchpad two-finger swipe up/down (or mouse scroll) over the taskbar switches workspaces smoothly, respecting your touchpad's `natural-scroll` setting.
- **Exact vertical position control:** `Edge Offset (Up / Down)` slider (`0–120 px`) moves the bar live while updating GNOME Overview's reserved height so recent-app previews stay aligned.
- **Drag-to-reorder pinned apps** (syncs directly with GNOME favorites).
- **Clean All Applications integration:** Clicking the 4-square button opens GNOME's App Grid directly (`Main.overview.showApps()`) and hides the redundant built-in Overview dash while reserving Smooth Bar's exact height.

---

## Installation

### Quick Install
```bash
git clone https://github.com/techsaifee/smooth-bar.git
cd smooth-bar
chmod +x install.sh uninstall.sh
./install.sh
```

> **Note:** On Wayland, **log out and log back in** after installing or updating so GNOME Shell loads the new JS modules and compiled GSettings schema.

If you currently use **Dash to Dock**, disable it so the two bottom docks don't overlap:
```bash
gnome-extensions disable dash-to-dock@micxgx.gmail.com
```

### Uninstall
```bash
./uninstall.sh
```

### Requirements
- **GNOME Shell:** `48`, `49`, `50`, or `51` (tested on Fedora 45 / GNOME Shell 51.2 Wayland)
- **Dependency:** `glib-compile-schemas` (`glib2` on Fedora/Arch, `libglib2.0-bin` on Ubuntu/Debian)
- **Optional:** [`blur-my-shell@aunetx`](https://github.com/aunetx/blur-my-shell) for live rounded blur pipelines (Liquid Glass, Vapor Glass, Dock, Backdrop, custom pipelines)

---

## Configuration

Right-click the bar (or the 4-square **All Applications** button) for the quick menu, or select **Bar Settings…** to open the full GTK4/Adwaita Preferences window.

| Setting Key | Type | Default | Description |
|---|---|---|---|
| `position` | enum | `'bottom'` | Screen edge (`'bottom'` or `'top'`) |
| `bar-offset` | int | `8` | Exact distance from screen edge (`0–120 px`) |
| `autohide` | enum | `'never'` | `'never'`, `'intellihide'` (Smart Hide), or `'always'` |
| `icon-size` | int | `38` | App icon size in pixels (`24–64 px`) |
| `bar-scale` | double | `1.0` | Padding and slot spacing scale (`0.85–1.35`) |
| `show-apps-button` | bool | `true` | Show the rotating 4-square All Applications button |
| `show-previews` | bool | `true` | Show live window preview cards on hover / click |
| `multi-monitor` | bool | `true` | Display the bar on every connected monitor |
| `hide-overview-dash` | bool | `true` | Hide GNOME's built-in Overview dash and reserve bar height |
| `motion-style` | enum | `'springy'` | `'springy'` (subtle overshoot) or `'calm'` (critically damped) |
| `motion-speed` | enum | `'normal'` | `'relaxed'`, `'normal'`, or `'snappy'` |
| `magnify` | bool | `true` | Magnify icons under the pointer |
| `magnify-scale` | double | `1.35` | Maximum icon magnification scale (`1.1–1.6`) |
| `hover-bounce` | bool | `true` | Toggle hover bulging, launch hop, minimize dip & click bounce |
| `scroll-switch-workspace` | bool | `true` | Two-finger swipe / scroll on taskbar to switch desktops |
| `window-animations` | bool | `true` | GPU pop-in on window open + dock-icon minimize/restore |
| `theme-mode` | enum | `'auto'` | `'auto'` (follow system), `'dark'`, or `'light'` |
| `glass-strength` | double | `0.72` | Tint opacity strength for built-in glass (`0.35–0.92`) |
| `glass-blur` | bool | `true` | Enable Blur My Shell rounded pipeline behind the bar |
| `bms-pipeline` | string | `'auto'` | Blur My Shell pipeline ID (`'auto'` follows BMS Dock theme) |

---

## Project Structure

```text
smooth-bar/
├── extension.js          # Extension lifecycle, VSync timeline, Overview dash hiding & BMS sync
├── prefs.js              # GTK4 / Adwaita preferences UI (dynamically lists BMS pipelines)
├── metadata.json         # GNOME Shell 48–51 metadata
├── stylesheet.css        # Clean pill styling, menus, tooltips, preview cards
├── install.sh            # Installs & compiles schema to ~/.local/share/gnome-shell/extensions/
├── uninstall.sh          # Cleanly disables and removes the extension
├── schemas/
│   └── org.gnome.shell.extensions.smooth-bar.gschema.xml
├── src/
│   ├── bar.js            # Floating glass taskbar, magnification, divider, Smart Hide, swipe & menu
│   ├── glass.js          # GlassSurface with optional Blur My Shell pipeline + circular click bloom
│   ├── motion.js         # Analytic interruptible springs & VSync FrameLoop
│   ├── palette.js        # Wallpaper accent color extraction & dark/light palettes
│   ├── previewPopup.js   # Gliding live Clutter.Clone window preview cards
│   └── windowEffects.js  # Native icon_geometry minimize/restore & lightweight open animation
└── assets/
    ├── screenshot-desktop.jpg
    ├── screenshot-menu.jpg
    ├── demo-preview.gif
    └── demo.mp4
```

## Credits & License

- Inspired by **[`fursonek/smooth`](https://github.com/fursonek/smooth)** — `src/motion.js` and `src/palette.js` are ported from its MIT/Apache-2.0 `crates/motion` and `crates/shapes` crates.
- Optional blur theme integration uses **[`blur-my-shell@aunetx`](https://github.com/aunetx/blur-my-shell)**.
- Licensed under the **MIT License** — see [`LICENSE`](LICENSE).
