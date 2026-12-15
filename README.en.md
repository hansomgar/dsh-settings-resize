# dsh-settings-resize

Adds four sliders to **Settings → General** in DeepSeek Harness that resize the Settings dialog, adjust its transparency, and set the right panel width. Changes apply immediately and are remembered across restarts.

The UI is bilingual and follows the active DSH language (Chinese or English).

[中文](README.md) | English

> 在 DeepSeek Harness 的**设置 → 通用设置**里加四个滑动条，用来调节设置弹窗的宽度、高度、透明度，以及右侧栏宽度。拖动即刻生效，选择会被记住。

## Features

- **Width / Height / Transparency / Right panel width**, four sliders: width 640–2400 px, height 480–2160 px, transparency 0–100%, right panel 300–1200 px.
- **Right panel width survives a restart**: DSH already remembers which tabs each conversation had open, but not the panel width — that preference lives in the shell root layout store, which resets on every load. The saved width is re-applied through the layout service at plugin start.
- **Live**: the open Settings dialog resizes while you drag. No save button, no restart.
- **Persistent**: stored in `localStorage` under `dsh.settingsResize.v1`, so a full quit and relaunch keeps your settings.
- **Bilingual**: text comes from the plugin's own `zh` / `en` dictionaries and switches instantly in **Settings → General → Language**.
- **Reset to default**: one click returns to the shipped 800 × 800, fully opaque, and stops imposing a right panel width.
- **Window at startup** (three-way choice in Settings → General):
  - **Restore the last position and size** (default) — position, size and maximized state come back as they were.
  - **Maximize on the monitor it was last on** — leave from the primary and it maximizes there; leave from a secondary and it maximizes there.
  - **Keep the DSH default** — the window is left alone.
- **Both position-aware options remember the secondary monitor**, because the placement is stored in workspace coordinates rather than screen pixels.
- The window work is done by a small native helper (`tools/window-keeper.exe`, built from `tools/window-keeper.c`); apart from that single restore it only reads the window, so resizing or moving by hand is never fought with. Placement is tracked through system window events, so the window is read only when it actually moves. It holds about 5 MB of working set.
- **Built-in fallback**: if that executable is deleted or blocked by an antivirus, the plugin switches to the PowerShell version in the same folder (`tools/window-keeper.ps1`). Behaviour is identical; only the footprint goes up to about 116 MB. Every switch is recorded in `%LOCALAPPDATA%\dsh-window-keeper\host.log`, which is capped at 64 KB and rotated to `host.log.old` so it cannot grow without bound.

> Why a helper script: the DSH window belongs to the Electron process while plugin code runs in the DSH Host process, and no IPC channel exposes window geometry.
- **Never overflows the screen**: width is capped at `100vw - 48px` and height at `100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))`, so shrinking the window clamps the dialog instead of spilling it off-screen.
- **Scoped to the Settings dialog**: every rule is keyed on `[data-shortcut-modal="settings"]`; other dialogs, panels and pages are untouched.
- **Model switches**: inside each provider card on **Settings → Models**, below its model list. Turning a model off removes it from the **conversation model picker** only — the Settings page keeps listing it with a "Hidden" badge, and it can be turned back on at any time. Turning off every model of a provider also removes that provider from the picker.
- **Enable Agent Teams after picking a model**: a switch at the bottom of **Settings → Models**. When on, picking any model in a conversation also switches on "Enable agent team collaboration" in the model menu; turn it off to stop that. It applies to root sessions only — descendants inherit their root, and DSH does not let a descendant change its own Team mode.
- **From DSH 0.3.0, also set the built-in default**: add `config: { defaultEnabled: true }` to the `agent-team` row in the profile `cordis.patch.yml`. It enables Agent Teams for **new sessions** before their first model step, complementing this plugin: the default covers session creation, the plugin covers switching models mid-session.
- **Cleanly removable**: the `<style>` element, all four CSS custom properties, the slot registrations and the locale dictionaries are created inside `ctx.effect` cleanups, so disabling or uninstalling restores the shipped dialog exactly and removes the model filter.

## Layout

| File | Role |
|---|---|
| `package.json` | Manifest: `dsh.bundle.patch` points at the bundle patch, `dsh.client` declares the Web client half |
| `cordis.patch.yml` | Inserts one row, `dsh-settings-resize` |
| `lib/index.js` | Host half, intentionally empty; its presence is what makes the Web GUI load `./client` |
| `client/client.js` | The whole feature: stylesheet, CSS custom properties, the `settings.general.item` registration, four sliders |
| `locale/{en,zh}.json` | Title and description shown on the plugin page |
| `icon.svg` | Plugin icon |
| `test/*.cjs` | Test suites, run with `node test/<name>.cjs` |
| `需求.txt` | Full implementation spec (Chinese), including both locale bugs and their fixes |

## Why transparency fades the surface only

Transparency targets the **panel surface**, not the panel element. The surface token is diluted toward `transparent` with `color-mix`, so text and controls keep full opacity and stay readable:

```css
background: color-mix(
  in srgb,
  var(--dsw-alias-bg-layer-2) var(--dsh-settings-alpha, 100%),
  transparent
) !important;
```

Applying `opacity` to the panel instead would fade the text, icons, navigation and buttons along with the background — unusable past about 50%.

The slider measures **transparency**; the custom property stores the complementary **opacity** (`100% - transparency`).

At 100% the surface is fully clear. So that the dialog can still be located and its close button found, a 0.5px outline fades in as the surface fades out, reaching full strength at 100%:

```css
outline: .5px solid
  color-mix(in srgb, var(--dsw-alias-border-l2) var(--dsh-settings-edge, 0%), transparent) !important;
outline-offset: -1px !important;
```

It is an `outline`, not a `border`, because an outline takes no space in the layout box — the width and height you set are exactly the dimensions you get.

The stored record looks like this:

```json
{"width":1200,"height":900,"heightUnit":"px","transparency":20}
```

## Implementation notes

The Settings dialog's class is generated by CSS Modules (currently `wCInkW_panel`) and its hash changes between releases, so the plugin selects on the stable `data-shortcut-modal="settings"` attribute only.

Two custom properties drive the size and two more drive the surface:

```css
html {
  --dsh-settings-w: 800px;
  --dsh-settings-h: 800px;
  --dsh-settings-alpha: 100%;  /* surface opacity = 100% - transparency */
  --dsh-settings-edge: 0%;     /* outline strength = transparency */
}
[data-shortcut-modal="settings"] {
  width: var(--dsh-settings-w) !important;
  height: var(--dsh-settings-h) !important;
  max-width: calc(100vw - 48px) !important;
  max-height: calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))) !important;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) var(--dsh-settings-alpha), transparent) !important;
  outline: .5px solid color-mix(in srgb, var(--dsw-alias-border-l2) var(--dsh-settings-edge), transparent) !important;
  outline-offset: -1px !important;
}
```

`!important` is required: the shipped rules come from a CSS Modules class of the same specificity. The properties live in the inline style of `document.documentElement` and are removed one by one with `removeProperty`.

### Locale wiring

`locale` is declared as a **hard dependency**:

```js
export.inject = ['slots', 'locale']
```

A cold page has no ordering guarantee between this plugin and the locale plugin. Probing with `ctx.get('locale')` and skipping registration when it was absent left the namespace without its dictionaries while the slot still declared `locale: NS` — the row then fell through to the `en` fallback and could never display Chinese. Declaring the dependency makes the loader hold this plugin inactive until the service exists, so `apply` always sees a live service.

Dictionaries are registered once, both languages in one call, and the returning disposer is parked on `globalThis` so a reload can release the previous claim before re-registering. The service keeps one occupant per `(namespace, language)` and throws on a duplicate, so releasing first is what allows the plugin to survive an HMR pass.

## How model switches work

The two surfaces read different sources:

| Surface | Source |
|---|---|
| Settings → Models | the settings document (`models` / `providers.<id>.models`) |
| Conversation picker and `/model` popup | `buildModelCatalog()` → `ctx.llm.listModels()` |

So the plugin never edits the settings document. It wraps `listModels` on the Host and drops
the switched-off models from the returned list, which leaves the Settings page completely
untouched: every model stays listed and editable there.

The wrapper is installed on the live LLM registry and removed by its disposer, so disabling
the plugin leaves no persisted trace. The switch list lives in the plugin's own settings
namespace for the UI to read.

## Install

From GitHub (recommended):

```sh
dsh plugin add https://github.com/hansomgar/dsh-settings-resize
```

You can also paste that repository URL into the **Settings → Plugins** page in DSH.

For local development, install from your working directory:

```powershell
pnpm add "file:E:\Data\data_dsh\2026\dsh-settings-resize"
```

Or add this directory to the profile's `dependencies` and `dsh.profile.bundles`, then run `npm install`.

## Tests

```sh
node test/lifecycle.cjs        # 48 checks: registration, effects, clamping, disposal
node test/i18n.cjs            # 15 checks: both locales render, no leakage
node test/repro-hmr.cjs       # 11 checks: HMR reload against the real LocaleRuntime
node test/repro-coldstart.cjs #  9 checks: the locale dependency contract
node test/spec-sync.cjs       # 27 checks: 需求.txt embeds the sources verbatim
```

The two `repro-*` suites extract the real `LocaleRuntime` class from the shipped `app.asar` rather than re-implementing it, so they fail on the same conditions the running app does. Both were verified to catch their bug by reverting the fix and watching them fail.

## Disable

Turn the plugin off on the Plugins page, or override it in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-settings-resize
  disabled: true
```

The Settings dialog returns to the shipped size; the `localStorage` record is kept, so re-enabling picks the settings back up.
