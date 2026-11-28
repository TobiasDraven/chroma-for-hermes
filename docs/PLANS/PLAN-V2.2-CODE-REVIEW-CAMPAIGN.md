# Campaign — V2.2: comprehensive code review and bug-fix pass

**Status:** planned, not started. **Baseline:** `v2.10.2` (`c4c2382`), merged into
`NousResearch/hermes-agent` at `f84f893`, shipped in canary `v0.23.4`.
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

**Non-goal:** no new features. V2.2 changes behaviour only to correct it.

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
6. **Host drift.** Hermes is `>=0.22.2` for us, `0.23.x` in canary. Every host seam we
   use (`THEMES_AREA`, `requestTheme`, `useTheme`, `config.set`, `host.onEvent`) must
   degrade rather than throw when absent or renamed.
7. **UX flows that dead-end.** Applying a card, previewing, editing, resetting,
   deleting, importing, exporting, switching profile, switching mode.
8. **Docs and spec drift.** `AGENTS.md` §3.4 and `DELEGATEDAGENTS.md:91-96` both still
   describe the retired `hermes-boot-*` writes, which the code has not done since
   2026-11-15; `requires_hermes` may be lower than the code needs. The *contract* is
   wrong, not just the prose.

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
| R5 UX walkthrough | every flow as a hostile user, with screenshots | defects with reproduction steps |
| R6 Docs & spec | README, SPEC, ARCH, DISCLOSURE, AGENTS, DELEGATEDAGENTS, catalog yaml | mismatch table, version claims |
| R7 Gate debt | rigour pin (`ci.yml:277-299`), `docs/TASKS.md:49-50` open complexity findings, file-size debt, coverage | the exact pin delta any change will cause, and which debt is worth paying now |

Each lane ends with `APPROVE` or a numbered findings list with severity. Findings must be
reproduced by the lane, not inferred.

### Round 2 — four fix owners (disjoint files)

Fix batches are cut by file ownership so no two writers touch one file — four owners:
`plugin_api.py` (backend), `plugin.template.js` (frontend), `scripts/` + `tests/`
(gates), `docs/` (prose). Each fix carries one runnable check. One commit per batch.

**The rigour pin moves with the change.** `ci.yml:277-299` pins the exact finding set,
including the file-size list, and `AGENTS.md:318-321` requires the pin to move in the same
commit. Adding `docs/REVIEWS/v2.2/**` therefore moves it. A pin left behind is a green
that lies.

### Round 3 — independent verification

Two reviewers with distinct focuses (security/attack vs conformance/breakage) on the full
diff, then the full gate battery re-run from a clean worktree, then a release.

## New test infrastructure (deliverables, not aspirations)

- **Coverage measurement** on `plugin_api.py`, wired into CI as a report (not a gate
  until we know the number).
- **Property tests** for the palette and name allocators: random token sets, random
  names (case, Unicode, length), assert invariants rather than examples.
- **Concurrency test:** two threads writing and renaming through the real API module.
- **Load test:** list/edit with 300 skins; assert route latency stays sane.
- **Contrast test for every shipped skin and pack:** body text ≥ 4.5:1, UI accent ≥ 3:1.
  A shipped skin that fails legibility fails the gate.

## Exit criteria

1. Every CRITICAL and HIGH finding is fixed with a test, or documented as accepted with a
   written reason in `docs/REVIEWS/v2.2/`.
2. Full battery green from a clean clone, counts recorded against the baseline.
3. No new gate that cannot run. An accepted gate name is one of: a documented acceptance
   command (`AGENTS.md:165-174`, `docs/SPEC.md:155-162`), a real `scripts/*.py`, a CI job
   name, or `hermes plugins validate <path>`. **R6 must fix `AGENTS.md:172`**, which still
   says `hermes plugins validate .` — the plugin lives in `chroma/`, so `.` at the repo
   root fails. That is a documented command that cannot run. **`package.json` is forbidden** as a gate
   registry (`AGENTS.md:77`) and is not one.
4. `hermes plugins validate C:/DEV/hermes-theme-picker/chroma` PASSED (local only — CI
   cannot run it, `ci.yml:100-106`); CI green on all five jobs, with the rigour job green
   at its pin.
5. Tag `v2.11.0`, push, then open a **catalog re-pin PR** (the only path by which users
   receive it).

## Effort

| Round | Lanes | Wall clock |
|---|---|---|
| Review | 7 parallel | one session |
| Fix | 3–4 parallel | one to two sessions |
| Verify | 2 parallel + gates | one session |

## Risks

- **Reviewer noise.** Lanes invent findings to look useful. Counter: reproduction
  required, and I reverse-engineer every load-bearing finding against the tree before
  accepting or defending it.
- **Fix lanes colliding** on `plugin.template.js`. Counter: one writer per file, and the
  regenerated `plugin.js` is never edited by hand.
- **Scope creep** into features. Counter: V2.3 owns the features; V2.2 rejects them by
  name. V2.4 is reserved for the `/chroma` command the Captain deferred (2026-11-28).
- **Gate debt silently repinned.** Counter: R7 reports the pin delta, and the fix owner
  who moves a pinned file moves the pin in the same commit.
