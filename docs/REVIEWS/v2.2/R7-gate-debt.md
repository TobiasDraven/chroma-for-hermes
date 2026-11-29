# R7 — Gate debt

HEAD: 0cd809d (brief named 159d177) | Verdict: APPROVE | 6 findings

Read-only lane. Every number below names the command that produced it and its exit code.
All gates were measured on the clean tree at `0cd809d` (the brief's `159d177` is its parent;
another lane committed `00-baseline.md` during this review). After measurement, fix lanes
modified `chroma/desktop/plugin.js`, `chroma/desktop/plugin.template.js` and
`tests/editor-packs.test.mjs` (uncommitted). Those edits are **not** covered by the numbers
below; Round 3 must re-run the battery (finding F2). The other untracked files under
`docs/REVIEWS/v2.2/` (R1-R6, TRIAGE) are sibling lanes' outputs and were left untouched;
this lane created only `R7-gate-debt.md` and deleted only its own generated `.rigour/`,
`rigour-report.json` and `rigour-fix-packet.json`.

## Gate table

Environment: `python` = Hermes venv 3.11.16 (fastapi 0.133.1, PyYAML 6.0.3, pytest 9.1.1),
`node` = system `/c/Program Files/nodejs/node` v24.19.0, `PYTHONPATH` empty. Outputs went to
`C:/Users/malan/AppData/Local/Temp/opencode/r7/` (scratch, deleted at delivery).

| Gate | Exact command run | Exit | Count | In CI? |
|:--|:--|--:|:--|:--|
| JS suite | `"/c/Program Files/nodejs/node" --test tests/*.test.mjs` | 0 | 315 tests, 315 pass, 0 fail, 0 skipped, 0 todo; 26.6 s | Yes — `test` job, 3 OS matrix (`ci.yml:49-50`) |
| Python suite | `python -m pytest tests/ -q` | 0 | 282 passed, 4 skipped, 18 subtests; 182.38 s | Yes — `test` job (`ci.yml:75-76`) |
| Package contract | `python scripts/check-package.py` | 0 | OK at 2.10.2 — 94 skins, 15 package files, 431 tracked files | Yes — `test` and `build-is-current` (`ci.yml:68-69,107-108`) |
| Catalogue contract | `python scripts/check-packs.py` | 0 | OK — 94 skins, 7 packs (core 30, cyberpunk 11, earth 11, noir 10, retro 11, studio 10, zen 11), 12 categories | Yes — `test` and `build-is-current` (`ci.yml:64-65,98-99`) |
| Host-class gate | `python scripts/check-host-classes.py` | 0 | 7 host sheets (436771 chars), 134 classes used, 0 with no rule | Yes, but conditionally (`ci.yml:385-397`): on a runner with no Desktop CSS it exits 2 and CI emits a warning. Our rc 0 is a Local-only observation |
| Arbitrary-value inventory | inline heredoc from `ci.yml:400-435`, extracted verbatim to scratch and run with `python` | 0 | 18 utilities, unchanged | Yes (`ci.yml:398-435`) |
| Contrast | inline heredoc from `ci.yml:153-210`, extracted verbatim to scratch and run with `python` | 0 | 1128 painted text pairs across 94 skins clear 4.5:1 | Yes (`ci.yml:129-210`) |
| Rigour CLI | CI form is `npx --yes @rigour-labs/cli@6.4.4 check --ci --json`; the registry probe `npx --yes @rigour-labs/cli@6.4.4 --version` timed out after 300 s (rc 124), so the exact npx form was **not run**. Ran the identical cached 6.4.4 binary instead: `node <npm-cache>/_npx/011a2c6f54341180/node_modules/@rigour-labs/cli/dist/cli.js check --ci --json`, preceded by `rm -rf .rigour rigour-report.json rigour-fix-packet.json` as CI does (`ci.yml:261`) | 1 (expected RED) | 21 findings: 2 critical, 13 high, 5 medium, 1 low | Yes (`ci.yml:212-356`) |
| Rigour pin check | CI's own pin script (`ci.yml:267-347`) extracted verbatim, `RIGOUR_REPORT=<scratch>/rigour-stdout.json python <scratch>/pin-check.py` | 0 | "OK: the quality gate reports exactly the 21 findings the pin lists." | Yes |
| Build currency | `python scripts/regenerate.py` + `python scripts/generate-gallery.py` + `git add -A; git diff --cached --stat; git diff --exit-code --cached` | **UNVERIFIED — not run** | Writing generated files would violate the read-only mandate. Must be re-run in Round 3 | Yes (`ci.yml:78-127`) |
| Host admission | `hermes plugins validate C:/DEV/hermes-theme-picker/chroma` | 0 | 18 checks passed (manifest, entry points, capability probe, security scan safe) | No — local only (`ci.yml:100-106` explains why CI cannot run it) |
| `hermes plugins validate .` (documented in AGENTS.md:172) | `hermes plugins validate .` | 1 | Failed with "Could not determine home directory", not a manifest/path error. Do not infer the path is the cause | No — see F6 |

There is **no `package.json`** in this repository: `read` returned "File not found", and
`AGENTS.md:77` forbids one. There are therefore no package scripts to enumerate; the gate
registry is `ci.yml`, `AGENTS.md:165-174` and `docs/SPEC.md:155-162`.

## Pin classification — all 21 pinned entries, line by line

Method: clean the repo state exactly as CI does (`rm -rf .rigour rigour-report.json
rigour-fix-packet.json`), run 6.4.4, then run CI's pin script on the live `--json`. A signature
is `id | severity | title | file(s)`, with line numbers deliberately excluded (`ci.yml:274-276`).
Result: `actual - PINNED = {}` and `PINNED - actual = {}`. **No pinned entry is STALE.**

| # | Pinned signature (abbreviated) | Class | Evidence |
|--:|:--|:--|:--|
| 1 | AST_COMPLEXITY stripJsonNoise 16 — `plugin.js` | REAL TODAY | `chroma/desktop/plugin.js:717`; report says complexity 16 (max 10) |
| 2 | AST_COMPLEXITY stripJsonNoise 16 — `plugin.template.js` | REAL TODAY | `chroma/desktop/plugin.template.js:717`; same scanner in the source of truth |
| 3 | AST_COMPLEXITY_LIMIT_EXCEEDED — `plugin.js` | REAL TODAY | report: "Truncated output: showing first 5 violations"; `docs/TASKS.md:49` counts 13 remaining functions, worst `ThemeCard` 32 |
| 4 | AST_COMPLEXITY_LIMIT_EXCEEDED — `plugin.template.js` | REAL TODAY | same, `chroma/desktop/plugin.template.js`; gate truncates at five so the named function is not the worst |
| 5 | context-window-artifacts — `scripts/analyse-palettes.py` | REAL TODAY (reported; quality heuristic) | report: 253 lines, degradation begins near `:126`, 80% |
| 6 | context-window-artifacts — `tests/helpers/card-cases.mjs` | REAL TODAY (reported; quality heuristic) | report: 220 lines, degradation begins near `:110`, 75% |
| 7 | file-size — 21 paths | REAL TODAY | report lists e.g. `chroma/desktop/plugin.js` 6973 lines, `plugin.template.js` 6973, `docs/PALETTE-ANALYSIS.json` 11726; signature matches `ci.yml:284` exactly |
| 8 | hallucinated-imports — `plugin.js` | REAL TODAY, adjudicated false positive | `:27` `@hermes/plugin-sdk`, `:52` `react/jsx-runtime`, `:53` `react`; `AGENTS.md:77-79` says these are the only three loader-resolved specifiers and no `package.json` may exist |
| 9 | hallucinated-imports — `plugin.template.js` | REAL TODAY, adjudicated false positive | `:27,:52,:53` as above |
| 10 | inconsistent-error-handling — 5 files | REAL TODAY, adjudicated | report: 6 strategies across 10 files; e.g. `scripts/analyse-palettes.py:50`, `scripts/check-package.py:93,131`, `scripts/generate-gallery.py:185`; `docs/TASKS.md:56` |
| 11 | phantom-apis — `plugin_api.py` | REAL TODAY, false positive | `chroma/dashboard/plugin_api.py:136` `os.fdopen(...)`; `python -c "import os; print(os.fdopen)"` rc 0 proves `os.fdopen` exists |
| 12 | promise-safety — `plugin.js` | REAL TODAY, adjudicated | `:3241` `queued.then(() => undefined, () => undefined)`; second argument IS the rejection handler (`docs/TASKS.md:52`) |
| 13 | promise-safety — `plugin.template.js` | REAL TODAY, adjudicated | `:3241`, same chain in the template |
| 14 | promise-safety — `analyse-palettes.py` | REAL TODAY, adjudicated class | `:97` `json.loads()` without try/except; synchronous build script (`docs/TASKS.md:53`) |
| 15 | promise-safety — `check-packs.py` | REAL TODAY, adjudicated class | `:59`; same blanket rule |
| 16 | promise-safety — `classify-skins.py` | REAL TODAY, adjudicated class | `:48`; same blanket rule |
| 17 | promise-safety — `generate-gallery.py` | REAL TODAY, adjudicated class | `:52`; same blanket rule |
| 18 | promise-safety — `make-palette-strip.py` | REAL TODAY, adjudicated class | `:62`; same blanket rule |
| 19 | promise-safety — `migrate-to-skins.py` | REAL TODAY, adjudicated class | `:36`; same blanket rule |
| 20 | promise-safety — `test_regenerate.py` | REAL TODAY, adjudicated | `:288`; pinned hash manifest should fail loudly (`docs/TASKS.md:52`) |
| 21 | side-effect-analysis — `measure-catalogue.py` | REAL TODAY | `scripts/measure/measure-catalogue.py:77` `yaml.safe_load(open(path, ...))` with no context manager |

"REAL TODAY" means the gate still reports the signature, not that every finding is a defect.
Rows 8-9, 11-20 are adjudicated false positives/accepted debt and stay pinned on purpose;
rows 1-7, 21 are real debt. Severity mix in the live report: 2 critical, 13 high, 5 medium,
1 low — this contradicts `AGENTS.md:326-327` (20 findings, 12 high). The report list, not the
score, is authoritative (`docs/TASKS.md:64-67`).

## The pin delta

Measured, not guessed. In a scratch clone of `0cd809d` I added a synthetic 501-line file
`docs/REVIEWS/v2.2/R7-synthetic-long.md`, deleted `.rigour/` and the two JSON artifacts, and
re-ran 6.4.4: rigour RC 1, `pin-check.py` RC 1 with "1 new, 1 stale". Only the `file-size`
signature moved.

Nothing under `docs/REVIEWS/v2.2/` crosses 500 lines today (`wc -l`: 00-baseline 49, R1 174,
R2 98, R3 173, R4 126, R5 464, R6 120, R7 draft 5, TRIAGE 44). A clean run with all of them
present matched the 21-entry pin exactly (`pin-check.py` RC 0). **A new review doc breaks CI
only if it exceeds 500 lines.** The claim that adding files there automatically moves the pin
is false.

One-line edit, when a file `F` over 500 lines lands under `docs/REVIEWS/v2.2/`: replace
`ci.yml:284` with the same 21-path line with `;F` inserted after
`docs/REVIEWS/review-2026-10-20/review-F-packaging-gates.md` and before
`docs/THEME-PACK-CREATION.md` (the signature function sorts paths, `ci.yml:313-317`).
Measured example for `F = docs/REVIEWS/v2.2/R7-synthetic-long.md`:

```yaml
              "file-size | low | File Size Limit | CHANGELOG.md;chroma/dashboard/plugin_api.py;chroma/desktop/plugin.js;chroma/desktop/plugin.template.js;docs/PALETTE-ANALYSIS.json;docs/PLANS/CHROMA-EDITOR.md;docs/PLANS/CHROMA-IMPLEMENTATION.md;docs/PLANS/CHROMA-ROADMAP.md;docs/REVIEWS/ARIA-SCOUT-2026-10-19.md;docs/REVIEWS/review-2026-10-20/review-A-desktop-runtime.md;docs/REVIEWS/review-2026-10-20/review-B-backend-data.md;docs/REVIEWS/review-2026-10-20/review-D-contract-submission.md;docs/REVIEWS/review-2026-10-20/review-E-guidelines.md;docs/REVIEWS/review-2026-10-20/review-F-packaging-gates.md;docs/REVIEWS/v2.2/R7-synthetic-long.md;docs/THEME-PACK-CREATION.md;scripts/regenerate.py;tests/fixtures/theme-card-parity.json;tests/test_backend_data_integrity.py;tests/test_plugin_api.py;tests/test_regenerate.py;tests/theme-persistence.test.mjs",
```

Separately: if a fix lane gets `stripJsonNoise` under 10, `ci.yml:278` and `:279` become
STALE and must be removed in that same commit; `AST_COMPLEXITY_LIMIT_EXCEEDED` (`:280-281`)
stays until fewer than six over-budget functions remain in each file.

## The two deferred debts

**`stripJsonNoise` complexity 16 (max 10) — do NOT pay in V2.2.** It is a single-pass, O(n),
terminating scanner (`plugin.template.js:717-746`) and the gate finding is lint debt, not a
defect (`docs/REVIEWS/review-2026-10-20/review-B-backend-data.md:743-746`). The risk attached
to it is unbounded paste on the UI thread (review-B m13, `:718-737`), which a size check at
the boundary fixes without touching the scanner. The function is not even the worst offender
(`docs/TASKS.md:49`: 13 functions over budget, `ThemeCard` 32, `vsCodeTheme` 23, `perform` 20),
so a 40-line extraction buys two pin lines while leaving `AST_COMPLEXITY_LIMIT_EXCEEDED`
intact — and splitting the three inner loops into helpers only relocates branches unless each
helper lands under budget (`AGENTS.md:216-221`). Coverage is thin: one test
(`tests/import-formats.test.mjs:150-159`) covers comments and trailing commas; the quoted
`//` and unterminated-string cases documented in `docs/TASKS.md:95-98` were found by a probe,
not pinned by a test. Recommendation: defer, and when paid, do it as part of the whole-file
complexity campaign with explicit edge-case tests, a paste cap, regeneration, and the two pin
lines removed in the same commit.

**File-size debt — accept and track.** The gate names 21 files over 500 lines, including
`plugin.js` and `plugin.template.js` at 6973 lines each; `docs/TASKS.md:50` names the two
source files, and `AGENTS.md:285-286` says splitting the template is the only real fix. That
is a multi-file refactor with parity obligations, not a V2.2 bug fix. The docs overshoot is by
design and is what the pin records.

## Findings

1. **MEDIUM — the pin will break if any new v2.2 review doc exceeds 500 lines.** Today it does
   not (`pin-check.py` RC 0, 21 findings); the synthetic 501-line probe made CI's check fail
   with "1 new, 1 stale". Smallest fix: the one-line `ci.yml:284` replacement above, in the
   same commit as the long doc.
2. **MEDIUM — measurements are a snapshot; source changed after them.** After the clean runs,
   fix lanes left uncommitted edits in `plugin.js`, `plugin.template.js` and
   `tests/editor-packs.test.mjs`. Smallest fix: Round 3 re-runs the whole battery from a clean
   worktree and re-derives the pin before release.
3. **MEDIUM — `stripJsonNoise` complexity 16 is not worth paying now.** Two pin lines for a
   non-defect, with a 40-line behaviour-risk refactor and thin edge-case coverage. Smallest
   fix: add the paste-size cap at the import boundary instead (review-B m13) and defer the
   refactor with tests.
4. **MEDIUM — cache hygiene is load-bearing.** With a stale `.rigour/` present in a scratch
   clone, rigour reported 7-8 extra `style-drift` findings; a leftover `rigour-fix-packet.json`
   was itself named by `file-size`. Stale `scan-cache.json` (2026-11-15) carries a full 23-finding
   report with `logic-drift`. We did **not** reproduce an "empty result on a modified tree",
   so that exact failure mode is UNVERIFIED; the clean-first rule is still the safeguard.
   Smallest fix: `rm -rf .rigour rigour-report.json rigour-fix-packet.json` immediately before
   every rigour run, as `ci.yml:261` does.
5. **LOW — adjudicated findings must stay pinned.** Hallucinated imports, `os.fdopen`, the
   `.then(ok, err)` chain and the synchronous-script `json.loads` findings are false positives
   or accepted debt. Smallest fix: none; do not "fix" them to make the pin shrink.
6. **LOW — documented gate commands are stale.** `AGENTS.md:172` / `DELEGATEDAGENTS.md:177`
   say `hermes plugins validate .`; that invocation exited 1 here with "Could not determine
   home directory", while the explicit `chroma` path exited 0. `AGENTS.md:326-327` records 20
   findings (12 high); live is 21 (13 high). Smallest fix: R6 corrects the documented command
   and count; R7 does not edit those docs.

## What this brief assumed that is false

- **`package.json` does not exist** (`read` → "File not found"), and `AGENTS.md:77` forbids it.
  There are no package scripts; gates live in `ci.yml`, `AGENTS.md:165-174` and
  `docs/SPEC.md:155-162`.
- **HEAD is not 159d177 at measurement time.** It was `0cd809d`; the brief's SHA is one commit
  earlier. Source was then modified uncommitted by fix lanes.
- **The pin has 21 lines, not "about 22"** (`ci.yml:278-298`), and the live clean-checkout set
  is 21 findings (2 critical, 13 high, 5 medium, 1 low), not the 20/12 claimed in `AGENTS.md`.
- **Adding docs under `docs/REVIEWS/v2.2/` does not automatically move `file-size`**; only a
  file over 500 lines does. All current lane outputs are under 500 lines and the pin matched.
- **`docs/TASKS.md:49-50` do not say what the brief says.** Line 49 counts 17 over-budget
  functions (worst `ThemeCard` 32) and does not single out `stripJsonNoise`; line 50 names two
  files, not six. The gate itself names 21 files.
- **The "empty result is stale" cache failure mode was not reproduced.** What was reproduced:
  stale caches add findings (7-8 `style-drift`) and a stale fix packet becomes a `file-size`
  path. Treat a silent empty result as suspect, but mark the exact replay claim UNVERIFIED.
- **CI's exact rigour command did not run**: `npx --yes @rigour-labs/cli@6.4.4 --version` timed
  out (rc 124, 300 s) with no registry access. The byte-identical cached 6.4.4 binary was used
  and its version verified (rc 0).
- **`check-host-classes.py` rc 0 here is not CI's result**: on a runner without the Desktop
  stylesheet CI accepts rc 2 as UNVERIFIED.
- **The build-currency gate was not run** (it writes source); its CI result is UNVERIFIED by design.
