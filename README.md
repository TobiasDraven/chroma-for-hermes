<p align="center">
  <img src="docs/chroma-banner.png" alt="Chroma for Hermes — a theme picker for Hermes Desktop" width="100%">
</p>

<h1 align="center">Chroma for Hermes</h1>

<p align="center">
  <a href="https://github.com/TobiasDraven/chroma-for-hermes/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/TobiasDraven/chroma-for-hermes/ci.yml?branch=main&label=CI"></a>
  <a href="chroma/LICENSE"><img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-2ea44f"></a>
  <img alt="Version 2.12.0" src="https://img.shields.io/badge/version-2.12.0-6f42c1">
  <img alt="94 skins" src="https://img.shields.io/badge/skins-94-ff5fa2">
  <img alt="JS suite" src="https://img.shields.io/badge/tests-JS%20suite-2ea44f">
  <img alt="Platforms" src="https://img.shields.io/badge/desktop-Windows%20%7C%20macOS%20%7C%20Linux-4c8eda">
</p>

<p align="center">
  <em>94 skins, each with a light and a dark palette — plus optical typography,<br>
  seven packs, and one-click import from TweakCN and VS Code.</em>
</p>

A theme picker plugin for [Hermes Desktop](https://github.com/NousResearch/hermes), and a hard fork of
[jdtimothy/hermes-theme-picker](https://github.com/jdtimothy/hermes-theme-picker) (MIT).

---

## What you get

- **94 skins, 188 palettes.** Every skin ships a light and a dark palette; the picker
  swaps between them without reloading the app. Skins are grouped into seven packs:
  Core, Studio, Noir, Retro, Cyberpunk, Zen and Earth.
- **Type, not just colour.** Each skin carries its own typography map — family, size,
  weight, letter-spacing — applied to the same surfaces as the palette.
- **Your own skins.** Edit colours and type in the picker, save the result as an owned
  skin, or fork a bundled one and keep both. Owned skins are files you can back up and
  carry between machines.
- **Import what you already use.** TweakCN presets and VS Code colour themes convert
  into skins, with every text role checked against its background at 4.5:1.
- **Packs in and out.** Export a selection as a pack and import it elsewhere. Deletes
  move files to `skins/.chroma/_trash/` instead of removing them, and a global cap refuses
  runaway imports with a clear message instead of filling the disk.

**Agent-authored skins (2.12.0).** Ask Hermes for a theme: `chroma_theme`
writes the skin, its provenance entry and both mode transports from two seed
colours; `chroma_gallery` lists, applies and reverts skins (it refuses
`delete` — deletion stays a human act in the pane). The tools come from the
agent-plugin half, so install and enable BOTH halves — the Desktop half and
the agent-plugin half; a Desktop-only install has no tools. A tool call writes
a pending record under `HERMES_HOME/skins/.chroma/pending.json` and emits
`plugin.chroma.skins.changed`. The pane applies it on the next mount, or
immediately if it is open, and acks only after a paint that did not fail.

<p align="center">
  <img src="docs/palette-strip.svg" alt="Twelve bundled skins, each shown once in its dark palette" width="100%">
  <br>
  <sub>Twelve of the 94, dark palette of each: background, status bar, border, text,
  accent, ok, error, warn.</sub>
</p>

<p align="center">
  <img src="docs/screenshots/picker.png" alt="The Chroma picker inside Hermes Desktop: favourites in the sidebar, the import bar, and dark skin cards with Edit and Fork actions" width="100%">
  <br>
  <sub>The picker in Hermes Desktop. Search, filter by mode, and apply without leaving the app.</sub>
</p>

## Install

Hermes Desktop → **Capabilities** → **Plugins** → **Install**, then paste:

```
https://github.com/TobiasDraven/chroma-for-hermes#chroma
```

The plugin package is the `chroma/` subdirectory of this repository. The catalog installs that
subdirectory and the host sparse-clones only it, so the rest of this repo is not shipped.

> Install the SUBDIRECTORY, not the repository root. A bare repo URL has no `plugin.yaml`
> and no `desktop/plugin.js` at its root, so the installer correctly reports
> "no plugin found in this directory". Either form below works:
>
> - `https://github.com/TobiasDraven/chroma-for-hermes#chroma`
> - `https://github.com/TobiasDraven/chroma-for-hermes/tree/main/chroma`

Platform installers for the plugin and its gateway transports live in `chroma/install/`:
`install-windows.cmd`, `install-macos.command`, and `install-gateway-skins.sh`.

## Browse the catalogue

`docs/gallery.html` renders every skin, light and dark, on one page. GitHub shows it as
source — download the file and open it in a browser to see the swatches.

## What it touches

Chroma is a Desktop plugin; this is everything it does outside its own pane.
Full, code-cited evidence is in [`docs/DISCLOSURE.md`](docs/DISCLOSURE.md).

- **Network:** one outbound `GET`, only when you paste a TweakCN preset name or
  URL into the import box. The reachable endpoint set is
  `https://tweakcn.com/r/themes/<name>.json`: bare names and page URLs on
  `tweakcn.com` or `www.tweakcn.com` are accepted and rebuilt to it; other
  hosts, plain `http` and malformed URLs are refused. No credential, cookie or authorisation header is sent; the response is parsed
  as JSON and never evaluated. With the optional backend mounted, the pane
  also calls its own `/api/plugins/chroma/` routes over `ctx.rest` on
  localhost to browse, edit and import; no other outbound traffic exists.
  No telemetry, analytics, update check or remote code.
- **Appearance:** applying a skin is a hand-off to Hermes Desktop's own
  ThemeProvider through the SDK (`setTheme` / `setMode`, `requestTheme` outside
  React; `previewTheme` / `clearThemePreview` for previews). Chroma writes no
  CSS token, root attribute, native-chrome hook or boot hint. No `hermes-boot-*`
  key appears anywhere in the renderer, and no `hermes-desktop-*` key is
  written. Those keys are read only: the legacy theme store as a one-shot seed
  into Chroma's own key, and theme/mode/profile keys as a live fallback in
  `readAppearance` whenever Chroma has no saved value. The
  upstream SDK-gap request is `NousResearch/hermes-agent#156281`.
- **Storage:** ten plugin-owned `chroma-*` keys through the host's `ctx.storage`
  (`hermes.plugin.chroma.*`) with a `chroma-*` localStorage fallback. Imported
  themes, the seed marker, the overrides boot mirror, Chroma's own appearance
  map, apply scope, card shape/size, grouping lens, favourites and packs.
  App-owned `hermes-desktop-*` keys are read, never written.
- **Gateway and files:** the chosen skin goes through
  `config.set('skin', …)`, a host RPC. With the optional backend installed,
  skin YAML and a `.chroma/` index live under `HERMES_HOME/skins/`; deletes
  move files to `skins/.chroma/_trash/`, and only `POST /trash/purge` unlinks.
  A repo-local `skins-v2/` catalogue is a build input, not a runtime write.
- **Agent delivery:** the pending record lives in the sidecar, not in the
  renderer's ten `chroma-*` keys. A live delivery leaves an unseen mark
  (card badge, plus a header indicator when the card is off screen) that
  clears when the user looks at the skin. Revert is offered only for skins
  with `source == 'agent'` and is disabled with a visible reason when no
  first-edit snapshot exists.
- **Agent surface:** two tools — `chroma_theme` (author a skin from seeds) and
  `chroma_gallery` (list / categories / apply / revert) — and the
  `chroma-design` skill. No hooks or middleware, no credentials, no
  shell or child process started by the plugin (optional install helpers are
  run deliberately by the user), no background daemon, no self-updater.
  Built with significant AI assistance; the maintainer is a hobby coder.

## Repository layout

```
chroma/                    the shipped plugin package (what the catalog installs)
  plugin.yaml              manifest: id, version, entry points
  __init__.py              agent-plugin entry point
  README.md                this file's user-facing sibling
  LICENSE
  THIRD_PARTY_NOTICES.md   MIT credits for every idea copied from another project
  desktop/
    plugin.template.js     SOURCE OF TRUTH: the whole renderer plugin
    plugin.js              GENERATED from the template — never edit by hand
  dashboard/
    plugin_api.py          FastAPI backend: skins, import, export, trash
    manifest.json           the backend half's manifest
  skills/chroma-design/SKILL.md  the design rules the tools follow
  chroma_store.py, chroma_tools.py, chroma_gallery.py, chroma_delivery.py,
  chroma_pending.py, palette.py  the standard-library agent half
  install/                 platform installers for the plugin and its gateway transports
skins-v2/                  the catalogue: one file per skin, both palettes (a build input)
gateway-skins/             mode-locked transports, generated from the catalogue (a build output)
scripts/                   regenerate, package checks, analysis
tests/                     node:test suites + helpers; fixtures/ holds pinned parity data
docs/                      SPEC, ARCH, DECISIONS, TASKS, plans
  DISCLOSURE.md            code-cited inventory of everything the plugin touches
  catalog/chroma.yaml      the ready-to-PR catalog entry
  chroma-banner.png        the banner above
  palette-strip.svg        the palette strip above
  gallery.html             every skin on one page
  screenshots/             product screenshots used on this page
VERSION                   version, mirrored into plugin.yaml
CHANGELOG.md
AGENTS.md                  pointer only — the way in for agent tooling
docs/AGENT-CONTRACT.md     the binding contract for agents in this repository; the one file to edit
DELEGATEDAGENTS.md         pointer only — kept because older notes cite the name
rigour.yml                quality gates; committed; never tuned to make a check pass
```

## Development

```bash
python scripts/regenerate.py                              # after EVERY edit to the template
"/c/Program Files/nodejs/node" --test tests/*.test.mjs    # JS suite
pytest                                                    # Python suite
python scripts/check-package.py                           # package contract
python scripts/check-packs.py                             # pack contract
hermes plugins validate chroma                            # host admission gate
```

Use the **system** node for the syntax check. The Hermes-bundled node is first on `PATH` and its
`node --test` reports "stdin is not a tty". The JS suite runs with
`node --test tests/*.test.mjs`; no count is quoted here, because it changes with
every commit. The Python suite runs with
`python -m pytest tests/ -q`; its test count moves as backend hardening cases
land, so record the count at the exact commit you pin rather than quoting an
older one.

## Licence

MIT — see [`chroma/LICENSE`](chroma/LICENSE). Chroma is a hard fork of
[jdtimothy/hermes-theme-picker](https://github.com/jdtimothy/hermes-theme-picker) (MIT), with the
picker, the backend and the catalogue rebuilt around skins rather than transient themes.
Third-party ideas and copied code are credited in `THIRD_PARTY_NOTICES.md`.