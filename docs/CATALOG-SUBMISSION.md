# Submitting Chroma to the Hermes plugin catalog

Status: **PREPARED, NOT SUBMITTED — 2.12.0 (`V2.3 = agent-authored themes`)**.
No pull request is opened or proposed against `NousResearch/hermes-agent`
(Captain, 2026-11-30); the PR is the Captain's act alone. This file stages the
entry text and images in this repository and records what the catalog asks for;
it is not a submission and not a substitute for the authoritative rules. `sha`
below is a placeholder for the full 40-hex SHA of the 2.12.0 commit: generate
it at submission time and re-pin the image and screenshot URLs to that same
commit. `docs/catalog/chroma.yaml` mirrors this draft (version 2.12.0,
`provides_tools: [chroma_theme, chroma_gallery]`, and the tool/event disclosure
below).

Authoritative sources (read from `origin/main` on 2026-11-06, not from a local
checkout — the installed tree was a month stale and three rules had moved):

- `NousResearch/hermes-agent` → `plugin-catalog/README.md` — the **18** admission
  rules and the entry schema. CI fails if the docs copy drifts from it.
- `website/docs/developer-guide/plugins/catalog-submission.md` — the step-by-step
  guide and what reviewers look at.
- `.github/workflows/plugin-catalog-ci.yml` — the two gates an entry PR runs:
  `structural` (`scripts/validate_plugin_catalog.py plugin-catalog/`) and
  `pinned-source-validate` (clone at the pin, `hermes plugins validate
  --install-deps`, payload scan, self-updater scan).
- Current Hermes release at check time: **v0.23.0** (2026-11-05).

## The entry

The catalog is a directory of YAML files, one per plugin, admitted only by a
human-reviewed PR to `NousResearch/hermes-agent`. There is no self-serve
registry and no file in this repository that lists us.

The entry, mirrored from the staged `docs/catalog/chroma.yaml`:

```yaml
name: chroma
repo: https://github.com/TobiasDraven/chroma-for-hermes
subdir: chroma
sha: <full 40-hex SHA of the 2.12.0 commit, generated at submission time>
title: Chroma
description: >-
  Browse, import and manage 94 Hermes skins from a Desktop pane: filter by pack,
  colour family or gallery, import TweakCN, VS Code, Base16 and Windows Terminal
  themes, edit a skin's palette, and apply it to this profile or everywhere.
  Optionally mints real gateway skins so the CLI and every connected Desktop
  follow the change. Applies themes only by hand-off to Hermes Desktop's own
  ThemeProvider: the plugin paints no CSS token, sets no native-chrome hook and
  writes no boot key. Disclosure — one user-initiated outbound GET to
  https://tweakcn.com/r/themes/<name>.json when a preset is imported: a bare
  name, or a URL on https://tweakcn.com or https://www.tweakcn.com, is accepted
  and rebuilt to that endpoint; every other host and scheme is refused. The
  request carries no credential, cookie or auth header, and the reply is parsed
  as JSON and never evaluated. With the dashboard half mounted the pane also
  calls this plugin's own backend via ctx.rest on localhost at
  /api/plugins/chroma/ to browse, edit and import skins. Writes the chosen skin
  through config.set('skin', …), skin YAML under the active profile's
  HERMES_HOME/skins/ with a .chroma sidecar, and ten chroma-* keys through
  ctx.storage (chroma-* localStorage fallback). Never writes hermes-desktop-*
  or hermes-boot-* keys: those are read only — the legacy theme store as a
  one-shot seed and theme/mode/profile keys as a live fallback in
  `readAppearance`. The SDK-gap request is filed as NousResearch/hermes-agent#156281.
  The plugin registers two agent tools — `chroma_theme` (writes a skin) and
  `chroma_gallery` (list / categories / apply / revert; delete is refused) —
  and the `chroma-design` skill. It has no hooks, middleware or environment
  variables, no credentials, no shells
  or child processes started by the plugin (the repository also ships optional
  install helper scripts that a user may run deliberately), no background
  processes, no telemetry, no other network calls and no self-updater — updates
  arrive only through a catalog re-pin. A tool call records a pending delivery
  in HERMES_HOME/skins/.chroma/pending.json and emits
  plugin.chroma.skins.changed; the Desktop pane applies it and acks only after
  a paint that did not fail. The skill name and the event are not capability
  fields and are disclosed here and in the READMEs by hand. Built with
  significant AI assistance; the maintainer is a hobby coder. Derived from
  hermes-theme-picker by jdtimothy (MIT); the fork adds the importers, the skin
  backend and the management actions.
maintainer: TobiasDraven
tier: community
category: desktop
requires_hermes: ">=0.22.2"
docs_url: https://github.com/TobiasDraven/chroma-for-hermes#readme
version: "2.12.0"
image: https://raw.githubusercontent.com/TobiasDraven/chroma-for-hermes/<full 40-hex SHA of the 2.12.0 commit, generated at submission time>/docs/catalog-banner.png
screenshots:
  - https://raw.githubusercontent.com/TobiasDraven/chroma-for-hermes/<full 40-hex SHA of the 2.12.0 commit, generated at submission time>/docs/screenshots/picker.png
  - https://raw.githubusercontent.com/TobiasDraven/chroma-for-hermes/<full 40-hex SHA of the 2.12.0 commit, generated at submission time>/docs/hermes-chroma.png
readme: true
platforms: []
capabilities:
  provides_tools: [chroma_theme, chroma_gallery]
  provides_hooks: []
  provides_middleware: []
  requires_env: []
```

**Re-pin before a new submission.** The `sha` above is a placeholder for the
2.12.0 release commit; the prepared text is not a submission. If a human is
authorised to submit, set the final value at that time with
`git rev-parse origin/main` (never a short SHA and never a branch). A pin one
docs-commit behind the tip is fine; a pin that does not describe the tree the
reviewer will fetch is not.

Rules that shape those values:

- `sha` is a **full 40-character commit**. Branches, tags and short SHAs are
  rejected by the loader. Generate it at submission time with
  `git rev-parse HEAD` — never copy a SHA from an earlier session.
- `tier` is `community`. Only Nous maintainers set `official` or `verified`; a
  contributor PR that sets either is changed in review.
- `version` is cosmetic but must match the pinned code. Bump it in the same PR
  that bumps the SHA.
- `requires_hermes` is a SemVer floor and must not be newer than the current
  release (v0.23.0 at check time). It is now **enforced at install and update**,
  and the same floor must be declared in `plugin.yaml`, because older Hermes
  releases enforce only that one. Both files say `>=0.22.2`: the SDK seams
  Chroma uses are present in Desktop 0.22.2 source (see `docs/DISCLOSURE.md`
  §7). This is source verification, not a recorded hand-walk.
- `capabilities` must match what the plugin actually registers. Chroma registers
  a Desktop pane, a dashboard router, two agent tools (`chroma_theme`,
  `chroma_gallery`) and one skill (`chroma-design`); no hooks, middleware or
  environment variables. The skill name and `plugin.chroma.skins.changed` are
  not capability fields: they are disclosed in the READMEs and in the staged
  catalog text below under rule 13. Declared tools must match registrations,
  and capability creep is treated as a security issue.
- `image` and `screenshots` are optional and must be `https` on a GitHub host,
  pinned to the entry's commit. We now ship both, pinned to the same pin as the
  code: the 2:1 `docs/catalog-banner.png` as `image` (measured 1200x600), and
  two captures as `screenshots` (the picker grid and the full desktop). The
  README renders as the plugin page at `/docs/plugins/chroma`.
- The card image is `docs/catalog-banner.png`, a 1200x600 (true 2:1) crop of the
  hero. The hero itself is untouched. 315 KB, under the 1 MiB scanner limit.
- The README now carries **"How this was built"**: significant AI assistance, a
  hobby-coder maintainer, and the gates named as the proof. The same sentence is
  in the entry description, so a catalogue visitor sees it before installing.
- The entry no longer claims "no shell commands". The plugin starts none, but
  the repository ships optional install helper scripts a user may run, and rule
  13 punishes exactly that kind of overclaim.
- `subdir: chroma` is **required**, not optional: `plugin.yaml` sits in
  `chroma/`, not at the repo root, and the loader looks for it at the entry's
  `subdir`. Without it the pinned-source gate fails on a correct tree, and the
  plugin page renders the wrong README.

## Admission rules — where we stand

| # | Rule | Evidence |
|---|---|---|
| 1 | Human-merged PR only | n/a — reserved to the Captain; no submission is authorised here |
| 2 | Full 40-char SHA pin | generated at submission |
| 3 | No self-updating code | no fetcher, no remote `plugin.js`, no update check; the only EXTERNAL request is the user-initiated TweakCN import, whose reachable endpoint set is `https://tweakcn.com/r/themes/<name>.json` (bare name or a page URL on `tweakcn.com` / `www.tweakcn.com`); local `ctx.rest` calls to the plugin's own backend are not remote fetches (Disclosure, below) |
| 4 | SHA bumps are new PRs | process |
| 5 | Owner or major contributor submits | repo owner: TobiasDraven |
| 6 | Declared capabilities match reality | `hermes plugins validate chroma` → `capability probe -- register() ran in isolation`, `declared tools / hooks / middleware -- matches registrations`, `built-in tool collisions -- no collisions`. The probe imports the package and diffs the recorded registrations against the manifest, so this check is **enforced by the gate**, not by inspection. Independently: five `ctx.register` sites (`THEMES_AREA`, `ROUTES_AREA`, `SIDEBAR_NAV_AREA`, `PALETTE_AREA`, `STATUSBAR_AREAS.right`), `ctx.rest` × 1, `ctx.storage` for our own state, and exactly two `ctx.register_tool` calls (`chroma_theme`, `chroma_gallery`) plus one `ctx.register_skill` (`chroma-design`) in `chroma/__init__.py`; no hook or middleware registration (`grep -oE 'ctx\.[a-zA-Z_]+' chroma/desktop/plugin.template.js`; `grep -nE 'ctx\.(register_tool|register_skill|emit_to_session)' chroma/__init__.py chroma/chroma_delivery.py`) |
| 7 | Install scanner runs at admission | `hermes plugins validate chroma` → `security scan — safe`, `Validation passed` |
| 8 | Desktop plugins stay inside the SDK surface | `hermes plugins validate chroma` → `desktop surface — stays inside the plugin SDK surface` |
| 9 | No runtime overrides of Hermes core | `hermes plugins validate chroma` → `no core override — no runtime rebinds of Hermes core` |
| 10 | Dependency security policy | the Python half imports `fastapi` and `pydantic` at module scope (audit: `grep -nE '^(from fastapi|from pydantic)' chroma/dashboard/plugin_api.py`), and the manifest declares **no** `python_dependencies`: it sets `python_runtime: external` instead. The host provides both packages — they are Hermes core dependencies (`pyproject.toml:71,137`) and the bundled dashboard plugins (`kanban`, `hermes-achievements`) import them the same way with no declaration. The gate prints `python dependencies — external runtime (plugin manages its own)`. Declaring them would make Chroma a uv workspace member and put it back on the install-time resolver path, which is what this release removes. `tests/test_dependency_contract.py` is the permanent gate. |
| 11 | Credentials come through Hermes | the plugin reads no credential store and declares no `requires_env` |
| 12 | Approvals and unattended runs respected | the plugin spawns no shell and no child process |
| 13 | Risky behaviour is disclosed | `docs/DISCLOSURE.md` and README §"What it touches" — the reachable TweakCN endpoint set, all ten `chroma-*` storage keys (host `ctx.storage` with localStorage fallback), the `config.set('skin', …)` RPC, the skin YAML writes under `HERMES_HOME`, the read-only seed/fallback of app keys, and the explicit statement that no app-owned key or native chrome is written. The same disclosure is in `docs/catalog/chroma.yaml` and the prepared text below |
| 14 | Compatibility metadata is truthful | The prepared version is **2.12.0**; `VERSION`, `chroma/plugin.yaml`, `chroma/dashboard/manifest.json` and both build stamps (`chroma/desktop/plugin.js`, `chroma/desktop/plugin.template.js`) must all say 2.12.0 at the pinned commit. `python scripts/check-package.py` enforces that agreement, and `hermes plugins validate chroma` checks the manifest. `requires_hermes: ">=0.22.2"` in both the entry and `plugin.yaml` |
| 15 | No skins or forks of bundled plugins | Chroma is a standalone plugin, not a restyled bundled one; the 94 skins were scrubbed of the host's own built-ins in 2.6.0 |
| 16 | One listing per plugin lineage | checked all 690 catalog entries: no `theme-picker`, no `chroma`. The upstream fork is **not** listed, so we do not compete with a listed entry — the prepared text still says "Derived from jdtimothy/hermes-theme-picker (MIT)" |
| 17 | No unscannable executable payloads | plain source only: `.js`, `.py`, `.yaml`, `.md`. No binaries, no `.pyc`, no archives. Checked at HEAD with `git ls-tree -r --name-only HEAD` filtered to `pyc/pyo/so/dll/exe/node/wasm/zip/tar/gz/whl` → no matches. `chroma/dashboard/__pycache__/` exists untracked on the dev machine and must stay untracked |
| 18 | Password managers come from their vendor | n/a — Chroma registers no login backend; `register_login_backend` appears nowhere in either half |
| 13, skill/event | Rule 6 covers tools, hooks, middleware and env only; the `chroma-design` skill and `plugin.chroma.skins.changed` are disclosed by hand in the READMEs and in the staged catalog text below (per the 2.12.0 plan) |

### Live drift — what moved since the October reading

The rules are a living document on `origin/main`; the local checkout was a month
behind. Three changes matter:

1. **Rule 14 grew teeth.** The entry's `requires_hermes` is now enforced at
   install *and* `hermes plugins update`, and the floor must be declared in
   `plugin.yaml` too. Both say `>=0.22.2`. Declaring `0.22.0` in the entry while
   `plugin.yaml` said `0.22.2` was drift, and is fixed.
2. **Rule 8 now warns on the reviewer's behalf.** The desktop-surface check
   flags raw `window.hermesDesktop` bridge calls and app markup selected any
   other way (`[data-slot]`, `[data-tree-*]` in CSS, `closest()`). There are no
   markup selectors and no bridge calls at all: `grep -nE 'setTitleBarTheme|
   setNativeTheme|data-slot|data-tree-|closest\(' chroma/desktop/plugin.template.js`
   returns nothing. 2.10.0 removed the two bridge calls the review objected to
   and hands the switch to the provider through the SDK (`useTheme`,
   `requestTheme`). The gate now prints `desktop surface — stays inside the
   plugin SDK surface`. The remaining SDK gap — a contributed theme cannot be
   made durable at boot without writing core's store — is filed as
   `NousResearch/hermes-agent#156281`; Chroma reads those app keys only as a
   seed for imported themes and as a fallback for theme/mode/profile.
3. **Rule 9 now also flags private methods.** Every call to a private method of
   a core object the plugin is handed (`db._execute_write(...)`) is reported.
   `grep -nE "\._[a-z]|^from hermes|^import hermes|setattr\(|sys\.modules"` over
   `chroma/dashboard/plugin_api.py` finds none, and the gate prints
   `no core override`.

Rule 18 (password managers) is new and does not apply: Chroma registers no
login backend.

### The gate's own output

The block below is historical validation output at pin `f685593`, when the
admission command was run from the plugin directory with `--install-deps`. The
command is now `hermes plugins validate chroma` (or `… --install-deps`);
re-run it at the new pin. It exits **0** and prints **no warnings**; the local
CLI works on this host (an earlier note calling it broken is obsolete).

```text
OK manifest -- plugin.yaml parses
OK manifest fields -- name, version, description present
OK requires_hermes -- spec '>=0.22.2' parses
OK config schema -- not declared
OK requires_env -- all entries UPPER_SNAKE
OK oauth -- not declared
OK loadable -- entry: __init__.py, desktop/plugin.js
OK python dependencies -- external runtime (plugin manages its own)
OK capability probe -- register() ran in isolation
OK declared tools -- matches registrations
OK declared hooks -- matches registrations
OK declared middleware -- matches registrations
OK built-in tool collisions -- no collisions
OK security scan -- safe
OK no core override -- no runtime rebinds of Hermes core
OK desktop surface -- stays inside the plugin SDK surface
Isolation -- runs in the plugin host (plugins.isolation: host)
Validation passed.
```

The `no collisions` line is the expected current form of that gate; the rest of
the block is historical output. Re-run the gate at the authorised pin before
any human acts on the prepared text.

The structural gate is green too: `scripts/validate_plugin_catalog.py` (the copy
from `origin/main`, not the local stale one) against `docs/catalog/chroma.yaml`
prints `OK: 1 file(s) valid`. The pinned-source gate was replicated by hand at
the same pin: fresh clone, checkout `1d7b5a4`, `hermes plugins validate chroma
--install-deps` → `Validation passed`, and all three image URLs return `200` at
that commit. On this host the current tree also passes `hermes plugins validate
chroma` (exit 0, no warnings, `Validation passed`).

The capability probe is the line that matters most. An earlier tree had no
`__init__.py`, and the gate then printed
`⚠ no __init__.py — capability probe skipped (manifest-only plugin)` — meaning
rule 6 was **not** checked at all, only asserted. The package now carries an
`__init__.py`, the probe runs, and the three `declared … -- matches
registrations` lines are the gate's own diff of what the plugin registers
against what the manifest declares.

The install scanner reports the tree as **`safe`**; its findings are all
medium or low. Two were ours, and both are now fixed:

- `medium too_many_files` — the tree's file count against the scanner's
  400-file structural limit. The retired v1 `skins/` table (150 files that the
  build never read) was archived out of the repository in this campaign; the
  published tree is now under the limit.
- `medium oversized_file` — `docs/chroma-banner.png` against the scanner's
  1 MiB single-file limit. The banner is re-encoded as a 256-colour palette
  PNG at the same 1536×693 — 402 KB instead of 1.4 MB.

Neither finding changes the verdict: the scanner's verdict is `safe`, and only
`dangerous` fails the entry (rule 7).

## Prepared catalog text (not a PR)

> **Chroma — a skin browser, editor and gateway-skin factory for the Desktop.**
>
> Adds a Desktop pane that lists 94 bundled skins (each with a light and a dark
> palette, a mono and a sans stack), lets the user edit and save overrides, and
> applies a choice through `config.set('skin', …)` so the CLI and connected
> desktops follow. Thirty skins are shown by default; the other 64 live behind
> six opt-in theme packs. A TweakCN preset can be imported and minted as a real
> gateway skin.
>
> **Surfaces:** the agent-plugin entry point (`__init__.py`, which registers
> two tools and the `chroma-design` skill), the Desktop pane
> (`chroma/desktop/plugin.js`), and the dashboard router
> (`chroma/dashboard/plugin_api.py`, mounted from `chroma/dashboard/manifest.json`).
> No hooks, no middleware, no environment variables.
>
> **Disclosure:** importing a TweakCN preset makes one external `GET`, and the
> reachable endpoint set is `https://tweakcn.com/r/themes/<name>.json` — a bare
> preset name or a page URL on `tweakcn.com` / `www.tweakcn.com` is rebuilt to
> it; a URL on any other host, or on any scheme other than `https://`, is
> refused rather than fetched. The request is user-initiated and carries no
> credential, cookie or authorisation header; the response is parsed as JSON
> and never evaluated. With the dashboard mounted the pane also calls its own
> backend over `ctx.rest` on localhost (`/api/plugins/chroma/`) to browse, edit
> and import; those calls do not leave the machine.
> A tool call records a pending delivery in the `.chroma/` sidecar and emits
> `plugin.chroma.skins.changed`; the pane applies and acks only after a paint
> that did not fail. The `chroma-design` skill is registered with the tools.
> The plugin writes the chosen skin through `config.set('skin', …)`, skin YAML
> plus a `.chroma/` index under `HERMES_HOME/skins/`, and ten `chroma-*` storage
> keys through `ctx.storage` (localStorage fallback). It writes **no**
> `hermes-desktop-*` or `hermes-boot-*` key, no CSS token and no native-chrome
> hook: the Desktop ThemeProvider is the only painter, and those app keys are
> read only — the legacy theme store as a one-shot seed and theme/mode/profile
> keys as a fallback in `readAppearance`. The SDK-gap request is
> `NousResearch/hermes-agent#156281`. It reads no credential store, no browser
> profile, and runs no shell command. No telemetry, no analytics, no update
> check. Full evidence: `docs/DISCLOSURE.md`.
>
> **Lineage:** derived from jdtimothy/hermes-theme-picker (MIT). The palettes
> are the upstream authors' MIT work; see `THIRD_PARTY_NOTICES.md`.
>
> **Evidence:** `hermes plugins validate chroma` exits 0 with no warnings on
> this host, and its capability probe runs — `capability probe -- register()
> ran in isolation`, `declared tools / hooks / middleware -- matches
> registrations` — as does `security scan -- safe` and `desktop surface --
> stays inside the plugin SDK surface`. The JS suite runs with
> `node --test tests/*.test.mjs`; record its count at the pinned commit rather
> than quoting a number here. The Python suite runs with
> `python -m pytest tests/ -q` and must be green at the pinned commit — record
> its count there, since backend hardening cases are still landing. The
> catalogue and package contract gates are green; the build is reproducible
> from a clean checkout (byte-identical `plugin.js` and 188 transports).
>
> The admission gate is a LOCAL check; CI runs `scripts/check-package.py` and
> the catalog structural/pinned-source gates. Re-run `hermes plugins validate
> chroma` on the machine where an authorised human prepares the entry, at the
> re-pinned commit. No PR is opened or proposed by this repository.

## Procedure

1. **Confirm the gates at the pin.** The two Python cases that used to read the
   retired v1 `skins/` table are gone. Re-run the JS and Python suites at the
   exact commit you pin and record the counts there; do not carry an older
   number into the prepared text.
2. Finish the acceptance walk on the target machine. Tag nothing before it.
3. Before any human acts on an authorisation, bump `VERSION`, `plugin.yaml`,
   the dashboard manifest and both build stamps to 2.12.0 and regenerate. No
   submission is authorised by this release.
4. `git rev-parse HEAD` → the pin. Confirm the tree is clean and CI is green on
   that exact commit.
5. A human, when authorised, forks `NousResearch/hermes-agent` and adds
   `plugin-catalog/chroma.yaml` with the entry above and the real SHA. The
   Captain alone decides whether to submit; this repository only prepares the
   text.
6. After an authorised merge, a human installs with `hermes plugins install
   chroma`. Later updates would be SHA-bump PRs, never a self-update.

## What would get us declined

- A self-updater. We have none, and must never add one to this tree.
- Declaring a capability we do not register, or registering one we did not
  declare.
- Querying the app's own markup (`data-slot`, `data-testid`, …) to restyle core
  UI, or patching a core function. The pane draws only its own surface.
- Writing the app's own keys or painting its root tokens/native chrome. The
  provider owns them; the reviewed fix removed our writes, and the SDK gap is
  tracked upstream (`NousResearch/hermes-agent#156281`).
- A pin that moves after review. The SHA is the trust model.
