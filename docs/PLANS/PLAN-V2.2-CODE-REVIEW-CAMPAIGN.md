# Campaign — V2.2: comprehensive code review and bug-fix pass

**Status: CLOSED — 2026-11-29, at `v2.11.2` (`9090ccf`).** Exit criteria 1-5 are met and
evidenced: every CRITICAL and HIGH fixed with a test or accepted with a written reason, the
battery green from a clean checkout (356 pytest / 345 node, contract 2.11.2, regenerate
byte-identical), no gate that cannot run, `plugins validate` plus CI green on all seven jobs
with the rigour pin reconciling 21/21, and Stage 3 acceptance holding. The one criterion no
harness can satisfy — the desktop walk — was walked by the Captain on the G15 on the same day:
nine of nine (`docs/REVIEWS/v2.2/TRIAGE.md`, "Stage 4").
**Criterion 6 is split.** Tag and push are done. The catalog re-pin is **deferred by the
Captain's order until V2.4 is fully complete and battle-tested**, so no user receives this
release before then — and the `#chroma` subdirectory URL form stays the one unproven path
until that PR exists. **Baseline:** `v2.10.2` (`c4c2382`), in the catalog at
`8c1218683f`/`47d4739923`, re-pinned to 2.10.2 at `3a3fabfeaa`, shipped in canary `v0.23.4`.
*(Corrected 2026-11-28: an earlier draft named `f84f893` as the catalog merge. That commit is
"chore: map contributor email for TobiasDraven" — nothing to do with us.)*
**Next release carrying this work:** `2.11.0` (label "V2.2").

## Why this campaign, and why now

The code is no longer only ours. Since the catalog merge, every user installs the exact
commit named in `plugin-catalog/chroma.yaml`, and a defect reaches them by re-pin. That
changes the cost of a bug: it is not "fixed on the next push", it is "fixed, reviewed,
re-pinned, released".

The v2.10.1–v2.10.2 pass proved the method works — four adversarial lanes found real
defects that our own green suite had missed (fork persistence, orphan cards, companion
transports, `purge_trash` negative days). This campaign repeats that method on purpose,
with a written scope, a baseline count, and an exit gate, instead of rediscovering the
lanes each time.

**Non-goal:** no new features, **with one exception the Captain ordered on 2026-11-28** —
category management (§Stage 3). V2.3 lets an agent create a category; a category the user
cannot rename, reorder or safely delete is the same trap as the fork he could not delete.
That exception is scoped, sequenced after the fixes, and carries its own tests. Everything
else in V2.2 changes behaviour only to correct it.

## Baseline (measure, never trust)

| Gate | Baseline at `c4c2382` |
|---|---|
| JS tests (`node --test tests/*.test.mjs`) | 315 pass |
| Python tests (`pytest tests/ -q`) | 282 passed, 4 skipped |
| `scripts/check-packs.py` | OK, 94 skins |
| `scripts/check-package.py` | OK at 2.10.2, 15 package files |
| `scripts/check-host-classes.py` | 7 sheets, 134 classes, 0 missing |
| `hermes plugins validate chroma` | PASSED |
| CI | 5 jobs pass. The `rigour` job passes **against a pinned finding set** (`ci.yml:277-299`), not because the code is clean. |
| Host checkout | `8fc0374`, detached at tag **`v0.23.4`**; `v0.23.5` = `a428f53` released 2026-11-28. The checkout's `origin/main` is 17k commits stale, so **a grep of this tree cannot see current main** (2026-11-28). |

Re-measure at campaign start and record the numbers in `docs/REVIEWS/v2.2-baseline.md`.
A count from a doc is not a baseline (see MEMORY: GATE-COUNTS-ROT).

## Bug classes this campaign must hunt

Ordered by user impact, not by ease.

1. **Identity and name allocation.** The Captain's live bug: a fork he could not see and
   could not re-create. Root causes were two stores and a guessed name. Still open to
   attack: case-only collisions (`Dark-LCARS` vs `dark-lcars`), Unicode and emoji names,
   255-byte limits, names differing only by trailing space, a rename onto an existing
   name, a duplicate racing a rename.
2. **Atomicity and concurrency.** Two panes, two REST calls, one index. Every write path
   must survive: process death between file write and index write, a second request
   during a rename, a pack import colliding with a delete.
3. **Sidecar sweep completeness.** `.chroma/` holds `index.json`, the category file, the
   override record and `_trash/`. Every destructive path must sweep all of them for the
   skin it touches, through one function. A store added later (V2.3 adds
   `_originals/`) must be impossible to orphan by omission. Audit this before V2.3
   builds on it.
4. **Reversibility of destructive paths.** Every action that overwrites or removes must
   have a stated way back, and that way back must be tested. Where it does not exist
   today, the campaign names it rather than inventing it in V2.3.
5. **Token validation and legibility.** A skin that writes but cannot be read is a bug we
   ship to every user of that skin: unknown tokens, non-hex values, missing required
   tokens, `light_colors` present but `colors` absent, contrast below 4.5:1 on body text.
   **The contrast maths is not the gap** — `contrastRatio` (`plugin.template.js:238`),
   `ensureContrast` (`:248`), `ContrastChip` (`:4203`) and a CI job over every skins-v2 text pair
   (`ci.yml:160-240`) all exist. The gap is **enforcement**: a user edit or an import with a
   3:1 body text saves silently, and only the editor's chip disagrees (verified 2026-11-28).
6. **Host drift.** Hermes is `>=0.22.2` for us, `0.23.x` in canary. Every host seam we
   use (`THEMES_AREA`, `requestTheme`, `useTheme`, `config.set`, `host.onEvent`) must
   degrade rather than throw when absent or renamed.
7. **UX flows that dead-end.** Applying a card, previewing, editing, resetting,
   deleting, importing, exporting, switching profile, switching mode. **One is already
   known and CLOSED 2026-11-29:** the delete notice promised the skin was *"recoverable
   from the Chroma trash"* (`:5655`), and no restore or purge surface exists — `POST
   /trash/purge` is a route with zero UI callers (`grep trash/purge` in the template →
   nothing). **Captain's decision, 2026-11-29: reword, not a control.** The notice now names
   the folder (`files kept in skins/.chroma/_trash/`), the pack-delete detail does the same
   (`:6279`), and `README.md` lost both "a trash you can restore from" phrasings. A message
   may promise only what a control can do; naming the path is the smaller, truer fix.
   **The general rule stays in R5's brief:** every notice is checked against the controls
   that exist.
8. **Docs and spec drift.** The contract (§3 item 4, `docs/AGENT-CONTRACT.md`) still
   described the retired `hermes-boot-*` writes, which the code has not done since
   2026-11-15, and `requires_hermes` may be lower than the code needs. The *contract* was
   wrong, not just the prose. Fixed 2026-11-29 in the same change that made it the only copy.

## Shape of the campaign

Three rounds, each with a written artifact.

### Round 1 — seven read-only review lanes (parallel)

Each lane is a subagent or opencode lane with a **read-only** mandate, its own scope, an
evidence rule (no claim from memory; cite file and line; mark UNVERIFIED), and its own
output file under `docs/REVIEWS/v2.2/`.

| Lane | Scope | Must produce |
|---|---|---|
| R1 API & validation | `dashboard/plugin_api.py` request models, every route | per-route input matrix, unhandled 500s, schema gaps |
| R2 Atomicity & concurrency | every write path, `_atomic_write_text`, index writes, trash | death-window table, race list |
| R3 Identity & naming | `_free_duplicate_name`, rename, import, pack member names | collision table incl. case/Unicode/length |
| R4 Desktop lifecycle | `plugin.js` mount/unmount, listeners, timers, observers | leak list, stale-closure list |
| R5 UX walkthrough | every flow as a hostile user, with screenshots — including what each message promises and whether a control can act on it (the CLI badge, the mode toggle, the delete and pack-delete notices) | defects with reproduction steps |
| R6 Docs & spec | README, SPEC, ARCH, DISCLOSURE, AGENTS, DELEGATEDAGENTS, CHROMA-PACKS, catalog yaml. Known stale: `CHROMA-PACKS.md:25,178-179` says user categories are not editable — they are, since the E4 routes | mismatch table, version claims |
| R7 Gate debt | rigour pin (`ci.yml:277-299`), `docs/TASKS.md:49-50` open complexity findings, file-size debt, coverage | the exact pin delta any change will cause, and which debt is worth paying now |

Each lane ends with `APPROVE` or a numbered findings list with severity. Findings must be
reproduced by the lane, not inferred.

### Round 2 — four fix owners (disjoint files)

Fix batches are cut by file ownership so no two writers touch one file — four owners:
`plugin_api.py` (backend), `plugin.template.js` (frontend), `scripts/` + `tests/`
(gates), `docs/` (prose). Each fix carries one runnable check. One commit per batch.

**The rigour pin moves with the change.** `ci.yml:277-299` pins the exact finding set,
including the file-size list, and the contract (§10, "the pin moves with the change") requires the pin to move in the same
commit. Adding `docs/REVIEWS/v2.2/**` therefore moves it. A pin left behind is a green
that lies.

### Round 3 — independent verification

Two reviewers with distinct focuses (security/attack vs conformance/breakage) on the full
diff, then the full gate battery re-run from a clean worktree, then a release.

## Stage 3 — category management (the one scoped feature)

**Why here and not in V2.4.** V2.3's agent will create categories. A surface that can
create but not rename or safely remove is a half-lifecycle, and the user pays for it. So the
lifecycle closes in the release that precedes agent authoring.

**What existed at the baseline, verified** (`chroma/dashboard/plugin_api.py`,
`chroma/desktop/plugin.template.js`). This is the 2.10.2 snapshot the campaign was
written against — Stage 3 changed it, and the shipped state is in `docs/SPEC.md`:

- `GET /categories` (`:2268`), `POST /categories` (`:2286`), `DELETE /categories/{id}`
  (`:2323`). **No rename route. No reorder route.** The record is `{id, title, order}`, and
  `order` is written once at create time (`:2309`) and never again.
- Delete is safe by construction: it removes a sidecar record and touches no skin file, and
  an assigned skin falls back to its measured shelf (`:2318-2322`).
- The pane already has a category manager modal (`categoriesOpen`, `:5475`), with create
  (`createCategory` `:1606`, handler `:6292`), delete (`:1616`, handler `:6316`), per-skin
  assign (`putSkinCategory` `:1624`, used at `:6339`) and the measured-shelf fallback
  (`effectiveCategory` `:1643`).

**The four defects that make it a lifecycle gap:**

1. **The create form demands an id.** `handleCreateCategory` refuses an empty id
   (`:6294-6297`), while the backend's own contract says the opposite — *"`id` is optional:
   an empty id is slugified from the title, so the pane can offer a one-field form"*
   (`plugin_api.py:2259-2261`). The user is made to invent a slug by hand.
2. **No rename.** A typo in a title is permanent short of delete-and-recreate, which drops
   every assignment.
3. **No reorder.** `order` exists, the pane renders in saved order, and nothing can change it.
4. **Delete does not say what it costs.** It notifies *after* removing; the count of skins
   that will fall back is never shown before the click, and there is no confirmation.
5. **Pack import silently overwrites a user's title.** If a pack carries category `id` that
   already exists with a different title, `_import_pack` **replaces the local title**
   (`:3029-3034`, `record["title"] = ctitle`). A rename added by this stage would be undone
   by the next pack import, and today a user's own wording is destroyed without a word.
6. **`order` collides after a delete.** New records take `len(BUILTIN_CATEGORY_IDS) +
   len(categories)` (`:2313`, and again at `:3037`). Delete one of three, add one, and two
   records share an `order` — the sort in `_sorted_categories` (`:1545-1552`) then decides by
   tie-break, so the displayed order is arbitrary.

**Scope (two routes, one modal, tests):**

| Work | Rule |
|---|---|
| `PATCH /categories/{id}` — title only | The **id is immutable**: it is the key every assignment holds (`:2042`), so renaming the id would orphan skins. Title is display-only. Built-in ids refuse `409`. |
| `PUT /categories/order` — body `{ids: [...]}` | Every id must be a known user category, no duplicates, no built-ins; the list rewrites `order` as `len(BUILTIN_CATEGORY_IDS) + i`. A partial list is refused, never silently appended. |
| Create form: one field | Title only. The id is slugified by the backend and **shown as a preview** before the click, so the user still knows what they are getting. |
| Pack import must not overwrite a local title | A differing title is reported as a conflict and left alone; the import never edits a category the user has already seen. Same rule as the skin label. |
| `order` is dense and collision-free | After any create, delete or reorder, reassign `order` as `len(BUILTIN_CATEGORY_IDS) + i` across the whole list in display order — one function, called by all three paths. |
| Manager list | Title, id, skin count, up/down reorder, rename-in-place, delete behind a confirm that names the affected count and states the fallback. Built-ins render read-only with the reason. |

**Acceptance — every line is a test, not a screenshot:**

- Rename a category holding three skins: all three keep it; the id is unchanged.
- Reorder survives a pane reload and a backend restart; a body missing one id is refused
  `400` with the missing id named.
- Create with a title only yields the slugified id; two titles that slugify the same give
  `409`, and the pane shows it as a field complaint, not a toast alone.
- Delete a category holding skins: the confirm names the count; after it, those skins show
  under their measured shelf and **no skin file changed** (hash the directory before and
  after).
- Built-in ids refuse rename, reorder and delete with `409`, and the UI never offers them.
- Import a pack that carries a category id the user renamed: the user's title survives and
  the conflict is reported once, by name.
- Delete one of three categories, create one: no two records share an `order`, and the
  displayed order matches the saved order exactly.

## New test infrastructure (deliverables, not aspirations)

- **Coverage measurement** on `plugin_api.py`, wired into CI as a report (not a gate
  until we know the number).
- **Property tests** for the palette and name allocators: random token sets, random
  names (case, Unicode, length), assert invariants rather than examples.
- **Concurrency test:** two threads writing and renaming through the real API module.
- **Load test:** list/edit with 300 skins; assert route latency stays sane.
- **Category lifecycle tests (Stage 3):** the five acceptance lines above, as pytest for
  the routes and node tests for the pure helpers.
- **Contrast test for every shipped skin:** the `contrast` job reads `skins-v2/*.yaml`
  and holds the text pairs the plugin paints to 4.5:1 (`ci.yml:160-240`). It
  measures TEXT only. The plan overstated this deliverable: no 3:1 UI accent pair
  is measured, and packs get no separate check — they ship the same catalogue
  skins. A shipped skin below 4.5:1 on a text pair fails the gate.

## Exit criteria

1. Every CRITICAL and HIGH finding is fixed with a test, or documented as accepted with a
   written reason in `docs/REVIEWS/v2.2/`.
2. Full battery green from a clean clone, counts recorded against the baseline.
3. No new gate that cannot run. An accepted gate name is one of: a documented acceptance
   command (the contract §5 "How to verify anything", `docs/SPEC.md` §verification), a real `scripts/*.py`, a CI job
   name, or `hermes plugins validate <path>`. **R6 found the root-level
   validate form in the contract's gate list**, which cannot run — the plugin
   lives in `chroma/`, so `.` at the repo root fails. Both root copies were
   corrected, then collapsed: the contract now has one home at `docs/AGENT-CONTRACT.md`,
   and `AGENTS.md` and `DELEGATEDAGENTS.md` are pointers to it.
   **`package.json` is forbidden** as a gate
   registry (the contract §3) and is not one.
4. `hermes plugins validate C:/DEV/hermes-theme-picker/chroma` PASSED (local only — CI
   cannot run it, `ci.yml:100-106`); CI green on all five jobs, with the rigour job green
   at its pin.
5. Stage 3 acceptance holds: rename keeps assignments, reorder persists across a restart,
   a title-only create is slugified, and a delete names its cost and touches no skin file.
6. Tag `v2.11.0`, push, then open a **catalog re-pin PR** (the only path by which users
   receive it).

## Effort

| Round | Lanes | Wall clock |
|---|---|---|
| Review | 7 parallel | one session |
| Fix | 4 parallel | one to two sessions |
| Stage 3 (categories) | 1 owner, backend then frontend | one session |
| Verify | 2 parallel + gates | one session |

## Risks

- **Reviewer noise.** Lanes invent findings to look useful. Counter: reproduction
  required, and I reverse-engineer every load-bearing finding against the tree before
  accepting or defending it.
- **Fix lanes colliding** on `plugin.template.js`. Counter: one writer per file, and the
  regenerated `plugin.js` is never edited by hand.
- **Scope creep** into features. Counter: V2.3 owns the features; V2.2 rejects them by
  name. V2.4 (`PLAN-V2.4-FEATURE-RELEASE.md`) owns the feature set the Captain approved on
  2026-11-28 and finished on 2026-11-29 — `/chroma`, seed derivation, randomise and
  variations, legibility/category filters, bulk operations, importer fidelity and a file
  picker, a share card and link, image → palette, and tint/value adjustment with accent
  precedence. Nine features, five phases.
- **Stage 3 growing.** Counter: two routes and one modal, listed line by line above; a
  request for reorder-by-drag or per-category colour is a V2.4 answer, not a V2.2 one.
- **Gate debt silently repinned.** Counter: R7 reports the pin delta, and the fix owner
  who moves a pinned file moves the pin in the same commit.
