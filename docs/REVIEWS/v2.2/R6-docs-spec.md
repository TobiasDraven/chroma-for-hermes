# R6 — Documentation / spec conformance (read-only)

**Verdict: REQUEST CHANGES** — 11 findings (3 HIGH, 4 MEDIUM, 4 LOW).
**Reviewed at:** `159d177` as briefed. A parallel lane later committed `0cd809d`; the diff touches only `docs/TASKS.md` and `docs/REVIEWS/v2.2/00-baseline.md`, so no code evidence in this report changed.
**Method:** every prose claim below was checked against the code or a command actually run at the pinned tree. Commands were run from `C:/DEV/hermes-theme-picker` with no edits, no regeneration and no git writes.
**Scope notes:** `docs/CHROMA-PACKS.md` does not exist; the nearest file is `docs/PLANS/CHROMA-PACKS.md` (self-labelled SUPERSEDED at its lines 3-5), which is where the flagged category claim lives. `plugin-catalog/chroma.yaml` does not exist; only `docs/catalog/chroma.yaml` does. `docs/ARCHITECTURE.md` exists but self-labels HISTORICAL at lines 3-8 and agrees with `AGENTS.md:66-67`, so it is not treated as a current claim.

## Mismatch table

| # | Claim (short) | Where written | What the code / measurement does | Evidence |
|:--|:--|:--|:--|:--|
| 1 | `hermes plugins validate .` is the gate | `AGENTS.md:172`, `DELEGATEDAGENTS.md:177` | Package is `chroma/`; root has no `plugin.yaml`. Command exits 1. Correct form is `hermes plugins validate chroma` (exit 0) | `chroma/plugin.yaml:34`; no root `plugin.yaml`; run output below; `README.md:157`, `docs/SPEC.md:159` |
| 2 | Catalog entry is 2.10.2 with no app-key writes | `docs/catalog/chroma.yaml:4,19-20,35`; `docs/CATALOG-SUBMISSION.md:3-11,57-61,86-90` | SHA `494770b…` resolves to VERSION/plugin version **2.9.1** and writes `hermes-boot-*` / `hermes-desktop-theme-v2` / `-mode-v1`. HEAD writes none | `git show 494770b:VERSION` → `2.9.1`; `git show 494770b:chroma/desktop/plugin.template.js:2184-2185,2367-2368`; current `chroma/desktop/plugin.template.js:1265` (only `chroma-*` keys) |
| 3 | App-owned `hermes-boot-*` cache **must be written** | `AGENTS.md:86-91`, `DELEGATEDAGENTS.md:91-96`, `docs/DECISIONS.md:87-96` | No `hermes-boot-*` string exists in the renderer; app keys are read-only constants | `chroma/desktop/plugin.template.js:84,98-101,1284-1305,2546-2575`; `grep -n hermes-boot chroma/desktop/plugin.template.js` → no matches |
| 4 | A skin's category can never be user-edited; its pack can | `docs/PLANS/CHROMA-PACKS.md:25` | User categories are created/deleted, and a skin can be re-filed; packs have no edit route (only enable/disable) | `chroma/dashboard/plugin_api.py:2268,2286,2323,1867`; `chroma/desktop/plugin.template.js:4570,5229,6288-6352,6790-6802` |
| 5 | JS suite is 303/303 | `README.md:12,161`; `docs/CATALOG-SUBMISSION.md:249` | 315 tests, 315 pass, 0 fail at HEAD | `"/c/Program Files/nodejs/node" --test tests/*.test.mjs` → `ℹ tests 315 / ℹ pass 315 / ℹ fail 0` (exit 0) |
| 6 | ARCH paths are repo paths; `gateway-skins/` is bundled into the package | `docs/ARCH.md:7-16,21-22` | Files live under `chroma/`; the 15-file shipped package has no `gateway-skins/` tree | `git ls-tree -r --name-only HEAD chroma/`; `chroma/README.md:343-346`; `python scripts/check-package.py` → `15 package files` |
| 7 | Catalog: "no network calls beyond the import above"; only `tweakcn.com` accepted | `docs/catalog/chroma.yaml:15,25-26` | `ctx.rest` backend calls happen on browse/edit/import; `www.tweakcn.com` is also accepted as input | `chroma/desktop/plugin.template.js:55,1755,6897,1387-1622`; `:1060`; `docs/DISCLOSURE.md:130-145` |
| 8 | Draft entry in the doc describes the shipped entry | `docs/CATALOG-SUBMISSION.md:35-55,83-90` | Shipped YAML adds `title`, `docs_url`, `image`, `screenshots`, `platforms`, longer description; `image` is 1200x600 (2:1), not the 2.22:1 hero | `docs/catalog/chroma.yaml:5,34-41`; PNG header read: `catalog-banner.png` 1200x600, `chroma-banner.png` 1536x693 |
| 9 | Code line anchors `:240-241`, `:291-292`, `:69-73` | `chroma/README.md:81-84`; `docs/CATALOG-SUBMISSION.md:112`; `AGENTS.md:88`, `DELEGATEDAGENTS.md:93` | Imports are at `:378-379`; key constants at `:84-105`; the cited `:69-73` is BUILD_STAMP/import area | `chroma/dashboard/plugin_api.py:378-379`; `chroma/desktop/plugin.template.js:68,84-105` |
| 10 | App-owned keys are read only as a one-shot seed | `README.md:96-98` | `hermes-desktop-user-themes-v1` is one-shot, but appearance keys are a live fallback whenever Chroma's own map has no record | `chroma/desktop/plugin.template.js:1284-1322` vs `:2552-2575`; `docs/SPEC.md:126-132`, `docs/DISCLOSURE.md:114-119` |
| 11 | 0.22.2 floor was "walked by hand", citing rule 14 | `docs/DISCLOSURE.md:207-213` | Rule 14 records metadata agreement, not a hand-walk; host seams do exist at v0.22.2, so the floor itself is sound | `docs/CATALOG-SUBMISSION.md:116`; `git show v0.22.2:apps/desktop/src/sdk/index.ts:1466-1468,2047-2053`; `git show v0.22.2:hermes_cli/plugins_cmd.py:311-326` |

## Findings

### 1. HIGH — Documented gate command cannot run from the repository root

`AGENTS.md:172` and its twin `DELEGATEDAGENTS.md:177` tell every agent to run `hermes plugins validate .`. The package lives in `chroma/` (`chroma/plugin.yaml:34`, `AGENTS.md:44`, `DELEGATEDAGENTS.md:49`); there is no root `plugin.yaml`. Measured:

```text
$ cd C:/DEV/hermes-theme-picker && hermes plugins validate .
✗ manifest — no plugin.yaml (or portable plugin.json) in the plugin directory
Validation failed.
EXIT=1

$ hermes plugins validate chroma
... Validation passed. EXIT=0
```

This is the binding contract's own gate list, so a compliant agent gets a false failure and may conclude the package is broken. `README.md:157` and `docs/SPEC.md:159` already use the working form. **Both gate lists must say `hermes plugins validate chroma`.** No other command in the scope docs was found un-runnable: system-node `--check` (`AGENTS.md:29`) exits 0, `check-package.py`/`check-packs.py` exit 0, and the host `hermes` CLI is installed.

### 2. HIGH — Catalog entry is pinned to a 2.9.1 tree that contradicts its own disclosure

`docs/catalog/chroma.yaml:4` pins `494770ba8beebaa82bb26ba28199ef70bd96b432`; line 35 labels the entry `version: "2.10.2"`, and lines 19-20 promise no `hermes-desktop-*` / `hermes-boot-*` writes. `docs/CATALOG-SUBMISSION.md:3-8` itself says that pin is historical, that submission now targets 2.10.2, and that "the catalog SHA must describe the tree the reviewer will fetch"; lines 57-61 call the YAML `sha` a placeholder. The shipped YAML is **not** a placeholder — it carries the old PR pin. At that pin:

```text
git show 494770b:VERSION                       → 2.9.1
git show 494770b:chroma/plugin.yaml            → version: "2.9.1"
git show 494770b:chroma/desktop/plugin.template.js:2184-2185
    window.localStorage.setItem('hermes-boot-background', chromeBg)
    window.localStorage.setItem('hermes-boot-color-scheme', rendered)
:2367-2368 → localStorage.setItem(SKIN_KEY, themeName); setItem(MODE_KEY, mode)
```

At HEAD the renderer has no `hermes-boot` string and writes only `chroma-*` keys (`chroma/desktop/plugin.template.js:1265`; `docs/DISCLOSURE.md:112-126`). A reviewer fetching the pin therefore gets a different plugin from the one described — including exactly the app-key writes the entry says are absent. HIGH by user impact: wrong version metadata and wrong security disclosure at install time. Re-pin to the submitted commit before PR, and keep the version label and disclosure true at that SHA.

### 3. HIGH — Binding contract still mandates the retired app-key/boot-key writes

`AGENTS.md:86-91` ("Two classes of localStorage key may be written… the `hermes-boot-*` boot hints… The boot cache in particular MUST be written") and `DELEGATEDAGENTS.md:91-96` repeat the pre-2.10.0 rule, citing `plugin.template.js:69-73`. `docs/DECISIONS.md:87-96` states the same decision without a supersession marker. The code has not written those keys since 2.10.0:

- `chroma/desktop/plugin.template.js:84,98-101` declare the app keys as legacy **read** sources; `:1284-1305` seeds Chroma's own store once behind `chroma-imported-seeded-v1`; `:2552-2575` falls back to app keys when Chroma's own map has no record.
- `grep -n hermes-boot chroma/desktop/plugin.template.js` → no matches; no `localStorage.setItem` targets `SKIN_KEY`, `MODE_KEY`, `PROFILE_*` or `LEGACY_APP_THEMES_KEY`.
- `docs/SPEC.md:126-135`, `docs/ARCH.md:70-81`, `docs/DISCLOSURE.md:112-126` and `chroma/README.md:288-294` all describe the current read-only behavior.

An agent following the "binding" file would reintroduce writes that the provider owns and that the catalog entry explicitly disclaims. The cited line range `:69-73` is the BUILD_STAMP/import area, not key writes; update the text and the anchor.

### 4. MEDIUM — Category/pack editability is inverted in the packs plan

`docs/PLANS/CHROMA-PACKS.md:25` says "A skin's category can never be edited by a user; its pack can." The shipped backend has `GET/POST/DELETE /categories` (`chroma/dashboard/plugin_api.py:2268,2286,2323`), accepts a `category` field on `PUT /skins/{name}` (`:1867`), and the pane exposes a create/delete/assign flow (`CategoryModal` at `chroma/desktop/plugin.template.js:4570`, `CategoryList` at `:5229`, handlers at `:6288-6352`, modal mount at `:6790-6802`). Packs have no edit route; the pane only toggles enabled packs (`chroma/README.md:40-42`; `scripts/packs.json` is the generator's curated table).

Nuance: the twelve **measured** shelves are still computed (`sceneCategory()` at `:2920`, `THEME_CATEGORIES` at `:118`) and are never written to YAML; what changed is that a user can create shelves and file a skin under one. Lines 178-179 of that plan say a skin's **pack** is not editable in the editor — that half is still true and is not a finding. The brief's path `docs/CHROMA-PACKS.md` does not exist. Severity is MEDIUM because the plan is self-labelled superseded, but it remains in the repo and states a capability exactly backwards.

### 5. MEDIUM — Stale JS test count used as release evidence

`README.md:12` badge and `:161`, plus the PR draft at `docs/CATALOG-SUBMISSION.md:249`, claim 303/303 JS tests. Measured at this tree with the documented system node: `tests 315`, `pass 315`, `fail 0`, exit 0 (30.4 s). The catalog doc itself warns at `:250-252` and `:262-265` not to carry an older count into the PR. Either record 315 at the pinned commit or state the count only as measured at pin time.

### 6. MEDIUM — `docs/ARCH.md` gives package-relative paths as if they were repo paths and misstates what ships

`docs/ARCH.md:7-16` lists `desktop/plugin.template.js`, `desktop/plugin.js`, `dashboard/plugin_api.py`, `install/`, etc. with no `chroma/` prefix; none of those paths exist at the repo root. The shipped package is the 15-file `chroma/` tree (`python scripts/check-package.py` → `OK: package contract holds at 2.10.2 (94 skins, 15 package files…)`). Line 10 additionally calls `gateway-skins/` "skin YAML bundled into the package"; `git ls-tree -r --name-only HEAD chroma/` contains no `gateway-skins/` files, and `chroma/README.md:343-346` says the generated transports are never shipped (they are installed by `chroma/install/install-gateway-skins.sh`). `AGENTS.md:44-60` and `DELEGATEDAGENTS.md:49-65` use the correct prefixes. Add a package-relative note or prefix the paths, and correct the bundling claim.

### 7. MEDIUM — Catalog disclosure overstates the "no network" negative and under-names the TweakCN host

`docs/catalog/chroma.yaml:25-26` says "no network calls beyond the import above". The renderer makes backend REST calls through `ctx.rest` (`chroma/desktop/plugin.template.js:55,1755,6897`, calls at `:1387-1622`), and the project's own `docs/DISCLOSURE.md:130-136` counts them as the second of three traffic kinds (localhost only). The same YAML line 15 says it accepts "only https on tweakcn.com and refuses every other host", but `:1060` also accepts `www.tweakcn.com` as an input host (both rebuild to `https://tweakcn.com/r/themes/<slug>.json`). The catalog rules treat an unprovable or false negative as a violation; narrow the claim to outbound traffic and name both accepted input hosts.

### 8. LOW — The catalog draft in the submission doc does not match the shipped entry

Field-by-field against `docs/CATALOG-SUBMISSION.md:35-55` and `docs/catalog/chroma.yaml`: `name`, `repo`, `subdir`, `maintainer`, `tier`, `category`, `version`, `requires_hermes`, `readme` and the four `capabilities` lists agree. Differences:

- `sha`: draft is `<the pushed tip…>`, shipped file is the historical `494770b…` (finding 2).
- `description`: draft is two sentences; shipped entry is much longer and includes the AI-assistance/hobby-coder sentence that prose `:88-90` claims is in the entry — the draft block omits it.
- Shipped-only fields: `title: Chroma` (`:5`), `docs_url` (`:34`), `image` and two `screenshots` (`:36-39`), `platforms: []` (`:41`). They are valid per the authoritative schema, but the draft does not show them.
- Prose `:83` calls the image "the 2.22:1 banner"; the actual `image:` URL is `docs/catalog-banner.png`, measured 1200x600 (2:1), while `:86-87` correctly describes that 2:1 crop and the 2.22:1 file is `chroma-banner.png` (1536x693), which the entry does not use.

### 9. LOW — Stale `file:line` anchors in prose

`chroma/README.md:81-84` cites `dashboard/plugin_api.py:240-241` for the FastAPI/pydantic imports; they are at `:378-379`. `docs/CATALOG-SUBMISSION.md:112` cites `:291-292` for the same imports. `AGENTS.md:88` / `DELEGATEDAGENTS.md:93` cite `plugin.template.js:69-73` for app-key writes (finding 3); `:69-73` is BUILD_STAMP/import area. `docs/DISCLOSURE.md:7-10` warns that line numbers are snapshots and gives audit commands, so use those symbol/commands instead of hard-coded lines.

### 10. LOW — Two small disclosure imprecisions

`README.md:96-98` says the app-owned keys are "only read as a one-shot seed for older installs". Only `hermes-desktop-user-themes-v1` is one-shot (behind `chroma-imported-seeded-v1`, `chroma/desktop/plugin.template.js:1284-1322`); `hermes-desktop-theme-v2`, `-mode-v1` and the per-profile keys are a live fallback in `readAppearance()` (`:2552-2575`) whenever Chroma's own map has no saved value — `docs/SPEC.md:128-132` and `docs/DISCLOSURE.md:114-119` say so. Separately, `docs/DISCLOSURE.md:75-77` lists the features that need the backend but omits categories and the skin editor, both of which have routes at `chroma/dashboard/plugin_api.py:2268-2323` and `:1914`.

### 11. LOW — Compatibility hand-walk claim is not supported by the cited evidence

`docs/DISCLOSURE.md:207-213` says `requires_hermes: ">=0.22.2"` is "the floor the plugin has actually proven, walked by hand on Windows 11 against Desktop 0.22.2" and cites `docs/CATALOG-SUBMISSION.md`, rule 14. Rule 14 (`:116`) requires version-loci agreement; it records no hand-walk. The floor itself is defensible: at host tag `v0.22.2` the SDK already exports `THEMES_AREA`, `host.onEvent`, `useTheme().setTheme/setMode` and `previewTheme/clearThemePreview` (`apps/desktop/src/sdk/index.ts:1466-1468,2047-2053`; `apps/desktop/src/themes/context.tsx:479-487`), plugin `ctx.storage` and `ctx.rest` are in use (`apps/desktop/src/plugins/kanban/plugin.tsx:88`), and install identifiers accept `#subdir`/`tree/main/...` (`hermes_cli/plugins_cmd.py:311-326`). Either cite the real walk evidence or downgrade the claim to "seams verified against host source at v0.22.2".

## Checked and consistent (no finding)

- **Version in prose vs `VERSION`:** `VERSION` = `2.10.2`; `chroma/plugin.yaml:35`, `chroma/dashboard/manifest.json`, both build stamps (`chroma/desktop/plugin.{js,template.js}:68`), `README.md:10`, `docs/SPEC.md:10`, `docs/CATALOG-SUBMISSION.md:47,116`, `docs/catalog/chroma.yaml:35` all say 2.10.2. Historical versions in plan/release docs are labelled as such. The version *pin* is the problem (finding 2), not the label.
- **Route count:** exactly 20 `@router.*` declarations (`chroma/dashboard/plugin_api.py:386…3364`), matching `docs/SPEC.md:56`, `docs/ARCH.md:103`, `docs/DISCLOSURE.md:62-73`.
- **Counts/catalogue:** 94 skins, 188 transports, all `design_spec: v1`, seven pack buckets including core; `check-package.py` and `check-packs.py` both exit 0. `docs/ARCH.md:25-28` census wording matches `scripts/regenerate.py:868-870`.
- **Surfaces:** five registration areas, asserted by `tests/surfaces-regression.test.mjs:65-69,173`; matches `docs/SPEC.md:17-32` and `docs/DISCLOSURE.md:25-46`.
- **Storage/capability claim at HEAD:** ten `chroma-*` keys, no app-key writes, one host config RPC, one external `fetch` (`chroma/desktop/plugin.template.js:1125`), no `register_tool`/`register_hook`/`register_middleware`; matches `README.md:81-113`, `chroma/README.md:274-321`, `docs/DISCLOSURE.md` §§2-6. The catalog's *copy* of this claim is false at its pin (finding 2).
- **`requires_hermes`:** entry and manifest both `>=0.22.2`; required seams present at host v0.22.2 (finding 11 evidence).
- **Un-runnable commands:** only the two root-level `validate .` lines (finding 1). The system-node check, both Python contract scripts, the JS glob suite and `hermes plugins validate chroma` all ran successfully.

## Files created / process notes

- Created only this report: `docs/REVIEWS/v2.2/R6-docs-spec.md`.
- No source, manifest, catalog or doc edits; no `git add`/commit; no build regeneration. Temporary test output was written outside the repo and removed.
- Parallel lanes committed `0cd809d` during the review; it changes only `docs/TASKS.md` and adds `docs/REVIEWS/v2.2/00-baseline.md`, neither of which is cited as code evidence here.
