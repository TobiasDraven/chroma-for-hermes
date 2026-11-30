# Disclosure — what Chroma actually touches

> Written from the code, not from memory. Every claim carries a citation — a
> symbol in a named file, a `file:line` snapshot, or the command whose output
> backs it. Anything the code cannot prove is marked `UNVERIFIED`.
>
> Line numbers are snapshots of the 2.12.x source of truth
> (`chroma/desktop/plugin.template.js`) and the shipped backend
> (`chroma/dashboard/plugin_api.py`). Where a parallel edit can move them,
> the audit command is given instead; locate by symbol.

## 1. What this plugin is

Chroma is a Hermes **theme/skin picker**: a Desktop pane that browses, imports
and manages skins and hands a pick to Hermes Desktop's own ThemeProvider. The
optional Python backend mints gateway skins so the choice follows the CLI and
every connected Desktop. It is a hard fork of `jdtimothy/hermes-theme-picker`
(MIT); the fork adds the TweakCN importer, the skin backend and the card
actions (`chroma/plugin.yaml`, `README.md`). Since **2.10.0** the provider is
the only painter: Chroma writes no root token, native-chrome hook, boot hint or
app-owned appearance key (`docs/REVIEWS/PLUGINREVIEW1.md`, resolution note).

## 2. Surfaces it touches

**The Desktop pane.** The renderer registers one Desktop theme per skin through
five registration *sites* in `register(ctx)` (`desktop/plugin.template.js`,
symbols `THEMES_AREA`, `ROUTES_AREA`, `SIDEBAR_NAV_AREA`, `PALETTE_AREA`,
`STATUSBAR_AREAS.right`):

| Area | What |
|------|------|
| `THEMES_AREA` | one Desktop theme per catalogued or imported skin |
| `ROUTES_AREA` | the `/chroma` page |
| `SIDEBAR_NAV_AREA` | its sidebar entry |
| `PALETTE_AREA` | the `chroma.open` command |
| `STATUSBAR_AREAS.right` | the current-theme chip |

The complete host-surface audit:

```text
grep -oE 'ctx\.[a-zA-Z_]+'  chroma/desktop/plugin.template.js | sort | uniq -c
  → ctx.register 7 (5 sites, one inside the theme loop), ctx.rest 1, ctx.storage 4
grep -oE 'host\.[a-zA-Z_]+' chroma/desktop/plugin.template.js | sort | uniq -c
  → request 3 (all config.set), onEvent 2 (`skin.changed` and
    `plugin.chroma.skins.changed`), navigate 2, notify (numerous),
    state (profile / gateway — read-only SDK atoms)
Agent half: ctx.register_tool 2, ctx.register_skill 1, ctx.emit_to_session 1.
```

`onEvent` is counted by call site (template L3321 and L3337); the L1418 match
is a comment, not a third listener.

**Appearance, handed to the provider.** Applying a scene calls
`handThemeToProvider()` (`desktop/plugin.template.js`), which uses the SDK's
`useTheme().setTheme` / `setMode`, or `requestTheme` outside React. Previews use
`previewTheme` / `clearThemePreview`. The provider owns the root `--theme-*` /
`--dt-*` tokens, the `data-hermes-theme` / `data-hermes-mode` attributes,
`color-scheme`, the native chrome, the boot keys and the persisted choice.
Chroma writes none of them and does not watch them with a `MutationObserver`:

```text
grep -nE 'documentElement|setProperty|hermes-boot|setTitleBarTheme|setNativeTheme|MutationObserver' \
  chroma/desktop/plugin.template.js   → no matches
```

**An optional Python backend.** `chroma/dashboard/plugin_api.py` declares a
FastAPI `APIRouter` mounted by the dashboard at `/api/plugins/chroma/`. All 25
routes (verify with `grep -n '^@router\.' chroma/dashboard/plugin_api.py`):

```text
GET    /skins                 POST   /skins/rename           GET    /overrides
POST   /import                GET    /export                 PUT    /overrides/{scene}
DELETE /skins/{name}          GET    /schema                 DELETE /overrides/{scene}
GET    /skins/{name}          PUT    /skins/{name}           GET    /categories
POST   /skins/duplicate       POST   /categories             DELETE /categories/{cat_id}
GET    /packs                 POST   /packs/export           POST   /packs/import
DELETE /packs/{slug}          POST   /trash/purge              PATCH  /categories/{cat_id}
POST   /skins/{name}/revert   PUT    /categories/order         GET    /pending
POST   /pending/ack
```

The pane works **with no backend at all**: applying, previewing and browsing
are local. Import, export, rename, delete, duplicate, the skin editor
(`PUT /skins/{name}`), categories, packs and overrides need
the backend; the UI says so rather than claiming a sync that did not happen.
Pending delivery and revert need the backend routes, even though local apply,
preview and browsing do not. The route semantics, including orphan and
force-delete rules, are in
`docs/SPEC.md` §"Backend contract".

**Storage it owns.**

- `<HERMES_HOME>/skins/*.yaml` — the backend's skin files, resolved by
  `_skins_dir()` per request (`chroma/dashboard/plugin_api.py`). This is the
  **runtime** gateway directory, not this repository's retired v1 `skins/`
  table; the build reads `skins-v2/` only.
- `<HERMES_HOME>/skins/.chroma/` — the provenance index (`_index_path()`),
  overrides, categories and packs records, `_trash/` (`_trash_dir()`),
  `_originals/` (first-edit snapshots) and `pending.json` (deliveries keyed by
  profile).
  Deletion *moves* a skin to the trash; only `POST /trash/purge` unlinks, at a
  30-day retention by default (`TRASH_RETENTION_DAYS`).
- **Ten plugin-owned storage keys**, all `chroma-*`, written through the host's
  `ctx.storage` (`hermes.plugin.chroma.*`) with a `chroma-*` localStorage shim
  where no store is available (`synchronousStore`, `storeRead`, `storeWrite` in
  `desktop/plugin.template.js`):

  | Key | What it holds |
  |---|---|
  | `chroma-imported-themes-v1` | themes Chroma imported |
  | `chroma-imported-seeded-v1` | one-shot seed marker |
  | `chroma-overrides-v1` | synchronous boot mirror of backend overrides |
  | `chroma-appearance-v1` | last applied theme/mode per profile — Chroma's own record |
  | `chroma-apply-scope-v1` | per-profile apply scope |
  | `chroma-card-shape-v1` | gallery card shape |
  | `chroma-card-size-v1` | gallery card size |
  | `chroma-group-mode-v1` | grouping lens |
  | `chroma-favorites-v1` | starred skins |
  | `chroma-packs-v1` | enabled theme packs |

  Verify the inventory with:
  `grep -nE "^const (CHROMA_THEMES|CHROMA_SEEDED|OVERRIDES_MIRROR|CHROMA_APPEARANCE|APPLY_SCOPE|CARD_SHAPE|CARD_SIZE|GROUP_MODE|FAVORITES|PACKS)_KEY" chroma/desktop/plugin.template.js`

Pending delivery is `<skins>/.chroma/pending.json`, a sidecar record; it is NOT
one of the ten renderer keys.

**No writes to the app's keys.** There are no `hermes-boot-*` keys anywhere in
the renderer, and no `localStorage.setItem` targeting a `hermes-desktop-*`
key. The only access to app-owned keys is a **read**:
`hermes-desktop-user-themes-v1` is read once to seed Chroma's own store behind
the `chroma-imported-seeded-v1` marker and never written back
(`readLegacyAppThemes`, `readStoredThemes`); `hermes-desktop-theme-v2`,
`-mode-v1` and the per-profile keys are read only as a fallback when Chroma has
no saved value and are never written (`readAppearance`). The provider persists
the active skin itself when `setTheme` runs. The upstream SDK-gap request is
filed as `NousResearch/hermes-agent#156281`
(`docs/REVIEWS/UPSTREAM-ISSUE-DRAFT.md:9`).

**One host config write.** `host.request('config.set', { key: 'skin', … })`
broadcasts the chosen skin to the CLI and connected Desktops. It is a host RPC,
not a localStorage key. The renderer listens for `skin.changed` and for
`plugin.chroma.skins.changed`; the agent half emits the latter with
`ctx.emit_to_session` after writing the pending record.

### Agent-authored skins and delivery (2.12.0)

`chroma_theme` writes a skin, index entry and transports; `chroma_gallery`
lists, applies and reverts (delete refused). A call writes the pending
record keyed by profile before emitting `plugin.chroma.skins.changed`; the
emit's boolean is a socket ack, never an apply, so tools report
`applied: false`. The pane drains pending on mount, acks only after a paint
that did not fail, and leaves an unseen mark on a live delivery until the
user looks at it (card badge, plus header indicator off screen).
`POST /skins/{name}/revert` restores the first-edit snapshot and
re-registers the restored identity; the editor gates Revert on
`source == 'agent'` and disables it with a visible reason on a 404 snapshot.

## 3. Network behaviour

Three kinds of traffic, and exactly one leaves the machine:

1. **`config.set { key: "skin" }` through the host** — the gateway broadcast.
   The request goes through the host SDK, not through any socket we open
   (`host.request` in `desktop/plugin.template.js`).
2. **Backend calls via `ctx.rest`** — only when the dashboard is mounted;
   localhost, routed to the `/api/plugins/chroma/` router in §2.
3. **External HTTPS: the TweakCN import.** `fetch` appears exactly once in the
   template (`fetchTweakcnDocument`), reached only when the user pastes a
   TweakCN preset name or URL into the import box. `tweakcnUrl()` accepts only
   a bare slug or an `https://tweakcn.com/…` / `https://www.tweakcn.com/…` page
   URL, refuses every other host, every other scheme, a userinfo part and a
   malformed URL, and **rebuilds** `https://tweakcn.com/r/themes/<slug>.json`
   from the slug (`TWEAKCN_BASE`). No credential, cookie or authorisation
   header is sent; the answer is size-checked (1 MiB), parsed as JSON and never
   evaluated as code.

Tool deliveries add a local session event through the host's
`ctx.emit_to_session`; it opens no socket of its own and adds no network path
beyond the three kinds above.

No other external request exists. There is no update check and no analytics:
`rg -n "(telemetry|analytics|updates)" chroma/desktop/plugin.template.js`
matches comments about the storage mirror, not network code.

## 4. Data access

Both halves touch only the paths and keys in §2: the skin tree under
`HERMES_HOME` (`_home()` in `chroma/dashboard/plugin_api.py`, resolved per
request) and `chroma-*` storage through `ctx.storage` / its localStorage shim.
No `hermes-boot-*` key is read or written; no `hermes-desktop-*` key is written.

The negative claim, from an audit of every host-API call the build makes: the
only `ctx.` surface is `register`, `rest` and `storage`; the only `host.`
methods are `request('config.set')`, `onEvent('skin.changed')` and
`onEvent('plugin.chroma.skins.changed')`, `navigate`, `notify` and the
read-only state atoms `host.state.profile` / `host.state.gateway` (audit
commands in §2). The agent half adds `ctx.register_tool`, `ctx.register_skill`
and `ctx.emit_to_session`; it opens no socket of its own. Neither half calls a chat,
credential or telemetry API. What the SDK injects into the render context at
runtime — and what `host.notify`/`host.navigate` do — is host-side code this
repo does not compile, so exposure to data the plugin never asks for is:

UNVERIFIED: at runtime, that the SDK itself grants Chromium nothing beyond the
handlers named above. The audit covers our code's calls; it cannot cover the
host's own memory.

## 5. Host-markup coupling

The pane draws only its own surface: it does not select core UI by
`[data-slot]`, `[data-tree-*]` or `closest()`, and it does not patch a core
object or method. The provider paints the root theme protocol; Chroma hands it
a name and a mode. What remains coupled is the plugin's **own** markup: its
class list assumes the host's compiled Tailwind build still contains every
utility we name. A utility the host's own sources never use has no rule and
silently falls back to the browser default (`scripts/check-host-classes.py`).
The watcher checks every class in `chroma/desktop/plugin.js` against the
Desktop app's compiled stylesheet; exit 1 is a ship-stopper, and anything
constraining layout must be an inline style, which no host rebuild can drop.

## 6. What it does NOT do

- **Two agent tools, no hooks or middleware.** `chroma/__init__.py` registers
  exactly `chroma_theme` and `chroma_gallery` with keyword-only
  `ctx.register_tool` calls and the `chroma-design` skill with
  `ctx.register_skill`; `chroma_ping` was removed in 2.12.0. Neither half
  registers a hook or middleware. The five Desktop areas in §2 are unchanged.
- **No hand-painted appearance.** No CSS custom property, root attribute,
  native-chrome hook or boot hint is written by Chroma. The provider owns all
  of it (`handThemeToProvider` in `desktop/plugin.template.js`).
- **No writes to app-owned storage.** No `hermes-desktop-*` or `hermes-boot-*`
  key is written; those keys are read only as a seed/fallback (§2).
- **No background processes** beyond the optional in-process FastAPI router —
  the backend declares an `APIRouter`, never a daemon or thread of its own;
  skin writes are synchronous on request.
- **No telemetry, no analytics**, no credential store read, no browser profile
  read, no shell or child process started by the plugin. The repository ships
  optional install helper scripts a user may run deliberately.
- **No auto-update**: nothing in the repo fetches a newer version of itself.
  Updates arrive through a catalog re-pin (`docs/CATALOG-SUBMISSION.md`, rule 3).
- Built with **significant AI assistance**; the maintainer is a hobby coder.

## 7. Compatibility

`requires_hermes: ">=0.22.2"` (`chroma/plugin.yaml`, catalog entry) is a
source-level compatibility floor: the SDK seams Chroma uses — `THEMES_AREA`,
`host.onEvent`, `useTheme().setTheme/setMode`, `previewTheme` /
`clearThemePreview` and plugin `ctx.storage` / `ctx.rest` — are present in
Desktop 0.22.2 source (`apps/desktop/src/sdk/index.ts`,
`apps/desktop/src/themes/context.tsx`, `apps/desktop/src/plugins/kanban/plugin.tsx`
at host tag `v0.22.2`), and its installer accepts `#subdir` and
`tree/main/chroma` identifiers (`hermes_cli/plugins_cmd.py` at the same tag).
This is source verification, not a hand-walk.

| Platform | Coverage | Evidence |
|----------|----------|----------|
| Windows | CI tests | `.github/workflows/ci.yml` |
| macOS | CI tests | `.github/workflows/ci.yml` |
| Linux | CI tests | `.github/workflows/ci.yml` |

UNVERIFIED: no Desktop hand-walk record exists in this repository for any
platform; the CI matrix covers tests, not rendering on a live desktop.
