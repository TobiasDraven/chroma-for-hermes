# V2.2 baseline — measured, not remembered

**Measured 2026-11-29 by Faris, on HEAD `159d177`, tree clean, `VERSION` = 2.10.2.**
Every number below names the command that produced it. Nothing here is copied from an
earlier document: recorded counts rot (the tracker still says "node 294/294", measured
before the suite grew).

| Gate | Command | Exit | Count |
|---|---|---|---|
| JS suite | `"/c/Program Files/nodejs/node" --test tests/*.test.mjs` | 0 | **315 tests, 315 pass, 0 fail** |
| Python suite | `python -m pytest tests/ -q` | 0 | **282 passed, 4 skipped, 18 subtests** |
| Package contract | `python scripts/check-package.py` | 0 | OK at 2.10.2 — 94 skins, 15 package files, 431 tracked |
| Packs contract | `python scripts/check-packs.py` | 0 | OK |
| Host classes | `python scripts/check-host-classes.py` | 0 | 134 classes used, 0 with no rule, 7 host sheets |
| Host validator | `hermes plugins validate C:/DEV/hermes-theme-picker/chroma` | 0 | Validation passed (security scan safe, no core override, desktop surface OK) |
| Rigour (CI pin) | see R7 report | — | recorded in `R7-gate-debt.md` |

**This table is the reference for exit criterion 2.** A later run that reports fewer tests
than this is a suite that died at module load, not a suite that passed (a file which fails
to load reports fewer tests and the summary still calls the rest green).

## Round 1 lanes and their transports

The stand needs the transport beside the finding, because when a finding looks wrong the
transport it came from is the first thing to check.

| Lane | Scope | Transport |
|---|---|---|
| R1 | API and validation | Hermes `PaidHi` |
| R2 | Atomicity, concurrency, sidecar sweep | Hermes `PaidHi` |
| R3 | Identity and naming | Hermes `BestEffort` |
| R4 | Desktop lifecycle | opencode free lane |
| R5 | Messages against controls | opencode free lane |
| R6 | Docs and spec conformance | Hermes `BestEffort` |
| R7 | Gate debt and the rigour pin | opencode free lane |

R5 is a code-level walkthrough, not a screenshot pass: the desktop app cannot be driven
headlessly from a lane, so a screenshot claim would be a fabrication. Flows are read from
the template and every message is checked against the control that can act on it.

## Prior art consulted for Stage 3 (reorder)

Replacing a collection's order with a full ordered list, and refusing a partial one, is the
industry shape, not an invention of ours: `PUT /stores/{id}/products/reorder` with a
`productIds` array (docs.cabrapi.com.br), and the accepted REST discussion that `PUT` on a
collection means "upload the whole representation with the order you want"
(softwareengineering.stackexchange.com/questions/404191 and /191596; tarikbilla.com). A
partial list would make `PUT` a patch, which is why the plan refuses it with `400` rather
than appending the remainder.
