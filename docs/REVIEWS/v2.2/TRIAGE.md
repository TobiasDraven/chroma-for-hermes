# V2.2 triage ledger

Working ledger for Round 1 → Round 2. One row per finding, its lane severity, **my**
severity after reverse-engineering it against the tree, and the fix batch that owns it.
A finding enters this file only when I have opened the code and confirmed it; the lane's
own report stays as written so the record shows what was claimed.

Batches (one writer per file, one commit each):

- **B1 backend** — `chroma/dashboard/plugin_api.py` (+ `tests/test_*.py`)
- **B2 frontend** — `chroma/desktop/plugin.template.js` (+ `tests/*.test.mjs`), then `scripts/regenerate.py`
- **B3 gates** — `scripts/`, `tests/` helpers, `ci.yml` pin
- **B4 docs** — prose only
- **S3 Stage 3** — category lifecycle, backend then frontend (rides B1/B2 file ownership)

---

## Verified so far

| # | Lane | Lane sev | My sev | Finding | Evidence I reproduced | Batch |
|---|---|---|---|---|---|---|
| T1 | R5 F1 | critical | **CRITICAL** | Pack-import preview is dead: `groupImportPlan` reads `preview.plan` and `row.to`; the backend sends `skins: [{name,status,resolved}]` | `T:2231`, `T:2236` vs `B:3107`, `B:3122`. Consequence is worse than the lane knew: confirm refuses a collision with `409 … import the renamed bundle` (`B:3167-3171`) and the pane can never produce that bundle, so a colliding pack is a **hard dead end** | B2 (+ test) |
| T2 | R5 F2 | high | **HIGH** | "Pack imported — N skin(s) written" reads `applied.applied`; the route returns `imported` | `T:2270` vs `B:3252-3257`. A successful 3-skin import says "0 skin(s) written" and then "Every skin … is now owned by you" in the detail | B2 |
| T3 | R4 F1 | high | **MEDIUM-HIGH** | `refreshOwned()` mount effect has no `alive` guard; late resolutions `set*` on a dead pane and repopulate the shared `OWNED_GATEWAY` | `T:5619` has no cleanup while the schema effect has one (`T:5535-5572`); `listOwnedSkins` clears/repopulates module state unconditionally (`T:1405-1409`) | B2 |
| T4 | R4 F3 | medium | **MEDIUM** | The 15 s TweakCN timeout is cleared before `response.text()`, so the body read is unbounded, and the controller is never aborted on unmount | `T:1122` timer, cleared in `finally` at `T:1129-1131`, `text()` at `T:1133` outside it | B2 |
| T5 | R4 F6 | low | **LOW** | The unusable-skin warning is gated on array identity, not content, so it re-fires after every mutation and every reopen | `T:5754` memo key, `T:5758-5765` effect | B2 |

### Round 1, second wave (R1, R2, R3, R6 landed; R7 still out)

| # | Lane | Lane sev | My sev | Finding | What I opened | Batch |
|---|---|---|---|---|---|---|
| T6 | R3-1 | high | **HIGH** | A skin may take a derived transport's name. `_refuse_reserved_prefix` (`B:841-856`) reserves only `theme-picker-`, so `dark-lcars-light` is a legal skin name and its file IS the transport of owned skin `dark-lcars` (`B:2712-2718`, `B:2501`, `B:2036`) | verified by reading the guard: no `-light`/`-dark` check, and the pair mint writes exactly that path | B1a-1 |
| T7 | R3-2 | high | **HIGH** | The duplicate allocator appends `-2`…`-50` AFTER the 64-char cap, so a 63-char base mints a 65-67 char name the writer accepts and every route refuses | lane reproduced with 300 allocations / 9 failures; shape matches `_free_duplicate_name` | B1a-1 |
| T8 | R2-01 | critical | **CRITICAL** | `_ensure_owned_pairs` reads the index leniently and writes it back (`B:2701`, `B:2722-2724`), so a corrupt file is replaced by `{}` — every provenance record lost in one unguarded write | shape confirmed by reading; the lane reproduced the loss | B1a-2 |
| T9 | R2-02 | high | **HIGH** | Two module instances (dashboard imports by path, agent imports the package) keep separate locks; duplicate/duplicate, rename/duplicate and pack-import/delete all returned success while losing a skin | no cross-process lock exists in the file (`grep msvcrt|fcntl|_file_lock` → nothing) | B1a-2 |
| T10 | R2-04 | high | **HIGH** | No single owner sweeps a skin's sidecar footprint: rename leaves stale pack membership and gateway alias transports, and `overrides.json` is never swept | the absence is visible: `_trash_skin_group` moves files only | B1a-2 |
| T11 | R1-1 | high | **HIGH** | `POST /import` with a colour bucket supplied as a list raises `AttributeError` (`B:702`, `B:742`) and surfaces as an unhandled 500; the model types the bucket as `Any` | lane reproduced with a real FastAPI client | B1a-1 |
| T12 | R6-1..3 | high | **HIGH** | `hermes plugins validate .` cannot run from the root; the catalog entry pins `sha: 494770b` beside `version: "2.10.2"`; the delegated handbook and DECISIONS §11 still mandate app-key writes | `docs/catalog/chroma.yaml:4` read, and `494770b` confirmed as the pin | B4 |

## Accepted, not fixed (with the reason)

| # | Lane | Finding | Why it stays |
|---|---|---|---|
| A1 | R5 F3 | The trash is a destination with no in-pane control | **Captain's decision, 2026-11-29: reword, not a control.** The copy now names the folder (`159d177`). A restore/purge surface is a feature; V2.4 or later owns it. R5's suggested wording — "Chroma has no in-app restore" — is in B2's brief |
| A2 | R2-03 | Process-death windows between the file write and the index write | A crash can leave an orphan file or a record pointing at nothing. Eliminating it needs a journal, which is a feature, not a fix. Accepted PROVIDED the read paths reconcile: an unindexed file lists as an orphan, a record without a file lists as missing, and nothing silently deletes. B1a-2 must confirm those three behaviours exist and add the missing one |
| A3 | R1-2 | Unbounded pack export (5 000 members → 3.39 MB / 3.38 s) | Not a loop, not a timeout: a legitimate export of a legitimate bundle. Accepted with a cap on members (a 2 000-member pack is beyond any real use) rather than a streaming rewrite |

## Rejected (the lane was wrong)

| # | Lane | Claim | Why it fails |
|---|---|---|---|
| — | — | — | *(none yet)* |

## Lane claims — verified, and what is genuinely still open

**Verified and FIXED in this campaign (`6d4c8c7`)**, each with a node test that is red
without the change (`tests/pane-high-defects.test.mjs`):

| Finding | Severity | Defect | Fix |
|:--|:--|:--|:--|
| R4 F2 | HIGH | `importTweakcn` wrote `IMPORTED_SKINS`, called `config.set` and applied a scene after an `await` with no liveness check — a torn-down pane mutated the catalog and the host | returns when `ownedAlive.current` is false, after each await and in the catch |
| R5 F4 | HIGH | `Export all` enabled on `Object.keys(owned).length`, but `GET /export` walks the index, so a user with only local skins was offered an action that always answered "export returned no files" | counts INDEXED rows only; the title states the number |
| R5 F5 | HIGH | `Save filter as pack` sent every visible name, and the default filter shows the catalogue, so the request carried names `_owned_record` answers 404 for | members are `visibleSkins ∩ owned`; the empty case says "No owned skins in the current filter" |

F1, F2 and F3 of R5 were closed in the earlier batches (`T1`, `T2`, `T3` above).

**Still open, and why that is not a lie in this file.** R4 F4 (MEDIUM, no catch on the
apply path), F5 (LOW, module globals never released), F6 (LOW, unusable-skin notice on
array identity) and F7 (MEDIUM, manage actions with no unmount guard) and R5 F6-F15
(MEDIUM/LOW, message wording) are open. None is CRITICAL or HIGH, so the campaign's exit
criterion 1 holds — but "no HIGH left" is not "nothing left", and the next pass should
start at F7: it is the same class as R4 F2, which is closed, so the one-line guard the
import path now uses belongs at its eight remaining call sites.

## Fix batches — state of play

| Batch | Scope | State | Evidence |
|---|---|---|---|
| B2a | R4 (7) + R5 (6) frontend | **LANDED `20f9cc2`** | node --test 316/316; plugin.js regenerated, byte-stable on re-run, sha256 1b03e73c; check-package 433; check-packs OK; validate chroma passes |
| B1a-1 | R1 + R3 identity/validation (7) | **LANDED `65a0c5a`** | pytest 289 passed / 4 skipped / 0 failed; each new case failed on the previous HEAD for the expected reason |
| B4 | R6 docs (11) + GET /schema | **LANDED `30d0e7e`** | every claim re-read against the code; `resolved` verified at `B:3139`, tag v2.10.2 = `c4c2382` |
| B1a-2 | R2 atomicity (index write, cross-instance lock, sidecar sweep) | riding | — |
| Contract | one contract, one home (`docs/AGENT-CONTRACT.md`) | **LANDED `afe556c`** | root files are 11- and 15-line pointers; the unique paragraphs were diffed across with line endings stripped before the collapse |
| Stage 3 | category PATCH + reorder, one owner | queued behind B1a-2 | — |
| B3 | gates: build currency, pin delta, KEEP/ADD/DROP | queued last | R7 names the delta |

*(Snapshot of the stage-3 batches. Every later wave — stage 3, the pane HIGHs, and the two persona waves — is recorded in the sections below this one.)*

Verified by me, not taken from the lane's report:
- `groupImportPlan` reads `preview.skins` and seeds `choices` for every collision — and the
  backend really does answer `{name, status, resolved}` with `resolved = _free_slug(...)` on a
  collision (`B:3139`, `B:3138`), so the fix matches the contract rather than the report.
- The mount ref re-arms at the top of the effect, so a StrictMode remount does not leave the
  pane permanently refusing to refresh (the bug a naive `useRef(true)` + cleanup would create).
- `listOwnedSkins(alive)` keeps its old signature: a caller that passes nothing still works.
- The regenerate claim is true: my own run produced the same sha256 the lane reported.

### What I verified by hand before accepting each batch

- **B2a:** `groupImportPlan` reads `preview.skins` and seeds a rename from `resolved`; the backend
  answers exactly `{name, status, resolved}` with `resolved = _free_slug(...)` on a collision
  (`B:3138-3139`). The mount ref re-arms at the top of the effect, so a StrictMode remount still
  refreshes. `regenerate.py` reproduced the lane's sha256 independently.
- **B1a-1:** zero raw `str(exc)` remain in a response body, and the 35 `_safe_error` sites log with
  a traceback. `_refuse_derived_name` runs on creation only, and lookup/delete/export/rename-source
  pass `allow_derived=True`, so a skin written before the rule stays addressable. The allocator's
  suffix now comes out of the 64-char budget, and every candidate passes the full guard.
- **B4:** historical records were ANNOTATED, not rewritten — `RELEASE-2.6.0.md` keeps its measured
  result and gains one sentence saying the command form is current while the 2.6.0 run was taken at
  the root; `DECISIONS.md` §11 is marked superseded with the date and the reason. That is the right
  shape for a record.

## CI run 46210956926 on `794c531` — FAILED, and the two causes were real

Truth: seven local commits went up and CI went red on five of seven jobs. Both failures are mine
and both are being fixed in code, not pinned.

**1. `test` (all three OSes) — `starlette.testclient requires the httpx2 package`, 2 failed.**
CI pins `fastapi==0.133.1` but fastapi only asks for `starlette>=0.40.0`, so starlette floated to
1.10.0, whose `TestClient` imports a package named `httpx2`. My two new route tests use `TestClient`
and passed locally because this box happens to have starlette 1.3.1 + httpx 0.28.1 from another
project. That is a green that lies: the test dependency was never declared.
Fix (proven, not guessed): `ci.yml` now pins `starlette==1.3.1` and installs `httpx==0.28.1`, and
both previously-failing tests pass in a clean venv built from exactly those pins.

**2. `rigour` — one NEW finding: `promise-safety | high | tests/test_plugin_api.py:2277`.**
`json.loads()` on a file the test just wrote, with no `try/except`. My own new code, so it gets a
real fix (a named failure on `JSONDecodeError`), never a pin entry. **Deferred until lane S3-A
stops** — it is editing that same file.

**Corollary recorded for the next hand:** the rigour pin is a whole-tree comparison, so a fix batch
THAT ADDS FILES OR LINES can turn CI red without touching a gate. Re-derive the pin from a clean
worktree before every release, and treat a new finding in your own new code as a bug to fix.

**And the trap in wait:** `R5-ux-messages.md` is 464 lines and a pinned `file-size` finding fires at
500. Anyone who appends 37 lines to that file turns CI red with no code change at all.

## Test infrastructure — what the plan asked for, and what exists

| Deliverable | State |
|---|---|
| Coverage measurement in CI, as a report | **present, report-only**: 88% of `chroma/dashboard/plugin_api.py`, no threshold (`ci.yml` test job) |
| Property tests for the palette and name allocators | **`e616460`** — 225 cases, seeded, 3 strict xfails |
| Concurrency test through the real module | **`794c531`** — two module objects, forced interleave |
| Load test at 300 skins | **`e616460`** — 50/150 ratio, plus a write-touches-one-file proof |
| Category lifecycle tests | riding with lane S3-A (backend half) |
| Contrast for every shipped skin's text pairs | **already exists** in CI; worst painted pair 4.5002:1; no pack-specific or accent check |

Three strict xfails remain in `tests/test_properties.py:304,333,379`: the literal wording of
invariant 10, which conflicts with the 64-char cap, and two readings of
`_free_slug`/`_free_duplicate_name` as stateful allocators when they are pure proposals. The second
is my brief's error, recorded as an xfail with the reason rather than quietly deleted. Close the
slug-cap finding: `_slugify_id` caps an id at mint time and `_slugify` stays unbounded, so a lookup
cannot orphan a stored id. Real assertions now cover both (`tests/test_properties.py:122,140`).

## Stage 3 landed — `e616460` (pane) and `a5883a0` (backend), plus `01c085f`

Six defects, closed by code and each with a test that failed first: one dense `order` owner called
from all four writers; `PATCH /categories/{id}` with an immutable id; `PUT /categories/order` that
refuses a partial list by naming the missing ids; create from a title only, with the minted id
previewed; and an import that reports `category_conflicts` instead of silently retitling a category
the user already had.

Two corrections against my own briefs, recorded so the next hand does not repeat them:
- I told the backend lane a built-in in the order list is a `400`. The plan's acceptance line groups
  rename, reorder and delete as `409`. **The plan wins**; the code and its test now answer 409.
- I asked the property lane for invariants that treat `_free_slug`/`_free_duplicate_name` as
  stateful. They are pure proposals. Three xfails carry that, with the reason inline.

**The lesson worth carrying:** an id cap belongs to the thing that MINTS an id, never to the
normaliser that looks one up. The first fix truncated `_slugify`, which would have made every
previously stored long id unreachable — silently, and only for the users who already had one. The
split (`_slugify` unbounded, `_slugify_id` capped, resolve exact-first) is the shape that cannot
orphan a record.

**Gate state at `01c085f`:** pytest 336 passed / 4 skipped / 3 xfailed, node 328/328, check-package,
check-packs, check-host-classes and regenerate all exit 0, rigour pin PASS (21/21, no new, no stale).

### Stage 3 review round — adversarial verifier

The verifier returned five defects on the landed Stage 3 code, plus a title conflict that never
cleared. Give each defect a test that fails without the fix. I ran the six tests on `01c085f` (six
failed) and on `4699b4b` (six passed).

| Defect | Fix |
|---|---|
| A failed import erased a category created while it ran | `_undo_imported_categories` removes only the ids the import added, under the same lock as create |
| A duplicate-id reorder dropped a record | `_assign_dense_category_order` keeps every record that shares an id; the route also refuses duplicate ids with 400 |
| An id-less record 500-ed every import | `_import_bundle_categories` skips records with no string id when it builds the order list |
| Reorder refused an id a rename could reach | `reorder_categories` resolves ids exact-first instead of slugifying them on the way in |
| A dry run promised a plan confirm could not run | The dry run takes the strict `_read_categories_for_update`, the same read confirm takes |
| An NFD title conflicted forever | `_category_title_conflicts` compares titles in NFC |

Evidence: `chroma/dashboard/plugin_api.py:1865-1896`, `:1917-1923`, `:2716-2748`, `:3630-3664`,
`:3741-3759`; tests at `tests/test_plugin_api.py:2255,2305,2322,2339,2348,2363`.

## Wave B — persona review of `plugin_api.py`, 2026-11-29 — LANDED `af0257b`

Five CODE-CORE specialists (basic tier) reviewed the backend AFTER the two adversarial rounds had closed ten defects, and were asked for what those rounds missed. Twelve claims. I verified eight against the live code before editing anything; four were real, one was refuted by the code itself, the rest are recorded below.

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | `purge_trash` counts from `st_mtime`, which `os.replace` preserves | **REAL, HIGH — fixed** | a skin authored a year ago and trashed a minute ago dies on the next sweep; the trash name already carries the moment of trashing |
| 2 | `overrides.json` has no cross-instance lock | **REAL, HIGH — fixed** | whole-file RMW under a threading lock only, while the index and categories both take a byte lock for exactly this defect |
| 3 | A light-only save moves the DARK palette | **REAL, HIGH — fixed** | `get_skin` displays `dark_colors or colors`; `put_skin` merged over `dark_colors or {}` |
| 4 | `/categories/order` unbounded, O(n^2) under both locks | **REAL, MEDIUM — fixed** | `ids: list[str]` with no bound; `ids.count()` per entry inside `_index_lock` + file lock |
| 5 | `delete_pack` writes the index before sweeping members | **REFUTED** | it sweeps under the lock with a `trashed_members` rollback journal, then writes. No change made. |
| 6 | `_mint_owned_pair` runs without a journal | **accepted, not fixed** | a mint failure returns a 500 that says the edit landed and the transports did not. Truthful but not atomic; an orphan transport is recoverable and visible. Recorded here, not hidden. |
| 7 | 500s can follow a committed write | **accepted, not fixed** | every such path names what committed and what did not, and `put_skin` rolls the file back on a failed index write. The message is the contract. |
| 8 | `GET` paths repair ownership records | **accepted, not fixed** | `_ensure_owned_pairs` writes on a read path. It is idempotent and its failure is non-fatal; making it lazy is a design change, not a fix. |
| 9 | No `fsync` before `os.replace` | **accepted, not fixed** | a power cut can lose the last write on any platform that does not journal. Out of scope for a theme editor; named so it is not a surprise. |
| 10 | No bound on `label` / `description` / category `title` | **REAL — fixed in Wave C, `7bf325a`** | confirmed: no length check existed anywhere. A bundle could carry a multi-megabyte description into the YAML, the index and the pane. Wave C found two more unbounded sites the review missed (`duplicate_skin`'s label, a bundle's category title). |

Five tests, one per fix (T1-T5 in `WaveBRegressionTests`), each proven to fail first: with `plugin_api.py` reverted they are **5 failed / 0 passed**. File totals **211 passed, 6 subtests**.

Lock order was checked after fix 2, because adding a lock can invert one: every `_sweep_skin_everywhere` call sits inside `_index_lock()`, and no path takes the overrides lock and then the index, so `_overrides_lock()` cannot deadlock the delete path.

## Wave D — persona review of the pane diff, 2026-11-29 — LANDED `7b66e73`

A second CODE-CORE round reviewed the pane fix as a diff. Its sharpest finding was the right one: the fix had introduced defects of its own.

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | The reset 404 is mislabelled as a missing palette | **REAL — fixed** | `'x' has no override to reset` matched the new "missing file" pattern, so Reset told the user to import a skin they already have |
| 2 | The pack row lost its missing-skin names | **REAL — fixed** | the notice replaced the title, and the member list lives only in that title; its fields could also print "undefined" |
| 3 | The export toast can say "Exported undefined skins" | **REAL — fixed** | `payload.count` was unguarded |
| 4 | The schema note re-fires on every remount | **real, not fixed** | `schemaNoted` is a per-mount ref. The suggested remedy was `host.storage`, which appears nowhere in this pane — an unproven dependency, so it is not added on a reviewer's say-so. A per-session module flag is the candidate fix. |
| 5 | Alive guards are "decoration": missing inside `refreshOwned`, `reportFailure`, `finally` | **partly refuted** | `refreshOwned` guards before `setOwned` and after its await, in the shipped code. React 18 makes a post-unmount setter a silent no-op, so the guards that matter sit before writes and notices. A diff-only reviewer cannot see the full file. |
| 6 | Raw `e.message` is interpolated into `host.notify` | **accepted, not fixed** | every pane notice in this file does this, including the shipped ones. Changing it is a UX contract change with its own review, not a rider on this wave. |
| 7 | The alpha hint should fire only on a committed value | **accepted, not fixed** | the hint already requires a valid 4- or 8-digit form; the remaining nit is cosmetic and would add state to a controlled field. |

Three tests (T6-T8 in `pane-high-defects.test.mjs`), each proven to fail first: **3 failed / 0 passed** against the pre-fix build. Suite **345/345**. `regenerate.py` is idempotent and `plugin.js` is exactly what the template generates (sha256 77cdf23d, re-run stable).

## Wave C — display-string bounds, 2026-11-29 — LANDED `7bf325a`

Wave B's finding 10, carried into its own wave because it is a contract change, not a
fix. One helper (`_bounded_text`) now refuses by name before the write at nine
boundaries: category create, category rename, `put_skin`'s label and description,
`import_skin`, `duplicate_skin`'s label, every skin label and description in a bundle,
and every category title a bundle carries.

The lane was briefed on five sites and found the other two itself, reporting them
rather than silently expanding its brief: `duplicate_skin`'s label reaches the skin
file, the transport label and the index with no bound, and `_bundle_category_records`
let a category `title` of any length into the categories store while
`_validate_bundle_categories` checked ids only. Both are the same defect as the five,
so both are fixed here rather than filed.

Refusal, never truncation: a truncated label would show the user a name they never
chose. `MAX_TITLE_CHARS = 80` for a title or label, `MAX_DESCRIPTION_CHARS = 600` for
a description, both asserted by a test so a future hand that moves a limit must move
the test and `docs/SPEC.md` with it. The bundle bounds run before the `dryRun`
branch, so a preview refuses exactly what an import would refuse.

Seven tests in `WaveCTextBoundTests`, each proven to fail first: with `plugin_api.py`
reverted they are **7 failed / 0 passed**. Suite **356 passed**, node **345/345**.

The same commit closes the one finding CI reported in 2.11.1: `promise-safety |
json.loads() without try/except` in the restart acceptance test, which would have
died with a bare `JSONDecodeError` instead of showing what the child said. Measured
with the pinned `@rigour-labs/cli@6.4.4` on a clean checkout: **21 findings, all in
the pin, PASS** — a measurement the local CLI 7.0.14 could never make, which is why
the two disagreed in the first place.

## Note on the three lane dispatches

Every wave's code was correct, and every wrapper reported `FAILED` for one reason: I
set `OC_EXPECT="REPORT"`, a phrase rather than a deliverable path, so the wrapper's
own check failed after the work had landed. The lesson is in the skills: `OC_EXPECT`
takes a path that must exist, never a word. Every claim in this section was
re-verified by me after the wrapper's failure, and none of the work was taken on the
lane's report.

## Stage 4 — the desktop walk, 2026-11-29 — PASSED

The one exit criterion no harness can satisfy: the pane driven by a human on the Captain's
own machine (G15 over Tailscale). Nine steps, all nine confirmed working.

| # | Step | Verdict |
|---|---|---|
| 1 | Force reinstall onto the live install | **2.11.2 on disk**, not the UI's claim |
| 2 | Skins render under the correct categories; no uncategorised dump in All | pass |
| 3 | A card is ONE tab stop; arrows rove its actions and wrap; mouse unaffected | pass |
| 4 | Escape inside a card returns focus to the card, closes nothing | pass |
| 5 | Editor opens with focus inside; Tab wraps both ways; Tab never escapes the sheet | pass |
| 6 | Escape closes the editor and focus returns to the gear that opened it | pass |
| 7 | Escape inside "Save as new" cancels only that prompt, draft survives | pass |
| 8 | An edit survives a pane close and reopen | pass |
| 9 | A 200-character label is refused by name; category create/rename/delete behave | pass |

**Verified from the disk, not from the report:** `plugins/chroma/plugin.yaml` says
`version: 2.11.2`, `dashboard/manifest.json` says `2.11.2`, the tree was written at 21:31, and
the repo's `VERSION` is `2.11.2`. Step 1's earlier failure — "Access Denied" on force
reinstall — was a second Hermes desktop window holding the plugin directory and the update
lock; with one window it replaced cleanly. Worth knowing: the installer reports a held file as
an access denial, not as "in use".

Step 3's arrangement is the C9 contract: `focusableIn` is the single list the Tab trap, the
roving sets and the "focus the first control" step all read, so they cannot disagree about
what is reachable. Step 7 is the bubble-phase trap — a capture-phase listener closed the whole
editor before the fork field could cancel only its own prompt.

**Still unproven, and it is the only path left:** that the catalog's `#chroma` subdirectory
URL form resolves. Nothing reaches a user until a re-pin, and the re-pin is deferred until
V2.4 is battle-tested (Captain, 2026-11-29).
