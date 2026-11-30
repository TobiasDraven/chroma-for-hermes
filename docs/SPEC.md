# SPEC — Chroma for Hermes

## What this is

A Hermes Desktop plugin that browses, imports and manages Hermes skins, and can
mint real gateway skins so the CLI and every connected Desktop follow a change.
A hard fork of "Hermes Theme Picker" by Joshua Timothy (`jdtimothy/hermes-theme-picker`,
MIT) — see `THIRD_PARTY_NOTICES.md`.

Manifest: name `chroma`, release version **2.12.0**. `python
scripts/check-package.py` requires `VERSION`, `chroma/plugin.yaml`,
`chroma/dashboard/manifest.json` and both build stamps to agree at the pinned
commit. The `chroma/` subdirectory of the repo root is the plugin package.

## Surfaces it registers

Five Desktop registrations, plus two agent tools and one agent skill in the agent
half. The five Desktop sites are asserted by `tests/surfaces-regression.test.mjs`
(a past restructure removed several while every other test stayed green); the
tool registrations are pinned by `tests/test_store_seams.py`:

| Surface | Registration | Data |
|:--|:--|:--|
| Theme catalog | `THEMES_AREA` | one Desktop theme per skin; the catalogue and transport counts come from `python scripts/regenerate.py`'s census, not a hard-coded number here |
| Full-page picker | `ROUTES_AREA` | path `/chroma` |
| Sidebar entry | `SIDEBAR_NAV_AREA` | path `/chroma` |
| Command palette | `PALETTE_AREA` | command id `chroma.open` |
| Status-bar chip | `STATUSBAR_AREAS.right` | renders the active skin |

Gateway sync is **not** a sixth registration: it is what a pick does with the
surfaces above — `host.request('config.set', { key: 'skin', … })` pushes the
chosen skin to the gateway. The same guard file asserts that call, the
ThemeProvider handoff and the app-owned storage keys are still in the build.

## Features

| Id | Feature | State |
|:--|:--|:--|
| N | Provenance index + `GET /skins` | shipped |
| F1 | Delete and rename an owned skin | shipped (backend + UI) |
| F2 | Badge marking which skins the CLI can use | shipped |
| F3 | Export one skin, or all as a bundle | shipped |
| F4 | Import TweakCN, CSS, Windows Terminal, Base16/24, VS Code | shipped (iTerm2 refused; deferred) |
| F5 | Per-profile apply scope (local vs everywhere) | shipped, one limitation recorded |
| F6 | Square-card picker gallery | shipped, revised in the field |
| F7 | Sort and group by main hue | shipped, differently — twelve measured colour families, not hue buckets, and three lenses (skin, colour family, theme pack) — see `docs/PLANS/CHROMA-ROADMAP.md` |
| F8 | Adjust a skin's tint, value and brightness | open |
| F9 | Interoperate with the official accent-picker plugin | open |
| P0 | Picker shipped dead (missing React hook imports) | fixed |
| A1 | Agent-authored skins (`chroma_theme`, `chroma_gallery`) | shipped in 2.12.0; `chroma_ping` removed |
| A2 | Pending delivery, event ack and first-edit Revert | shipped in 2.12.0 |

## Backend contract

`chroma/dashboard/plugin_api.py` exposes an `APIRouter` mounted by the host at
`/api/plugins/chroma/`. All responses are JSON, because JSON REST is the only
channel the pane has back to the backend.

Twenty-five routes, all JSON, mounted by the host at `/api/plugins/chroma/`
(verify with `grep -c '@router\.' chroma/dashboard/plugin_api.py`):

| Route | Semantics |
|:--|:--|
| `GET /skins` | every owned skin with its provenance and both palettes, plus top-level YAML with no record, marked `unindexed`; index entries whose file vanished are marked `missing` |
| `POST /import` | atomic write; slug-only names; 409 on a core Desktop theme name or an owned name that already exists; file is written before its index entry |
| `DELETE /skins/{name}` | refuses the active skin (409); moves the file and its per-mode transports to `_trash/`, never unlinks; drops the index entry. An **unindexed** file needs `force=true` (otherwise 409 — no record means Chroma cannot tell its own file from a hand-written one). A stale record with no file is dropped and reports `deleted: false` |
| `POST /skins/rename` | one lock over file, identity fields and index; 400 if unchanged, 404 if the file is gone, 409 if the target exists; a failed index write rolls back both halves; returns `wasActive` so the pane can repair the gateway name |
| `GET /export?name=` | one owned skin as YAML; no name → a bundle of all indexed files plus the index and an `unreadable` list, so one bad file cannot block the rest. YAML is byte-for-byte what the importer writes |
| `GET /schema` | the editor's source of truth: seven role groups, 43 roles and 43 `paletteKeys`, two fonts, the twelve built-in category ids and the caps — built in `get_schema()` from `EDITABLE_ROLES`, `EDITABLE_SKIN_KEYS`, `TYPOGRAPHY_KEYS`, `BUILTIN_CATEGORY_IDS`, not a copy in the pane |
| `GET /skins/{name}` | one owned skin's both palettes and typography; an unowned or unknown name is 404 |
| `PUT /skins/{name}` | rewrite a USER skin from a skin-keyed palette (a separate writer from the importer); built-in names are refused with a helpful 409; the category lives on the index record, never in YAML |
| `GET /overrides` | read-only list of override records so the pane can mark edited scenes |
| `PUT /overrides/{scene}` | a RECORD, not a mutation of authored files; re-mints gateway transports from the effective palette, but a typography-only edit mints nothing; a failed mint rolls the record back |
| `DELETE /overrides/{scene}` | drops one record and restores the authored transport skins; per-scene only |
| `GET /categories` | the user's own categories plus the twelve built-in ids; an unreadable store reads as empty |
| `POST /categories` | creates a user category; named 400/409 for an unsafe id, empty title, built-in id and duplicate id |
| `DELETE /categories/{cat_id}` | deletes a record only; no skin file or index entry is touched, so skins fall back to their measured shelf; built-ins are refused |
| `PATCH /categories/{cat_id}` | title only; 400 for an empty title or an unknown field, 409 for a built-in id, 404 for an unknown id. The stored id never changes, so every skin assignment keeps its key |
| `PUT /categories/order` | body `{ids: [...]}`, the complete user list; 409 for a built-in, 400 with the ids named for a missing, unknown or duplicate id. Ids resolve exact-first, so a stored id `_slugify` would rewrite stays reachable. Rewrites `order` densely |
| `POST /skins/duplicate` | forks a scene's effective palette into a first-class skin; a taken name resolves to `<base>-2` … `<base>-50` **inside the index lock**, never a 409; a failed index write unlinks the new file and its transports so nothing is orphaned |
| `GET /packs` | pack records with member counts and a `missing` list; an unreadable record is reported, not fatal |
| `POST /packs/export` | gathers members' current palettes into one versioned bundle and writes the pack record |
| `POST /packs/import` | `dryRun` classifies every skin `new` / `identical` / `collides` with the resolved name; confirm imports the whole bundle in one lock and rolls back a partial write |
| `DELETE /packs/{slug}?withSkins=` | record only by default; `withSkins=true` trashes **owned** members through the same trash path and restores them if the index write fails |
| `POST /trash/purge?retention_days=` | unlinks trashed files older than the retention (default `TRASH_RETENTION_DAYS = 30`); negative retention is a 400 |
| `POST /skins/{name}/revert` | restores the first-edit snapshot in `.chroma/_originals/` and re-registers its label/category; 404 `no snapshot` when none exists |
| `GET /pending` | this profile's pending delivery record (`acked` included), not an array, plus a `corrupt` flag |
| `POST /pending/ack` | body `{profile, name}`; idempotent 200 when already acked, 404 for a name that is not pending; the pane acks only after a non-failing paint |

Route order is load-bearing only for static POST subpaths: `POST
/skins/rename` stays above every `/skins/{name}` route so a future `POST
/skins/{name}` cannot shadow it. `POST /skins/{name}/revert` is a two-segment dynamic
path with a static suffix, so it cannot shadow the static `POST
/skins/rename`; `POST /skins/duplicate` is also a static
literal; the dynamic `/skins/{name}` pair uses GET/PUT, so method matching keeps
them distinct. `PUT /categories/order` is also a static literal; the dynamic
`/categories/{cat_id}` pair uses PATCH/DELETE, so method matching keeps them
distinct. `GET /pending` and `POST /pending/ack` are static literals.

### Agent tools and delivery (2.12.0)

`chroma_theme` writes a skin from seeds and optional name/category, derives
the token set, updates the index and re-registers the label. `chroma_gallery`
offers `list` / `categories` / `apply` / `revert`; `delete` is refused by
design. Both tools are registered keyword-only in `chroma/__init__.py`, and
the `chroma-design` skill is registered alongside them. A tool call writes
`.chroma/pending.json`, emits `plugin.chroma.skins.changed`, and reports
`applied: false` — the pane's ack is the only apply proof. The pane drains
pending on mount, acks only after a paint that did not fail (a refused paint
stays pending), and leaves an unseen mark on a live delivery until the user
looks at it (card badge plus header indicator off screen). The editor offers
Revert only for `source == 'agent'`; a missing snapshot disables it with a
visible reason. Pending is a sidecar record, not a renderer state key.

Each registration passes its schema in the shape the host reads —
`{name, description, parameters}` — because the arguments come from
`schema["parameters"]` (`tools/registry.py`) and the sanitizer substitutes `{}`
for a missing one (`tools/schema_sanitizer.py`). A bare parameters object passes
every test here and still reaches the model as a tool that takes no arguments.

### Display-string limits (2.11.2)

Every display string that reaches a write is bounded, refused by name, before
anything is written: `MAX_TITLE_CHARS = 80` for a category `title` and a skin
`label`, `MAX_DESCRIPTION_CHARS = 600` for a skin `description`. The routes that
refuse over the limit are `POST /categories`, `PATCH /categories/{cat_id}`,
`PUT /skins/{name}`, `POST /import`, `POST /skins/duplicate`, and both bundle
paths — a bundle's skin labels, descriptions and category titles fail the dry run
exactly as they would fail the import, so nothing lands half-checked.

The server refuses; it never truncates. A truncated label would show the user a
name they never chose.

### Category lifecycle (2.11.0 shipped)

All five category routes are shipped (table above), plus the `category` field on
`PUT /skins/{name}` that files a skin under a user category. A create takes a
title and slugifies an omitted id. Name each refusal: 400 for an unsafe id or an
empty title, 409 for a built-in or a duplicate id. A rename changes the title
only; never move the id, because every skin assignment holds that key. Delete
removes only the sidecar record. No skin file or index entry is touched, and
assigned skins fall back to their measured shelf. Built-in ids refuse rename,
reorder and delete with 409.

`PUT /categories/order` takes the complete list of user ids, not a patch. Every
id must be a known user category, exactly once. Refuse a built-in with 409.
Refuse a partial, unknown or duplicate list with 400, and name the ids: the
missing ids, the unknown ids or the repeated id. Resolve ids exact-first, so a
stored id that `_slugify` would rewrite stays reachable.

One owner, `_assign_dense_category_order`, densifies `order` after create,
delete, reorder and pack import. It writes `len(BUILTIN_CATEGORY_IDS) + i`
across the whole saved list, so no two records share an order. A title rename
keeps every skin assignment. A pack import reports a differing title in
`category_conflicts` (`{id, kept, offered}`) in both the dry run and the confirm
response; it never retitles a category the user has. Titles that differ only by
Unicode normalisation do not conflict. Request and response shapes, refusals and
acceptance lines are fixed in `docs/PLANS/PLAN-V2.2-CODE-REVIEW-CAMPAIGN.md`
§"Stage 3".

## Skin specification

A skin is one file in `skins-v2/`. `schema_version` describes the file format;
`design_spec` describes how much of the skin was decided.

- `design_spec: v1` — a hand-authored 43-key palette, grandfathered. All 94
  shipped skins carry this.
- `design_spec: v2` — **ten named surfaces plus two fonts**. The remaining 33 keys
  derive by the rules in `docs/THEME-PACK-CREATION.md` §5, or are overridden with a
  written reason.

The contract, the 43-key surface map, the colour science and the build recipe live in
**`docs/THEME-PACK-CREATION.md`**. `python scripts/check-packs.py` enforces it;
`tests/test_skin_contract.py` proves the gate rejects a v2 skin that omits a surface.

## Import

One paste box, and the format is sniffed from the text — the user does not pick a
format. Accepted: a TweakCN preset name or URL, CSS with a `:root { … }` block
(shadcn and TweakCN CSS both work), a Windows Terminal scheme or a whole
`settings.json`, Base16/Base24 YAML (legacy flat and Tinted 0.11 nested), VS Code
colour theme JSON (comments and trailing commas tolerated). An XML plist is
refused BY NAME as iTerm2, rather than failing with a generic parse error.

## Storage keys

The renderer writes **ten `chroma-*` keys and nothing else** — through the
host's `ctx.storage` (`hermes.plugin.chroma.*`) when it offers a synchronous
store, with a `chroma-*` localStorage shim otherwise (`synchronousStore`,
`storeRead`, `storeWrite` in `chroma/desktop/plugin.template.js`):

`chroma-imported-themes-v1` (Chroma's imported themes),
`chroma-imported-seeded-v1` (one-shot seed marker),
`chroma-overrides-v1` (boot mirror of the backend override store),
`chroma-appearance-v1` (Chroma's own last-applied theme/mode per profile),
`chroma-apply-scope-v1`, `chroma-card-shape-v1`, `chroma-card-size-v1`,
`chroma-group-mode-v1`, `chroma-favorites-v1` and `chroma-packs-v1`.

**No `hermes-desktop-*` or `hermes-boot-*` key is written.** Since 2.10.0 the
provider persists the active skin and paints the root tokens, native chrome and
boot hints. Chroma only *reads* app-owned keys as a seed:
`hermes-desktop-user-themes-v1` once, behind the seeded marker
(`readLegacyAppThemes`, `readStoredThemes`), and `hermes-desktop-theme-v2`,
`-mode-v1` and the per-profile keys as a fallback when Chroma has no saved
value (`readAppearance`). The SDK-gap request is
`NousResearch/hermes-agent#156281`. The only other host write is the gateway
RPC `host.request('config.set', { key: 'skin', … })`. Full evidence:
`docs/DISCLOSURE.md`.

## Non-goals

- A community theme marketplace — hosting, moderation and trust are a project of
  their own.
- Time-of-day automatic switching.
- Owning the app's appearance state. Every difficult bug in this project came
  from the plugin trying to own state the ThemeProvider owns. Chroma hands the
  switch to the provider through the SDK's `setTheme`/`setMode` (or
  `requestTheme` outside React) and previews with `previewTheme` /
  `clearThemePreview`. It writes no root token, native-chrome hook, boot hint
  or app-owned storage key, and it does not query or restyle the app's markup.

## Acceptance

A change is done when all of these are green. `rigour check --ci` is *not* in
this list: it is red on accepted, documented debt (see `docs/RELEASE-2.6.0.md`),
and a gate that everyone knows is red stops being a gate.

```bash
python scripts/regenerate.py                     # after any template edit
node --test tests/*.test.mjs                    # node suites
<venv>/python.exe -m pytest tests/ -q            # all three Python suites (CI runs this)
hermes plugins validate chroma                        # plugin admission gate (local only)
python scripts/check-package.py                  # package contract (CI runs this too)
python scripts/check-packs.py                    # catalogue contract
```
